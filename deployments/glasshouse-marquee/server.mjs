// Plex Watchlist for the TV launcher. Holds the Plex token so the TV never does.
// Node standard library only, so it runs on a stock image from a ConfigMap.
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const IMG = { poster: [360, 540], art: [1920, 1080], logo: [800, 320] };
const IMG_TYPES = /^image\/(jpeg|png|webp)$/;
const IMG_MAX = 6 * 1024 * 1024;

export function createApp(cfg) {
  const c = {
    token: '', plexUrl: '', playerUrl: '', discoverUrl: 'https://discover.provider.plex.tv',
    resizeUrl: 'https://images.plex.tv', origins: ['http://localhost:8080'],
    player: '', clientId: 'glasshouse-marquee', ttl: 10 * 60e3, limit: 20,
    playWait: 20e3, playPoll: 1500, log: console.log, ...cfg
  };
  let cache = null, loading = null, machineId = null;
  const images = new Map();

  const headers = (extra) => ({
    Accept: 'application/json', 'X-Plex-Token': c.token, 'X-Plex-Client-Identifier': c.clientId,
    'X-Plex-Product': 'Glasshouse Marquee', 'X-Plex-Version': '1.0', ...extra
  });
  // The token travels in a header only, so no URL that reaches a log carries it.
  async function plex(base, path, params, opt = {}) {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
    const r = await fetch(url, { method: opt.method || 'GET', headers: headers(opt.headers), signal: AbortSignal.timeout(opt.timeout || 10e3) });
    if (!r.ok) throw Object.assign(new Error(`Plex answered ${r.status} for ${url.pathname}`), { status: r.status });
    return opt.raw ? r : (await r.json()).MediaContainer || {};
  }

  async function serverId() {
    if (!machineId) machineId = (await plex(c.plexUrl, '/identity')).machineIdentifier;
    return machineId;
  }
  async function findOnServer(m) {
    if (!c.plexUrl || !m.guid) return null;
    try {
      const hit = ((await plex(c.plexUrl, '/library/all', { guid: m.guid, type: m.type === 'show' ? 2 : 1 })).Metadata || [])[0];
      return hit ? String(hit.ratingKey) : null;
    } catch (e) { c.log('library lookup failed: ' + e.message); return null; }
  }
  const image = (m, type) => ((m.Image || []).find((i) => i.type === type) || {}).url;

  async function load() {
    const box = await plex(c.discoverUrl, '/library/sections/watchlist/all', {
      sort: 'watchlistedAt:desc', includeCollections: 1, includeExternalMedia: 1,
      'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': c.limit
    });
    const list = (box.Metadata || []).slice(0, c.limit);
    const keys = await Promise.all(list.map(findOnServer));
    images.clear();
    const items = list.map((m, i) => {
      const id = String(m.ratingKey || '').replace(/[^\w-]/g, '');
      const src = { poster: image(m, 'coverPoster') || m.thumb, art: image(m, 'background') || m.art, logo: image(m, 'clearLogo') };
      const out = {
        id, title: m.title || '', type: m.type === 'show' ? 'show' : 'movie', year: m.year || null,
        minutes: m.duration ? Math.round(m.duration / 60000) : null, seasons: m.childCount || null,
        summary: m.summary || '', rating: m.contentRating || '', genres: (m.Genre || []).slice(0, 2).map((g) => g.tag),
        onServer: !!keys[i]
      };
      for (const kind of Object.keys(IMG)) {
        const ok = typeof src[kind] === 'string' && /^https:\/\//.test(src[kind]);
        if (ok) images.set(id + '/' + kind, src[kind]);
        out[kind] = ok ? `/v1/img/${id}/${kind}` : null;
      }
      return { out, key: keys[i] };
    });
    cache = { at: Date.now(), items: items.map((x) => x.out), keys: new Map(items.map((x) => [x.out.id, x.key])) };
    return cache;
  }
  async function watchlist() {
    if (cache && Date.now() - cache.at < c.ttl) return { ...cache, stale: false };
    loading = loading || load().finally(() => { loading = null; });
    try { return { ...(await loading), stale: false }; }
    catch (e) {
      // A revoked token must show as such; anything else falls back to the last list.
      if (cache && e.status !== 401) { c.log('refresh failed, serving the last list: ' + e.message); return { ...cache, stale: true }; }
      throw e;
    }
  }

  async function sendImage(res, key) {
    if (!cache) await watchlist();
    const src = images.get(key);
    if (!src) return json(res, 404, { error: 'not_found' });
    const kind = key.split('/')[1], [w, h] = IMG[kind];
    // Always resized: an original backdrop can be 4K, about 33 MB once decoded on the TV.
    const tries = [
      () => plex(c.plexUrl, '/photo/:/transcode', { width: w, height: h, minSize: kind === 'logo' ? 0 : 1, upscale: 0, format: kind === 'logo' ? 'png' : 'jpeg', url: src }, { raw: true, headers: { Accept: 'image/*' } }),
      async () => { // Public resizer: sent without the token.
        const u = new URL('/photo', c.resizeUrl);
        u.search = new URLSearchParams({ width: w, height: h, scale: 1, url: src });
        const r = await fetch(u, { signal: AbortSignal.timeout(10e3) });
        if (!r.ok) throw new Error('resizer answered ' + r.status);
        return r;
      }
    ];
    for (const t of c.plexUrl ? tries : tries.slice(1)) {
      try {
        const r = await t(), type = (r.headers.get('content-type') || '').split(';')[0];
        if (!IMG_TYPES.test(type)) throw new Error('unexpected type ' + type);
        const body = Buffer.from(await r.arrayBuffer());
        if (body.length > IMG_MAX) throw new Error('image too large');
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        return res.end(body);
      } catch (e) { c.log(`image ${key}: ${e.message}`); }
    }
    json(res, 502, { error: 'image_unavailable' });
  }

  // Plex remote control (Companion): wait for the TV's Plex app, then start the title on it.
  async function play(id) {
    await watchlist();
    const key = cache.keys.get(id);
    if (!key) return [404, { error: 'not_on_server' }];
    const until = Date.now() + c.playWait;
    let target = null;
    while (!target) {
      const all = (await plex(c.plexUrl, '/clients')).Server || [];
      target = all.find((p) => (c.player ? p.name === c.player : /\bLG\b|webOS/i.test(`${p.product} ${p.platform || ''}`)));
      if (target) break;
      if (Date.now() + c.playPoll > until) return [504, { error: 'player_not_found' }];
      await new Promise((r) => setTimeout(r, c.playPoll));
    }
    const machine = await serverId(), path = '/library/metadata/' + key;
    const queue = await plex(c.plexUrl, '/playQueues', { type: 'video', uri: `server://${machine}/com.plexapp.plugins.library${path}`, continuous: 1, shuffle: 0, repeat: 0 }, { method: 'POST' });
    const item = (queue.Metadata || []).find((m) => m.playQueueItemID === queue.playQueueSelectedItemID) || (queue.Metadata || [])[0] || {};
    const at = new URL(c.playerUrl || c.plexUrl); // the address the TV itself uses for Plex
    await plex(c.plexUrl, '/player/playback/playMedia', {
      commandID: 1, type: 'video', providerIdentifier: 'com.plexapp.plugins.library', machineIdentifier: machine,
      protocol: at.protocol.slice(0, -1), address: at.hostname, port: at.port || (at.protocol === 'https:' ? 443 : 80),
      key: item.key || path, offset: item.viewOffset || 0, containerKey: `/playQueues/${queue.playQueueID}?window=100&own=1`
    }, { raw: true, headers: { 'X-Plex-Target-Client-Identifier': target.machineIdentifier } });
    return [200, { ok: true }];
  }

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }
  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0], origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin && c.origins.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'X-Marquee', 'Access-Control-Max-Age': '600' });
        return res.end();
      }
      if (path === '/healthz') return json(res, 200, { ok: true });
      if (!c.token) return json(res, 503, { error: 'no_token' });
      if (req.method === 'GET' && path === '/v1/watchlist') {
        const w = await watchlist();
        return json(res, 200, { updated: w.at, stale: w.stale, items: w.items });
      }
      const img = path.match(/^\/v1\/img\/([\w-]+\/(?:poster|art|logo))$/);
      if (req.method === 'GET' && img) return await sendImage(res, img[1]);
      const go = path.match(/^\/v1\/play\/([\w-]+)$/);
      if (req.method === 'POST' && go) {
        // A custom header forces a CORS preflight, so other web pages cannot start playback.
        if (req.headers['x-marquee'] !== '1') return json(res, 403, { error: 'forbidden' });
        return json(res, ...(await play(go[1])));
      }
      json(res, 404, { error: 'not_found' });
    } catch (e) {
      c.log(`${req.method} ${path}: ${e.message}`);
      if (!res.headersSent) json(res, 502, { error: e.status === 401 ? 'token_rejected' : 'plex_unavailable' });
      else res.destroy();
    }
  });
  return server;
}

// realpath: a ConfigMap mounts files as symlinks, and import.meta.url is the file behind them.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const e = process.env, port = +(e.PORT ?? 8099);
  const server = createApp({
    token: (e.PLEX_TOKEN || '').trim(), plexUrl: e.PLEX_URL || '', playerUrl: e.PLEX_PLAYER_URL || '', player: e.PLEX_PLAYER || '',
    ...(e.ALLOWED_ORIGINS ? { origins: e.ALLOWED_ORIGINS.split(',') } : {}),
    ...(e.DISCOVER_URL ? { discoverUrl: e.DISCOVER_URL } : {}), ...(e.RESIZE_URL ? { resizeUrl: e.RESIZE_URL } : {})
  });
  server.listen(port, e.HOST || '0.0.0.0', () => console.log('listening on ' + port));
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections(); });
}
