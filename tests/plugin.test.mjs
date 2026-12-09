import test from 'node:test';
import assert from 'node:assert/strict';

const main = 'https://bandcamp.com/';
const page = 'https://example.bandcamp.com/album/record';
const song = 'https://example.bandcamp.com/track/song';
const cdn = 'https://t4.bcbits.com/stream/example/mp3-128';
const redirect = 'https://bandcamp.com/stream_redirect?track_id=2&enc=mp3-v0&t=test';
const render = value => JSON.stringify(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
const track = (id, title, file) => ({ id, title, duration: 10.25, file });
const rows = [track(1, 'First', { 'mp3-128': cdn }), track(2, 'Bonus', { 'mp3-v0': redirect })];
const release = { item_id: 42, tralbum_type: 'a', item_title: 'Record', num_streamable_tracks: 2,
  band_name: 'Artist', band_id: 21, item_url: page, token: 'cursor-2' };
const single = { tralbum_id: 3, tralbum_type: 't', item_title: 'Song', band_name: 'Artist', item_url: song };
let run = 0;
async function setup({ remember = false } = {}) {
  const storage = new Map(), files = new Map(), seen = [];
  const env = { remember, identity: { fanId: 7, fanUsername: 'Listener', isLoggedIn: true }, pages: 0,
    publicHTML: '<script data-tralbum="' + render({ current: { id: 42, title: 'Record', type: 'album' },
      artist: 'Artist', trackinfo: [rows[0]] }) + '"></script>' };
  globalThis.host = {
    storage: { get: k => storage.get(k), set: (k,v) => storage.set(k,v), remove: k => storage.delete(k) },
    files: { readText: k => files.get(k) ?? null, write: (k,v) => files.set(k,v), remove: k => files.delete(k) },
    setting: key => key === 'remember' && env.remember ? 'true' : '', cache: { invalidate() {} },
    webSignIn: async opts => { assert.deepEqual(opts, { url: main + 'login', cookiesOf: main, until: ['identity'] });
      return { cookie: 'identity=mock-session' }; }
  };
  globalThis.fetch = async (url, opts) => {
    seen.push(url);
    if (url === main) {
      assert.equal(opts.headers.Cookie, 'identity=mock-session');
      if (env.failIdentity) return new Response('retry', { status: 503 });
      return new Response('<div id="HomepageApp" data-blob="' + render({ pageContext: { identity: env.identity } }) + '">');
    }
    if (url === main + 'api/fancollection/1/collection_items') {
      assert.equal(opts.headers.Cookie, 'identity=mock-session');
      const body = JSON.parse(opts.body);
      assert.equal(body.fan_id, 7);
      await env.gate;
      env.pages++;
      const second = body.older_than_token === 'cursor-2';
      return Response.json(second ? { items: [release, single], tracklists: { a42: rows, t3: [track(3, 'Song', {})] },
        more_available: false } : { items: [release], tracklists: { a42: rows }, more_available: true, last_token: 'cursor-2' });
    }
    if (url === redirect) {
      assert.equal(opts.redirect, 'manual');
      if (env.needsSession && opts.headers?.Cookie !== 'identity=mock-session')
        return new Response('', { status: 403 });
      if (env.inline) return new Response(null, { status:206, headers:{ 'Content-Type':'audio/mpeg' } });
      return new Response(null, { status: 302, headers: { Location: env.redirectTo || cdn } });
    }
    assert.equal(opts.headers?.Cookie, undefined);
    if (url === page && env.rateLimited)
      return new Response(null, { status:429, headers:{ 'Retry-After':'60' } });
    if (url === page) return new Response(env.publicHTML);
    throw Error('unexpected request');
  };
  const reload = () => import('../bandcamp/index.js?instance=' + ++run);
  return { api: await reload(), env, storage, files, seen, reload };
}

test('网页登录、跨页去重、购买者曲目及音质选择', async () => {
  const { api, env, storage, files, seen } = await setup();
  assert.equal(await api.account(), null);
  await assert.rejects(api.library({ kind: 'albums' }), { code: 'signIn' });
  assert.equal((await api.signIn()).id, '7');
  assert.equal(storage.size, 0);
  assert.deepEqual((await api.library({ kind: 'albums' })).albums.map(a=>a.id), ['a42']);
  const a = await api.album({ id: 'a42' });
  assert.deepEqual(a.tracks.map(t=>t.id), ['t1','t2']);
  assert.equal(a.tracks[0].duration, 10250);
  const first = await api.library({ kind: 'tracks' });
  const second = await api.library({ kind: 'tracks', offset: first.tracks.length });
  assert.deepEqual([...first.tracks,...second.tracks].map(t=>t.id), ['t1','t2','t3']);
  assert.equal(second.more, false);
  assert.equal((await api.stream({ id:'t2', quality:'lossless' })).quality, 'high');
  assert.equal(seen.includes(page), false);
  assert.equal(env.pages, 2);
  assert.ok([...files.values()].every(v => !v.includes('stream_redirect') && !v.includes('mock-session')));
  env.redirectTo = 'https://unrelated.example/audio';
  await assert.rejects(api.stream({ id: 't2' }), /播放地址/);
  await api.signOut();
  assert.equal(files.size, 0);
  await assert.rejects(api.stream({ id: 't2' }), { code:'signIn' });
});

test('记住登录、重启恢复购买曲目、临时网络错误与失效会话', async () => {
  const { api, env, reload, storage, files } = await setup({ remember:true });
  await api.signIn();
  await api.library({ kind:'tracks' });
  const next = await reload();
  assert.equal((await next.stream({ id:'t2' })).url, cdn);
  env.failIdentity = true;
  await assert.rejects(next.account(), /503/);
  assert.equal(storage.size, 1);
  env.failIdentity = false;
  env.identity = { isLoggedIn: false, fanId:null };
  assert.equal(await next.account(), null);
  assert.equal(storage.size + files.size, 0);
});

test('退出后丢弃先前发起的收藏响应', async () => {
  const { api, env, files, seen } = await setup();
  await api.signIn();
  let releaseRequest;
  env.gate = new Promise(resolve => { releaseRequest = resolve; });
  const pending = api.library({ kind:'tracks' });
  while (!seen.some(u => u.endsWith('collection_items'))) await new Promise(r=>setImmediate(r));
  await api.signOut();
  releaseRequest();
  await assert.rejects(pending, /账号已切换/);
  assert.equal(files.size, 0);
});

test('公开试听、队列恢复和链接权限', async () => {
  const { api, reload, seen } = await setup();
  const result = await api.search({ query:page, kind:'tracks' });
  assert.equal(result.tracks[0].name, 'First');
  assert.equal((await (await reload()).stream({ id:'t1', quality:'lossless' })).quality, 'standard');
  assert.deepEqual(await api.search({ query:'https://example.bandcamp.com.evil.test/track/a', kind:'tracks' }), { tracks:[], more:false });
  assert.ok(seen.every(url => url === page));
});

test('购买者跳转仅向 Bandcamp 主站出示会话，给播放器的 CDN 地址不携带凭据', async () => {
  const { api, env } = await setup();
  env.needsSession = true;
  await api.signIn();
  await api.library({ kind:'tracks' });
  const result = await api.stream({ id:'t2', quality:'high' });
  assert.equal(result.url, cdn);
  assert.equal(result.headers, undefined);
});

test('主站直接返回可匿名读取的音频分段也能播放', async () => {
  const { api, env } = await setup();
  env.inline = true;
  await api.signIn();
  await api.library({ kind:'tracks' });
  const result = await api.stream({ id:'t2' });
  assert.equal(result.url, redirect);
  assert.equal(result.headers, undefined);
});

test('收藏跳转失效时重新取流，再使用艺人页面提供的同曲音频', async () => {
  const { api, env } = await setup();
  env.redirectTo = 'https://bandcamp.com/login';
  env.publicHTML = '<script data-tralbum="' + render({ current:{ id:42, type:'album', title:'Record' },
    artist:'Artist', trackinfo:[rows[0], track(2, 'Bonus', { 'mp3-128':cdn })] }) + '"></script>';
  await api.signIn();
  await api.library({ kind:'tracks' });
  const result = await api.stream({ id:'t2', quality:'high' });
  assert.equal(result.url, cdn);
  assert.equal(result.quality, 'standard');
});

test('遵守 Retry-After，重复搜索不再向受限站点发请求', async () => {
  const { api, env, seen } = await setup();
  env.rateLimited = true;
  await assert.rejects(api.search({ query:page }), /请求频率/);
  await assert.rejects(api.search({ query:page }), /秒后重试/);
  assert.deepEqual(seen, [page]);
});

test('专辑中明确受限的公开曲目不可取流，其余歌曲仍可播放', async () => {
  const { api, env } = await setup();
  env.publicHTML = '<script data-tralbum="' + render({ current:{ id:42, type:'album', title:'Record' },
    artist:'Artist', trackinfo:[rows[0], { ...rows[1], is_capped:true }] }) + '"></script>';
  const list = await api.search({ query:page });
  assert.equal(list.tracks[1].unavailable, true);
  await assert.rejects(api.stream({ id:'t2' }), { code:'unavailable' });
  assert.equal((await api.stream({ id:'t1' })).url, cdn);
});


test('登录后保存开关，即使账号复验暂时离线也能跨重载恢复', async () => {
  const { api, env, reload, storage } = await setup();
  await api.signIn();
  env.remember = true;
  env.failIdentity = true;
  await assert.rejects(api.account(), /503/);
  assert.equal(storage.get('account')?.id, '7');
  env.failIdentity = false;
  const next = await reload();
  assert.equal((await next.account()).id, '7');
  env.remember = false;
  env.failIdentity = true;
  await assert.rejects(next.account(), /503/);
  assert.equal(storage.size, 0);
  assert.equal(await (await reload()).account(), null);
});

test('连接测试从插件请求真实验证路径且不发送会话', async () => {
  const { api } = await setup();
  globalThis.fetch = async (url, options) => {
    assert.equal(url, main);
    assert.equal(options.headers?.Cookie, undefined);
    return new Response('<div id="HomepageApp" data-blob="' + render({pageContext:{identity:null}}) + '">');
  };
  assert.match(await api.testConnection(), /已连接/);
  globalThis.fetch = async () => { throw new Error('Connection timed out'); };
  await assert.rejects(api.testConnection(), /连接 Bandcamp 超时/);
});

test('公开首页直接取官网推荐，搜索不需要账号，结果可继续打开', async () => {
  const { api } = await setup();
  const article = 'https://daily.bandcamp.com/features/week';
  const div = (id, field, data) => '<div id="' + id + '" ' + field + '="' + render(data) + '">';
  globalThis.fetch = async (url, opts) => {
    assert.equal(opts.headers?.Cookie, undefined);
    if (url === main) return new Response(div('HomepageApp', 'data-blob', {
      appData: { featuredEditorial: { bigItem: { title: '本周推荐', url: article } } }
    }));
    if (url === article) return new Response(div('p-daily-article', 'data-player-infos', [{
      parent_tralbum_type:'a', parent_tralbum_id:42, title:'Record', tralbum_url:page
    }]));
    if (url === page) return new Response('<script data-tralbum="' + render({
      current:{type:'album', id:42, title:'Record'}, trackinfo:rows
    }) + '">');
    assert.equal(url, main + 'api/bcsearch_public_api/1/autocomplete_elastic');
    assert.equal(JSON.parse(opts.body).search_text, '歌曲');
    return Response.json({auto:{results:[{type:'t',id:3,name:'Song',item_url_path:song}]}});
  };
  const shelf = (await api.home()).sections[0];
  assert.equal(shelf.title,'本周推荐');
  assert.equal((await api.album({id:shelf.albums[0].id})).tracks.length,2);
  assert.equal((await api.search({query:'歌曲'})).tracks[0].id,'t3');
});

test('测试连接采用尚未保存的代理设置并拒绝非本机代理', async () => {
  const {api} = await setup();
  await assert.rejects(api.testConnection({settings:{useProxy:'true',proxyAddress:'http://example.net:8080'}}), {code:'setup'});
  host.spawn = async () => { throw Error('permission'); };
  await assert.rejects(api.testConnection({settings:{useProxy:'true'}}), /运行本地程序/);
});

test('艺人详情可以从目录打开专辑，重载后仍可定位作品', async () => {
  const {api, reload, env} = await setup();
  globalThis.fetch = async url => {
    if (url === main + 'api/mobile/22/band_details?band_id=21')
      return Response.json({id:21,name:'Artist',discography:[{item_id:42,item_type:'album',title:'Record'}]});
    if (url.includes('/tralbum_details?')) return Response.json({id:42,bandcamp_url:page});
    assert.equal(url,page);
    return new Response(env.publicHTML);
  };
  const view = await api.artist({id:'21'});
  assert.equal(view.artist.name,'Artist');
  assert.equal((await (await reload()).album({id:view.albums[0].id})).tracks[0].id,'t1');
});

test('已购本地 FLAC 优先于在线播放，退出后无法复用上个账号的文件', async () => {
  const { api, seen } = await setup();
  await api.signIn();
  await api.library({kind:'tracks'});
  assert.equal(api.trackMenu({track:{id:'t2'}})[0].id, 'download-flac');
  const before = seen.length;
  host.files.url = key => key === 'flac/7/t2.flac' ? 'file:///local/t2.flac' : null;
  assert.deepEqual(await api.stream({id:'t2',quality:'standard'}), {
    url:'file:///local/t2.flac',type:'flac',quality:'lossless'
  });
  assert.equal(before,seen.length);
  assert.deepEqual(api.trackMenu({track:{id:'t2'}}),[]);
  await api.signOut();
  await assert.rejects(api.stream({id:'t2'}),{code:'signIn'});
});

test('下载菜单使用匹配购买记录的 FLAC 地址，后台程序不接收账号 Cookie', async () => {
  const { api } = await setup();
  const base = globalThis.fetch;
  const receipt = main + 'download?token=fixture';
  const file = 'https://example.bcbits.com/download/fixture/flac';
  globalThis.fetch = async (url, options) => {
    if (url.startsWith(receipt + '&_=')) {
      assert.equal(options.headers.Cookie,'identity=mock-session');
      return new Response('<div id="pagedata" data-blob="' + render({digital_items:[
        {item_id:42,downloads:{flac:{url:file}}}
      ]}) + '">');
    }
    const response = await base(url,options);
    if (!url.includes('collection_items')) return response;
    const data = await response.json();
    data.items[0].sale_item_type = 'p';
    data.items[0].sale_item_id = 70;
    data.redownload_urls = {p70:receipt};
    return Response.json(data);
  };
  await api.signIn();
  await api.library({kind:'tracks'});
  host.spawn = async (name,args) => {
    assert.equal(name,'python3');
    assert.ok(args.includes('-I'));
    return {write:payload => {
      assert.equal(JSON.parse(payload).url,file);
      assert.ok(!payload.includes('mock-session'));
    },closeStdin(){},wait:async()=>2};
  };
  host.ui = {toast(){}};
  assert.match((await api.menuAction({id:'download-flac',track:{id:'t2'}})).toast,/正在下载/);
});
