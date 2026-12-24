// Plex's Continue Watching and recently added titles for the TV launcher. Holds the Plex token so the TV never does.
// Node standard library only, so it runs on a stock image from a ConfigMap.
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const IMG = { wide: [640, 360], poster: [360, 540], art: [1920, 1080], logo: [800, 320] };
const IMG_TYPES = /^image\/(jpeg|png|webp)$/;
const IMG_MAX = 6 * 1024 * 1024;

export function createApp(cfg) {
  const c = {
    token: '', plexUrl: '', playerUrl: '', origins: ['http://localhost:8080'],
    player: '', clientId: 'glasshouse-marquee', ttl: 60e3, limit: 20,
    recent: 12, startWait: 6e3, playWait: 20e3, playPoll: 1500, log: console.log, ...cfg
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
  const image = (m, type) => ((m.Image || []).find((i) => i.type === type) || {}).url;

  // What the token's own account is part-way through, plus the next episodes Plex puts there.
  async function load() {
    const ask = async (path, size, more) => ((await plex(c.plexUrl, path, { ...more, 'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': size })).Metadata || []).slice(0, size);
    // Recently added is an extra: when it fails, the last lists stay and Continue Watching still works.
    const recent = (type, had) => ask('/hubs/home/recentlyAdded', c.recent, { type }).catch((e) => { c.log('recently added: ' + e.message); return had || []; });
    const old = (cache || {}).raw || {};
    const [items, tv, films] = await Promise.all([ask('/hubs/continueWatching/items', c.limit), recent(2, old.tv), recent(1, old.films)]);
    const next = { at: Date.now(), stale: false, raw: { tv, films }, items: [], tv: [], films: [], keys: new Map(), offsets: new Map() }, pictures = [];
    for (const [list, m] of [...tv.map((m) => ['tv', m]), ...films.map((m) => ['films', m]), ...items.map((m) => ['items', m])]) {
      const key = String(m.ratingKey || '').replace(/\D/g, ''), ep = m.type === 'episode', group = m.type === 'season' || m.type === 'show', at = m.viewOffset || 0;
      if (!key) continue;
      const art = image(m, 'background') || m.grandparentArt || m.art;
      const src = { wide: (ep && m.thumb) || art, poster: m.grandparentThumb || m.thumb, art, logo: image(m, 'clearLogo') };
      const out = {
        id: key, title: m.grandparentTitle || (m.type === 'season' && m.parentTitle) || m.title || '', year: m.year || null, summary: m.summary || '', rating: m.contentRating || '',
        minutes: m.duration && !group ? Math.round(m.duration / 60000) : null, progress: m.duration ? Math.min(1, at / m.duration) : 0,
        left: at && m.duration ? Math.max(1, Math.round((m.duration - at) / 60000)) : null,
        episode: ep ? { season: m.parentIndex ?? null, number: m.index ?? null, title: m.title || '' } : null,
        group: group ? { season: m.type === 'season' ? m.index ?? null : null, episodes: m.leafCount || null } : null
      };
      for (const kind of Object.keys(IMG)) {
        const ok = typeof src[kind] === 'string' && (/^https:\/\//.test(src[kind]) || /^\/library\/[\w/-]+$/.test(src[kind]));
        if (ok) pictures.push([key + '/' + kind, src[kind]]);
        out[kind] = ok ? `/v1/img/${key}/${kind}?v=${m.updatedAt || 0}` : null;
      }
      next[list].push(out); next.keys.set(key, group ? m.type : 'title'); next.offsets.set(key, at);
    }
    images.clear(); pictures.forEach(([k, v]) => images.set(k, v));
    return (cache = next);
  }
  async function titles() {
    if (cache && Date.now() - cache.at < c.ttl) return cache;
    loading = loading || load().finally(() => { loading = null; });
    try { return await loading; }
    catch (e) {
      // A revoked token must show as such; anything else falls back to the last list.
      if (cache && e.status !== 401) { c.log('refresh failed, serving the last list: ' + e.message); return { ...cache, stale: true }; }
      throw e;
    }
  }

  async function sendImage(res, key) {
    if (!cache) await titles();
    const src = images.get(key);
    if (!src) return json(res, 404, { error: 'not_found' });
    const kind = key.split('/')[1], [w, h] = IMG[kind];
    // Always resized: an original backdrop can be 4K, about 33 MB once decoded on the TV.
    try {
      const r = await plex(c.plexUrl, '/photo/:/transcode', { width: w, height: h, minSize: kind === 'logo' ? 0 : 1, upscale: 0, format: kind === 'logo' ? 'png' : 'jpeg', url: src }, { raw: true, headers: { Accept: 'image/*' } });
      const type = (r.headers.get('content-type') || '').split(';')[0], body = Buffer.from(await r.arrayBuffer());
      if (!IMG_TYPES.test(type)) throw new Error('unexpected type ' + type);
      if (body.length > IMG_MAX) throw new Error('image too large');
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    } catch (e) { c.log(`image ${key}: ${e.message}`); }
    json(res, 502, { error: 'image_unavailable' });
  }

  // Plex remote control (Companion): wait for the TV's Plex app, then start the title on it.
  async function play(id) {
    await titles();
    const kind = cache.keys.get(id);
    if (!kind) return [404, { error: 'not_found' }];
    let key = id, offset = cache.offsets.get(id) || 0;
    if (kind !== 'title') { // a show or season: the episode being watched, else the first one not seen
      const all = (await plex(c.plexUrl, `/library/metadata/${id}/${kind === 'show' ? 'allLeaves' : 'children'}`)).Metadata || [];
      const next = all.find((e) => e.viewOffset) || all.find((e) => !e.viewCount && e.parentIndex !== 0) || all[0];
      if (!next) return [404, { error: 'not_found' }];
      key = String(next.ratingKey); offset = next.viewOffset || 0;
    }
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
    // The LG app often starts at once but never answers, so then ask the server whether it plays.
    const started = async () => ((await plex(c.plexUrl, '/status/sessions')).Metadata || []).some((m) => String(m.ratingKey) === key && (m.Player || {}).machineIdentifier === target.machineIdentifier);
    await plex(c.plexUrl, '/player/playback/playMedia', {
      commandID: 1, type: 'video', providerIdentifier: 'com.plexapp.plugins.library', machineIdentifier: machine,
      protocol: at.protocol.slice(0, -1), address: at.hostname, port: at.port || (at.protocol === 'https:' ? 443 : 80),
      key: item.key || path, offset: item.viewOffset || offset, containerKey: `/playQueues/${queue.playQueueID}?window=100&own=1`
    }, { raw: true, timeout: c.startWait, headers: { 'X-Plex-Target-Client-Identifier': target.machineIdentifier } }).catch(async (e) => {
      if (e.name !== 'TimeoutError' || !(await started())) throw e;
    });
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
      if (req.method === 'GET' && path === '/v1/continue') {
        const w = await titles();
        return json(res, 200, { updated: w.at, stale: w.stale, items: w.items, tv: w.tv, films: w.films });
      }
      const img = path.match(/^\/v1\/img\/([\w-]+\/(?:wide|poster|art|logo))$/);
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
    ...(e.ALLOWED_ORIGINS ? { origins: e.ALLOWED_ORIGINS.split(',') } : {})
  });
  server.listen(port, e.HOST || '0.0.0.0', () => console.log('listening on ' + port));
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections(); });
}
