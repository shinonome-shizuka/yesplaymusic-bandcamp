import { MAIN, failure, releaseURL } from './data.js';

function configLine(key, value) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw failure('请求包含无效字符。');
  return key + ' = "' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"\n';
}

export async function proxyRequest(url, options, address, depth = 0) {
  address = (address || 'http://127.0.0.1:7890').trim();
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/i.exec(address);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535)
    throw failure('请填写本机 HTTP 代理地址，例如 http://127.0.0.1:7890。', 'setup');
  const origin = new URL(url).origin;
  if (!(origin === MAIN || (/^https:\/\/[a-z0-9-]+\.bandcamp\.com$/.test(origin) && new URL(url).pathname === '/download') || releaseURL(url) || origin === 'https://daily.bandcamp.com') ||
      (options.headers?.Cookie && origin !== MAIN)) throw failure('不支持此请求地址。');
  let config = configLine('url', url);
  for (const [key,value] of Object.entries(options.headers || {}))
    config += configLine('header', key + ': ' + value);
  if (options.body) config += configLine('data-binary', options.body);
  const args = ['--disable', '--silent', '--globoff', '--proto', '=https', '--proxy', address,
    '--noproxy', '', '--compressed', '--connect-timeout', '5', '--max-time', '12',
    '--max-filesize', '12582912', '--suppress-connect-headers', '--dump-header', '-', '--config', '-'];
  if (options.headers?.Range) args.push('--output', host.platform === 'windows' ? 'NUL' : '/dev/null');
  let proc;
  try { proc = await host.spawn('curl', args); }
  catch { throw failure('请在 Bandcamp 插件菜单允许「运行本地程序」，并确认系统已安装 curl。', 'setup'); }
  const lines = [];
  try {
    await proc.write(config);
    await proc.closeStdin();
    let length = 0;
    for (;;) {
      const line = await proc.readLine();
      if (line == null) break;
      length += line.length + 1;
      if (length > 12582912) throw failure('Bandcamp 响应过大。');
      lines.push(line.replace(/\r$/, ''));
    }
    const code = await proc.wait();
    if (code !== 0) throw failure('代理请求失败（curl ' + code + '），请检查本机代理及端口。');
  } catch (err) { try { proc.kill(); } catch {} throw err; }
  let status, i = 0;
  const headers = new Map();
  do {
    headers.clear();
    status = Number(/^HTTP\/\S+ (\d{3})/.exec(lines[i++] || '')?.[1]);
    if (!status) throw failure('代理未返回有效 HTTP 响应。');
    while (i < lines.length && lines[i]) {
      const line = lines[i++], colon = line.indexOf(':');
      if (colon > 0) headers.set(line.slice(0,colon).toLowerCase(), line.slice(colon+1).trim());
    }
    i++;
  } while (status < 200);
  if (status >= 300 && status < 400 && options.redirect !== 'manual') {
    const next = new URL(headers.get('location') || '', url);
    if (options.redirect === 'error' || options.body || depth >= 2 ||
        !(releaseURL(next.href) || next.origin === origin)) throw failure('Bandcamp 返回了不支持的跳转。');
    return proxyRequest(next.href, options, address, depth + 1);
  }
  const body = lines.slice(i).join('\n');
  return { status, ok: status >= 200 && status < 300, headers, url,
    text: async () => body, json: async () => JSON.parse(body) };
}
