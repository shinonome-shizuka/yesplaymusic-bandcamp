import { proxyRequest } from './proxy.js';
import { MAIN, audio, cdnURL, collectionRelease, failure, mergeRelease, numericId, pageData, publicRelease, releaseURL } from './data.js';

const PAGE_SIZE = 24;
let generation = 0;
let active = null;
let restoring = null;
let publicIndex;
const flacDownloadsEnabled = false;
const flacJobs = new Map();
const retryAfter = new Map();

function unchanged(version) {
  if (version !== generation) throw failure('账号已切换，请重试。');
}

function indexFile(owner) { return 'locations/' + owner + '.json'; }
function readIndex(owner) {
  const raw = host.files.readText(indexFile(owner));
  return raw ? JSON.parse(raw) : {};
}
function publicLocations() { return publicIndex ??= readIndex('public'); }

// Persist only the release page and the cursor required to re-read a purchase.
// Signed audio URLs and collection response bodies never go into the index.
function remember(releases, cursor, session) {
  const entries = session ? session.locations : publicLocations();
  let changed = false;
  for (const r of releases) {
    const key = r.album.id;
    const old = entries[key];
    if (old?.url !== r.url || old?.cursor !== cursor || !old) {
      entries[key] = { url: r.url, cursor };
      changed = true;
    }
    for (const t of r.tracks) {
      if (entries[t.id] !== key) {
        entries[t.id] = key;
        changed = true;
      }
    }
  }
  if (changed && (!session || host.setting('remember') === 'true'))
    host.files.write(indexFile(session?.user.id || 'public'), JSON.stringify(entries));
}

function reset() {
  generation++;
  const stored = host.storage.get('account');
  for (const id of new Set([stored?.id, active?.user.id])) {
    if (numericId(id)) host.files.remove(indexFile(id));
  }
  host.storage.remove('account');
  active = null;
  restoring = null;
  host.cache.invalidate();
}

function persist(session) {
  const stored = host.storage.get('account');
  if (host.setting('remember') === 'true') {
    if (stored?.id !== session.user.id || stored.cookie !== session.cookie)
      host.storage.set('account', { id: session.user.id, cookie: session.cookie });
  } else if (stored) {
    host.storage.remove('account');
    host.files.remove(indexFile(session.user.id));
  }
}

async function request(url, options = {}, settings) {
  const origin = new URL(url).origin;
  const remaining = (retryAfter.get(origin) || 0) - Date.now();
  if (remaining > 0) throw failure('Bandcamp 请求受限，请在 ' + Math.ceil(remaining / 1000) + ' 秒后重试。');
  let response;
  const setting = key => settings ? settings[key] : host.setting(key);
  if (setting('useProxy') === 'true') response = await proxyRequest(url, options, setting('proxyAddress'));
  else try {
    response = await fetch(url, { signal: AbortSignal.timeout(12000), ...options });
  } catch (error) {
    const description = String(error?.message || '');
    if (/timeout|timed out|aborted/i.test(description) || error?.name === 'TimeoutError')
      throw failure('连接 Bandcamp 超时。请确认系统代理已开启，再完全退出并重新打开 YesPlayMusic。');
    if (/handshake|certificate|tls/i.test(description))
      throw failure('播放器与 Bandcamp 的安全连接失败，请检查系统代理的 HTTPS 连接。');
    throw failure('播放器无法连接 Bandcamp。若刚开启或切换系统代理，请完全退出并重新打开 YesPlayMusic。');
  }
  if (response.status === 429) {
    const wait = response.headers.get('retry-after');
    const until = /^\d+$/.test(wait || '') ? Date.now() + Number(wait) * 1000 : Date.parse(wait || '');
    retryAfter.set(origin, Number.isFinite(until) ? until : Date.now() + 30000);
    throw failure('Bandcamp 限制了请求频率，请稍后重试。');
  }
  return response;
}

export async function testConnection({ settings } = {}) {
  const response = await request(MAIN + '/', {}, settings);
  if (!response.ok) throw failure('Bandcamp 首页返回 HTTP ' + response.status + '。');
  const data = pageData(await response.text(), 'data-blob', 'HomepageApp');
  if (!data.pageContext) throw failure('已连接，但 Bandcamp 首页未返回账号验证数据。');
  return '播放器已连接 Bandcamp，并读取了账号验证页面。';
}

async function identity(cookie) {
  const response = await request(MAIN + '/', { headers: { Cookie: cookie }, redirect: 'error' });
  if (response.status === 401) return null;
  if (!response.ok) throw failure('Bandcamp 账号验证暂时失败（HTTP ' + response.status + '）。');
  const context = pageData(await response.text(), 'data-blob', 'HomepageApp').pageContext;
  if (!context || !Object.hasOwn(context, 'identity'))
    throw failure('Bandcamp 的账号数据格式已变更。');
  const who = context.identity;
  if (who === null || who?.isLoggedIn === false) return null;
  const id = numericId(who?.fanId);
  if (!id) throw failure('此账号未返回听众身份，请确认已设置 Bandcamp fan 资料。');
  return { id, name: who.fanUsername || who.name || 'Bandcamp ' + id,
    imageUrl: numericId(who.fanImageId) ? 'https://f4.bcbits.com/img/' + who.fanImageId + '_9.jpg' : undefined };
}

function startSession(user, cookie) {
  const session = { user, cookie, version: generation, locations: readIndex(user.id),
    lists: new Map(), pages: new Map() };
  persist(session);
  active = session;
  return session;
}

export async function signIn() {
  const version = generation;
  const { cookie } = await host.webSignIn({ url: MAIN + '/login', cookiesOf: MAIN + '/', until: ['identity'] });
  unchanged(version);
  if (typeof cookie !== 'string' || !/(?:^|;\s*)identity=[^;\s]+/.test(cookie) || /[\r\n]/.test(cookie))
    throw failure('Bandcamp 未返回有效的登录会话。', 'signIn');
  const user = await identity(cookie);
  unchanged(version);
  if (!user) throw failure('Bandcamp 未确认登录，请重新登录。', 'signIn');
  reset();
  return startSession(user, cookie).user;
}

export async function signOut() { reset(); }

export async function account() {
  const old = active;
  if (old) persist(old);
  if (restoring) return restoring;
  const stored = host.storage.get('account');
  if (!old && (!stored?.cookie || host.setting('remember') !== 'true')) {
    if (stored) reset();
    return null;
  }
  const cookie = old?.cookie || stored.cookie;
  const version = generation;
  const job = (async () => {
    const user = await identity(cookie);
    unchanged(version);
    if (!user || user.id !== (old?.user.id || stored.id)) { reset(); return null; }
    if (old) { old.user = user; persist(old); }
    else startSession(user, cookie);
    return user;
  })();
  restoring = job;
  try { return await job; } finally { if (restoring === job) restoring = null; }
}

async function sessionForRead() {
  if (!active) await account();
  if (active) persist(active);
  return active;
}

async function loadPage(session, cursor) {
  const response = await request(MAIN + '/api/fancollection/1/collection_items', {
    method: 'POST', redirect: 'error',
    headers: { Cookie: session.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fan_id: Number(session.user.id), older_than_token: cursor, count: PAGE_SIZE })
  });
  unchanged(session.version);
  if (response.status === 401) { reset(); throw failure('请重新登录 Bandcamp。', 'signIn'); }
  if (!response.ok) throw failure('读取 Bandcamp 收藏失败（HTTP ' + response.status + '）。');
  let json;
  try { json = await response.json(); } catch { throw failure('Bandcamp 未返回收藏数据，请稍后重试。'); }
  unchanged(session.version);
  if (!Array.isArray(json?.items) || json.error)
    throw failure('无法识别 Bandcamp 收藏响应。');
  const releases = json.items.map(item => {
    const release = collectionRelease(item, json.tracklists);
    if (flacDownloadsEnabled && release && numericId(item.sale_item_id)) {
      release.receipt = json.redownload_urls?.[item.sale_item_type + item.sale_item_id];
      release.purchaseItem = numericId(item.item_id);
    }
    return release;
  }).filter(Boolean);
  const next = json.last_token || json.items.at(-1)?.token;
  return { releases, next: json.items.length && json.more_available !== false && next !== cursor ? next : null };
}

async function collectionPage(session, cursor) {
  const pages = session.pages, now = Date.now();
  const hit = pages.get(cursor);
  if (hit && hit.until > now) return hit.job;
  const job = loadPage(session, cursor);
  pages.set(cursor, { job, until: now + 30000 });
  if (pages.size > 6) pages.delete(pages.keys().next().value);
  try { return await job; } catch (error) {
    if (pages.get(cursor)?.job === job) pages.delete(cursor);
    throw error;
  }
}

async function getPublic(url) {
  if (!releaseURL(url)) throw failure('此作品缺少受支持的 Bandcamp 发行页。');
  const response = await request(url);
  if (response.status === 404 || response.status === 410) throw failure('作品页面已下架。', 'unavailable');
  if (!response.ok) throw failure('读取 Bandcamp 作品失败（HTTP ' + response.status + '）。');
  if (response.url && !releaseURL(response.url)) throw failure('作品跳转到了不支持的站点。');
  return publicRelease(await response.text(), response.url || url);
}

async function details(release, session) {
  if (!release.url || release.album.trackCount <= release.tracks.length && release.tracks.length) return release;
  try {
    const result = mergeRelease(release, await getPublic(release.url));
    unchanged(session.version);
    return result;
  } catch (error) {
    unchanged(session.version);
    // Private releases may have no public detail page.
    if (error.code === 'unavailable' && release.tracks.length) return release;
    throw error;
  }
}

function newList() {
  return { rows: [], ids: new Set(), seen: new Set(), cursor: Math.ceil(Date.now()/1000) + ':0:a::',
    page: null, position: 0, done: false, filling: null };
}

async function fill(list, kind, offset, session) {
  const start = list.rows.length;
  while (!list.done && list.rows.length < offset + PAGE_SIZE) {
    const cursor = list.cursor;
    if (!list.page) {
      list.page = await collectionPage(session, cursor);
      unchanged(session.version);
      remember(list.page.releases, cursor, session);
      list.seen.add(cursor);
      list.position = 0;
    }
    let expanded = false;
    while (list.position < list.page.releases.length && list.rows.length < offset + PAGE_SIZE) {
      let r = list.page.releases[list.position];
      if (kind === 'tracks' && r.url && r.tracks.length < r.album.trackCount) {
        r = await details(r, session);
        unchanged(session.version);
        remember([r], cursor, session);
        expanded = true;
      }
      const rows = kind === 'albums' ? (r.album.kind === 'single' ? [] : [r.album]) : r.tracks;
      for (const row of rows) {
        if (list.ids.has(row.id)) continue;
        list.ids.add(row.id);
        list.rows.push(row);
      }
      list.position++;
      if (expanded && list.rows.length > offset) break;
    }
    if (list.position === list.page.releases.length) {
      list.cursor = list.page.next;
      list.done = !list.cursor || list.seen.has(list.cursor);
      list.page = null;
    }
    // Return a nonempty partial page promptly; the host advances by its actual length.
    if (list.rows.length > offset && list.rows.length > start) break;
  }
}

export async function library({ kind, offset = 0 }) {
  if (!['albums', 'tracks'].includes(kind)) return { [kind]: [], more: false };
  const session = await sessionForRead();
  if (!session) throw failure('登录 Bandcamp 后即可查看收藏。', 'signIn');
  let list = session.lists.get(kind);
  if (!list || (offset === 0 && !list.filling)) {
    list = newList();
    session.lists.set(kind, list);
  }
  while (!list.done && list.rows.length <= offset) {
    if (!list.filling) list.filling = fill(list, kind, offset, session).finally(() => { list.filling = null; });
    await list.filling;
    unchanged(session.version);
  }
  const rows = list.rows.slice(offset, offset + PAGE_SIZE);
  return { [kind]: rows, more: offset + rows.length < list.rows.length || !list.done };
}

async function locate(id) {
  const session = await sessionForRead();
  const releaseKey = (index) => id[0] === 't' ? index[id] : id;
  const ownedKey = session && releaseKey(session.locations);
  const loc = ownedKey && session.locations[ownedKey];
  if (loc?.cursor) {
    const page = await collectionPage(session, loc.cursor);
    unchanged(session.version);
    const found = page.releases.find(r => r.album.id === ownedKey);
    if (found) return { r: found, session, cursor: loc.cursor };
  }
  const index = publicLocations();
  const key = releaseKey(index);
  const entry = index[key];
  let url = loc?.url || entry?.url;
  if (!url && numericId(entry?.bandId) && /^[as][1-9]\d*$/.test(key)) {
    const type = key[0] === 's' ? 't' : 'a';
    const response = await request(MAIN + '/api/mobile/25/tralbum_details?band_id=' +
      entry.bandId + '&tralbum_type=' + type + '&tralbum_id=' + key.slice(1));
    if (!response.ok) throw failure('读取艺人作品失败（HTTP ' + response.status + '）。');
    const detail = await response.json();
    url = numericId(detail.id) === key.slice(1) && releaseURL(detail.bandcamp_url);
    if (!url) throw failure('Bandcamp 未返回受支持的作品页面。');
  }
  if (!url) throw failure(session ? '请刷新收藏并重新打开这首作品。' : '请登录购买此作品的 Bandcamp 账号。', session ? undefined : 'signIn');
  return { r: await getPublic(url), session: null };
}

export async function album({ id }) {
  const version = generation;
  const { r, session, cursor } = await locate(id);
  const full = session ? await details(r, session) : r;
  unchanged(version);
  remember([full], cursor || null, session);
  return { album: full.album, tracks: full.tracks };
}

export async function artist({ id }) {
  if (!numericId(id)) {
    // Old queues and guest credits can identify an artist only by display name.
    const name = String(id || '').trim();
    if (!name) throw failure('缺少艺人名称。');
    const [songs, records] = await Promise.all(['tracks', 'albums'].map(kind => search({ query: name, kind })));
    const matches = row => row.artists.some(a => a.name.toLowerCase() === name.toLowerCase());
    return { artist: { id, name }, tracks: songs.tracks.filter(matches),
      albums: records.albums.filter(matches), related: [] };
  }
  const response = await request(MAIN + '/api/mobile/22/band_details?band_id=' + id);
  if (!response.ok) throw failure('读取 Bandcamp 艺人失败（HTTP ' + response.status + '）。');
  const data = await response.json();
  if (numericId(data.id) !== String(id) || !data.name || !Array.isArray(data.discography))
    throw failure('Bandcamp 未返回此艺人的资料。');
  const albums = [], tracks = [], seen = new Set(), index = publicLocations();
  let changed = false;
  for (const item of data.discography) {
    const r = collectionRelease({ ...item, item_title: item.title, item_art_id: item.art_id,
      band_name: item.artist_name || item.band_name || data.name,
      band_id: item.band_id || id }, {});
    if (!r || seen.has(r.album.id)) continue;
    seen.add(r.album.id);
    if (!index[r.album.id]?.url && index[r.album.id]?.bandId !== String(item.band_id || id)) {
      index[r.album.id] = { bandId: String(item.band_id || id) };
      changed = true;
    }
    if (r.album.kind === 'single') {
      tracks.push(...r.tracks);
      for (const t of r.tracks) if (!index[t.id]) { index[t.id] = r.album.id; changed = true; }
    } else albums.push(r.album);
  }
  if (changed) host.files.write(indexFile('public'), JSON.stringify(index));
  return { artist: { id: String(id), name: data.name,
    imageUrl: numericId(data.bio_image_id) ? 'https://f4.bcbits.com/img/' + data.bio_image_id + '_10.jpg' : undefined },
    albums, tracks, related: [] };
}

// Persist the stable public release page so cards also work after restarting.
function catalogRelease(type, id, title, artist, band, art, link) {
  const url = releaseURL(link);
  if (!url || !numericId(id) || !title || !['a', 't'].includes(type)) return null;
  return collectionRelease({ tralbum_type: type, item_id: id, item_title: title,
    band_name: artist, band_id: band, item_art_id: art, item_url: url }, {});
}

async function editorialSection(article) {
  const link = new URL(article.url);
  if (link.origin !== 'https://daily.bandcamp.com') return null;
  const response = await request(link.href, { redirect: 'error' });
  if (!response.ok) throw failure('读取 Bandcamp Daily 失败（HTTP ' + response.status + '）。');
  const players = pageData(await response.text(), 'data-player-infos', 'p-daily-article');
  const releases = new Map();
  for (const p of players) {
    const r = catalogRelease(p.parent_tralbum_type, p.parent_tralbum_id, p.title,
      p.tracklist?.[0]?.artist || p.band_name, p.band_id, p.art_id, p.tralbum_url);
    if (r) releases.set(r.album.id, r);
  }
  if (!releases.size) return null;
  remember([...releases.values()], null, null);
  return { title: article.title, subtitle: article.franchiseName || 'Bandcamp Daily',
    style: 'shelf', albums: [...releases.values()].map(r => r.album) };
}

export async function home() {
  const response = await request(MAIN + '/');
  if (!response.ok) throw failure('读取 Bandcamp 首页失败（HTTP ' + response.status + '）。');
  const { appData } = pageData(await response.text(), 'data-blob', 'HomepageApp');
  const featured = appData?.featuredEditorial;
  const articles = [featured?.bigItem, ...(featured?.smallItems || [])].filter(a => a?.url);
  const results = await Promise.allSettled(articles.slice(0, 4).map(editorialSection));
  const sections = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  if (!sections.length) throw results.find(r => r.status === 'rejected')?.reason ||
    failure('Bandcamp 首页当前没有可展示的编辑推荐作品。');
  return { sections };
}

export async function search({ query, kind = 'tracks', offset = 0 }) {
  const term = query?.trim();
  const empty = { [kind]: [], more: false };
  if (!term || offset || !['tracks', 'albums'].includes(kind)) return empty;
  const url = releaseURL(term);
  if (!url) {
    if (/^\w+:\/\//.test(term)) return empty;
    const type = kind === 'tracks' ? 't' : 'a';
    const response = await request(MAIN + '/api/bcsearch_public_api/1/autocomplete_elastic', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ search_text: term, search_filter: type, full_page: true })
    });
    if (!response.ok) throw failure('Bandcamp 搜索失败（HTTP ' + response.status + '）。');
    const results = (await response.json()).auto?.results;
    if (!Array.isArray(results)) throw failure('无法读取 Bandcamp 搜索结果。');
    const releases = new Map();
    for (const item of results) {
      if (item.type !== type) continue;
      const link = releaseURL(item.item_url_path, item.item_url_root);
      if (!link) continue;
      const r = catalogRelease(type, item.id, item.name, item.band_name, item.band_id, item.art_id, link);
      if (r) releases.set(r.album.id, r);
    }
    const matches = [...releases.values()];
    remember(matches, null, null);
    return { [kind]: matches.map(r => type === 'a' ? r.album : r.tracks[0]), more: false };
  }
  const r = await getPublic(url);
  remember([r], null, null);
  return { [kind]: kind === 'albums' ? [r.album] : r.tracks, more: false };
}

async function playable(source, session) {
  if (!source) return null;
  if (cdnURL(source.url)) return source;
  const link = new URL(source.url);
  if (link.origin !== MAIN || link.pathname !== '/stream_redirect') return null;
  const headers = { Range: 'bytes=0-0' };
  if (session) {
    unchanged(session.version);
    headers.Cookie = session.cookie;
  }
  const response = await request(link.href, { redirect: 'manual', headers });
  const destination = cdnURL(response.headers.get('location'));
  if (response.status >= 300 && response.status < 400 && destination)
    return { ...source, url: destination };
  if (response.ok && /^audio\//i.test(response.headers.get('content-type') || '')) {
    // The player must be able to seek this URL without receiving a Cookie.
    return session ? playable(source, null) : source;
  }
  if (response.status >= 500) throw failure('Bandcamp 音频服务暂时不可用（HTTP ' + response.status + '）。');
  return null;
}

async function bestStream(formats, quality, session) {
  const preferred = audio(formats, quality);
  if (!preferred) return null;
  const first = await playable(preferred, session);
  if (first) return first;
  const alternate = audio(formats, preferred.quality === 'standard' ? 'high' : 'standard');
  if (alternate && alternate.url !== preferred.url) return playable(alternate, session);
  return null;
}

function cachedFlac(session, id) {
  return session && /^t[1-9]\d*$/.test(id) && host.files.url?.('flac/' + session.user.id + '/' + id + '.flac');
}

export function trackMenu({ track }) {
  if (!flacDownloadsEnabled || !active?.locations[track.id] || cachedFlac(active, track.id)) return [];
  return [{ id: 'download-flac', title: '下载已购 FLAC' }];
}

export async function menuAction({ id, track }) {
  if (!flacDownloadsEnabled || id !== 'download-flac') return {};
  const { session, r } = await locate(track.id);
  if (!session || !r.receipt) throw failure('这项购买没有可用的下载入口。');
  if (cachedFlac(session, track.id)) return { toast: '本机已有这首 FLAC。' };
  const key = session.user.id + '/' + r.album.id;
  if (flacJobs.has(key)) return { toast: '这张作品正在下载。' };
  const job = {};
  flacJobs.set(key, job);
  try {
    const receipt = new URL(r.receipt, MAIN);
    if (receipt.protocol !== 'https:' || receipt.username || receipt.password || receipt.port ||
        !(receipt.origin === MAIN || /^[a-z0-9-]+\.bandcamp\.com$/.test(receipt.hostname)) ||
        receipt.pathname !== '/download') throw failure('无法识别购买下载入口。');
    receipt.searchParams.set('_', String(Date.now()));
    const headers = { 'Cache-Control': 'no-cache' };
    if (receipt.origin === MAIN) headers.Cookie = session.cookie;
    const response = await request(receipt.href, { redirect: 'error', headers });
    if (!response.ok) throw failure('读取购买下载页失败（HTTP ' + response.status + '）。');
    const page = pageData(await response.text(), 'data-blob', 'pagedata');
    const item = page.digital_items?.find(d => numericId(d.item_id) === r.purchaseItem);
    const url = item?.downloads?.flac?.url;
    if (!url) throw failure('该作品当前没有可下载的 FLAC。');
    const full = await details(r, session);
    unchanged(session.version);
    if (!full.tracks.some(t => t.id === track.id)) throw failure('无法匹配购买曲目。');
    let proc;
    try { proc = await host.spawn('python3', ['-I', host.dir + '/download_flac.py']); }
    catch { throw failure('下载 FLAC 需要安装 Python 3.8 或更新版本，并在插件菜单允许运行本地程序。', 'setup'); }
    try {
      await proc.write(JSON.stringify({ url: new URL(url, receipt.href).href, owner: session.user.id,
        dataDir: host.dataDir, selected: track.id, single: r.album.kind === 'single' ? 't' + r.album.id.slice(1) : null,
        tracks: full.tracks.map(t => ({ id: t.id, name: t.name })),
        proxy: host.setting('useProxy') === 'true' ? host.setting('proxyAddress') || 'http://127.0.0.1:7890' : null }));
      await proc.closeStdin();
    } catch (err) { proc.kill(); throw err; }
    proc.wait().then(code => {
      if (active !== session) return;
      if (code === 0) {
        const paths = full.tracks.filter(t => cachedFlac(session, t.id)).map(t => 'stream/' + t.id);
        for (let i = 0; i < paths.length; i += 32) host.cache.invalidate(paths.slice(i, i + 32));
      }
      host.ui.toast(code === 0 ? 'FLAC 已就绪，下次播放优先使用。' :
        code === 2 ? '下载包中没有可确认匹配的 FLAC 曲目。' :
        code === 3 ? 'Bandcamp 尚未提供可用下载文件，请重试或到官方购买页确认下载状态。' :
        code === 4 ? 'Bandcamp 提示下载链接已过期。请在 Bandcamp 官网收藏页打开该作品的 Download，按页面提示重新验证。' : 'FLAC 下载失败，请检查网络和磁盘空间后重试。');
    }).catch(() => {}).finally(() => flacJobs.delete(key));
    return { toast: '正在下载已购 FLAC。专辑会按整包下载。' };
  } catch (err) { flacJobs.delete(key); throw err; }
}

export async function stream({ id, quality = 'standard' }) {
  const version = generation;
  const local = cachedFlac(await sessionForRead(), id);
  unchanged(version);
  if (local) return { url: local, type: 'flac', quality: 'lossless' };
  let located = await locate(id);
  let hadFile = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { r, session, cursor } = located;
    const formats = r.files.get(id);
    hadFile ||= !!audio(formats, quality);
    const result = await bestStream(formats, quality, session);
    unchanged(version);
    if (result) return result;
    if (!session || attempt || !hadFile) break;
    session.pages.delete(cursor);
    located = await locate(id);
  }
  const { r, session } = located;
  if (session && r.url && !r.tracks.find(t => t.id === id)?.unavailable) {
    const published = await getPublic(r.url);
    const formats = published.files.get(id);
    hadFile ||= !!audio(formats, quality);
    const result = await bestStream(formats, quality, null);
    unchanged(version);
    if (result) return result;
  }
  if (hadFile) throw failure('Bandcamp 播放地址暂时无法解析，请重试。');
  throw failure('Bandcamp 当前未提供这首歌的播放权限。', 'unavailable');
}
