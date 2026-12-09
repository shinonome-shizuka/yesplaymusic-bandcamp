export const MAIN = 'https://bandcamp.com';
export function failure(message, code) {
  return Object.assign(new Error(message), code ? { code } : {});
}

function httpsURL(value, base) {
  if (typeof value !== 'string' || !value || /[\\\s]/.test(value)) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function releaseURL(value, base) {
  const url = httpsURL(value, base);
  if (!url || !/^[a-z0-9-]+\.bandcamp\.com$/.test(url.hostname) ||
      !/^\/(album|track)\/[\w%-]+\/?$/.test(url.pathname)) return null;
  return url.origin + url.pathname.replace(/\/$/, '');
}

export function cdnURL(value) {
  const url = httpsURL(value, MAIN);
  return url && /^[a-z0-9.-]+\.bcbits\.com$/.test(url.hostname) ? url.href : null;
}

export function audio(files, quality) {
  const formats = quality === 'standard' ? ['mp3-128', 'mp3-v0'] : ['mp3-v0', 'mp3-128'];
  for (const key of formats) {
    const candidate = httpsURL(files?.[key], MAIN);
    const redirect = candidate?.origin === MAIN && candidate.pathname === '/stream_redirect';
    const url = redirect ? candidate.href : cdnURL(files?.[key]);
    if (url) return { url, type: 'mp3', quality: key === 'mp3-v0' ? 'high' : 'standard',
      ...(key === 'mp3-128' ? { bitRate: 128000 } : {}) };
  }
  return null;
}

function entities(value) {
  const names = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
  return value.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (match, key) => {
    if (key[0] !== '#') return names[key.toLowerCase()];
    const hex = key[1].toLowerCase() === 'x';
    const n = parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
  });
}

export function pageData(html, attribute, elementId) {
  if (/<title[^>]*>\s*Client Challenge\s*<\/title>/i.test(html))
    throw failure('Bandcamp 要求网页验证，请稍后重试。');
  const pattern = elementId ? /<div\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
    : /<script\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const match of html.matchAll(pattern)) {
    const tag = match[0];
    if (!tag.includes(attribute) || (elementId && !tag.includes(elementId))) continue;
    const attrs = {};
    for (const a of tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      attrs[a[1].toLowerCase()] = a[2] ?? a[3];
    if (!attrs[attribute] || (elementId && attrs.id !== elementId)) continue;
    try { return JSON.parse(entities(attrs[attribute])); } catch { break; }
  }
  throw failure('无法读取 Bandcamp 页面数据，请重试或检查插件更新。');
}

export function numericId(value) {
  return /^[1-9]\d*$/.test(String(value)) ? String(value) : '';
}
function artists(name, bandId) {
  return name ? [{ name, id: numericId(bandId) || name }] : [];
}
function cover(id) {
  return numericId(id) ? 'https://f4.bcbits.com/img/a' + id + '_10.jpg' : undefined;
}
function track(row, parent, url) {
  const id = numericId(row.track_id ?? row.id);
  if (!id) return null;
  const ms = Number(row.duration);
  return {
    id: 't' + id, name: row.title || parent.name,
    artists: row.artist ? artists(row.artist, row.artist === parent.artists[0]?.name ? parent.artists[0].id : null) : parent.artists,
    album: parent, url: releaseURL(row.title_link, url) || url || undefined,
    ...(row.duration != null && Number.isFinite(ms) && ms >= 0 ? { duration: Math.round(ms * 1000) } : {})
  };
}

// A release holds public metadata separately from the ephemeral per-track files.
function release(key, name, artist, band, art, url, rows, expected) {
  const album = { id: key, name, artists: artists(artist, band), imageUrl: cover(art),
    kind: key[0] === 's' ? 'single' : 'album' };
  const tracks = [], files = new Map();
  for (const row of rows) {
    const t = track(row, album, url);
    if (t && !files.has(t.id)) {
      tracks.push(t);
      if (row.is_capped || row.streaming === false || row.unreleased_track && !row.file)
        t.unavailable = true;
      files.set(t.id, t.unavailable ? {} : row.file || {});
    }
  }
  album.trackCount = Math.max(Number(expected) || 0, tracks.length);
  return { album, tracks, files, url };
}

export function publicRelease(html, url) {
  const data = pageData(html, 'data-tralbum');
  const c = data.current;
  if (!c || !numericId(c.id) || !Array.isArray(data.trackinfo))
    throw failure('Bandcamp 未返回作品曲目列表。');
  const single = c.type === 'track' || data.item_type === 'track';
  return release((single ? 's' : 'a') + c.id, c.title, data.artist, c.band_id,
    data.art_id || c.art_id, url, data.trackinfo, 0);
}

export function collectionRelease(item, lists) {
  const type = item.tralbum_type || ({ album: 'a', track: 't' })[item.item_type];
  const id = numericId(item.tralbum_id ?? item.item_id);
  if (!id || !['a', 't'].includes(type)) return null;
  const hint = item.url_hints;
  const hinted = hint && typeof hint.subdomain === 'string' && typeof hint.slug === 'string'
    ? 'https://' + hint.subdomain + '.bandcamp.com/' + (type === 'a' ? 'album' : 'track') + '/' + hint.slug : null;
  const url = releaseURL(item.item_url) || releaseURL(hinted);
  const raw = lists?.[type + id];
  let rows = Array.isArray(raw) ? raw : [];
  if (type === 't') {
    rows = rows.filter(row => String(row.track_id ?? row.id) === id);
    if (!rows.length) rows = [{ id, title: item.item_title, duration: item.featured_track_duration }];
  }
  return release((type === 't' ? 's' : 'a') + id, item.item_title, item.band_name,
    item.band_id, item.item_art_id, url, rows, item.num_streamable_tracks);
}

// Collection-only (e.g. bonus) tracks and the public album may differ.
export function mergeRelease(owned, published) {
  if (!owned || owned.album.id !== published.album.id) return owned || published;
  const byId = new Map(owned.tracks.map(t => [t.id, t]));
  const tracks = published.tracks.map(t => byId.get(t.id) || t);
  const used = new Set(tracks.map(t => t.id));
  tracks.push(...owned.tracks.filter(t => !used.has(t.id)));
  const files = new Map(published.files);
  for (const [id, formats] of owned.files)
    files.set(id, { ...files.get(id), ...formats });
  owned.album.trackCount = Math.max(owned.album.trackCount, tracks.length);
  return { ...owned, tracks, files };
}
