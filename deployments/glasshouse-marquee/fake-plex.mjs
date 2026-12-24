// A stand-in for a Plex server, with invented titles and generated pictures.
import http from 'node:http';
import zlib from 'node:zlib';
const T = [
  ['The Salt Road', 'movie', 2025, 128, 232, 'A retired navigator takes one last crossing with a stranger who knows the way home.'],
  ['Northlight', 'show', 2024, 0, 175, 'A lighthouse crew keeps logging a ship that sank forty years ago.'],
  ['Quiet Engines', 'movie', 2026, 111, 345, 'Two rival mechanics rebuild the only train that can reach the valley before winter.'],
  ['Harbour Nine', 'movie', 2023, 99, 22, 'A night shift at the docks goes wrong in the smallest possible way.'],
  ['Paper Tigers', 'show', 2025, 0, 285, 'A forger is hired to find out who is copying her.'],
  ['Low Tide', 'movie', 2022, 104, 200, 'Every seven years the causeway opens for a day.'],
  ['The Cartographer of Unfinished Places', 'movie', 2026, 141, 110, 'He mapped a country that did not exist, until people moved there. Then they started asking him where the borders were, and he had to decide.'],
  ['Glass Summer', 'movie', 2024, 93, 12, 'Three friends, one greenhouse and a heatwave.'],
  ['Undertow', 'show', 2023, 0, 215, 'A diver finds a door on the sea bed, and it is locked from the inside.'],
  ['Second Winter', 'movie', 2025, 118, 255, 'The snow came back in June.']];
// The first is an episode part-way through; every fourth is a next episode not started yet.
export const active = [[8, 'episode', .62], [3, 'movie', .31], [2, 'movie', .5], [4, 'episode', 0], [9, 'movie', .87], [1, 'episode', .12], [6, 'movie', .44], [0, 'episode', 0]].map(([i, type, done]) => ({
  ratingKey: String(100 + i), type, title: type === 'episode' ? 'The Second Door' : T[i][0], grandparentTitle: type === 'episode' ? T[i][0] : undefined,
  parentIndex: type === 'episode' ? 2 : undefined, index: type === 'episode' ? 4 : undefined, year: T[i][2], summary: T[i][5], duration: 48 * 60000, viewOffset: Math.round(done * 48 * 60000) || undefined,
  thumb: `/library/metadata/${i}/${type === 'episode' ? 'art' : 'poster'}/1`, grandparentThumb: type === 'episode' ? `/library/metadata/${i}/poster/1` : undefined, art: `/library/metadata/${i}/art/1` }));
// Recently added: a whole show, a season, an episode, then films.
export const recent = { 2: [[1, 'show'], [4, 'season'], [8, 'episode']], 1: [[5, 'movie'], [7, 'movie'], [6, 'movie'], [0, 'movie'], [9, 'movie']] };
const added = ([i, type]) => ({
  ratingKey: String(200 + i), type, title: type === 'season' ? 'Season 3' : type === 'episode' ? 'Slack Water' : T[i][0], parentTitle: type === 'season' ? T[i][0] : undefined, grandparentTitle: type === 'episode' ? T[i][0] : undefined,
  index: { season: 3, episode: 2 }[type], parentIndex: type === 'episode' ? 1 : undefined, leafCount: { show: 17, season: 8 }[type], year: T[i][2], summary: T[i][5], duration: T[i][3] * 60000 || 45 * 60000,
  thumb: `/library/metadata/${i}/${type === 'episode' ? 'art' : 'poster'}/1`, art: `/library/metadata/${i}/art/1` });
const hsl = (h, s, l) => [0, 8, 4].map((n) => { const k = (n + h / 30) % 12; return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))); });
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
export function png(w, h, hue, seed) {
  const raw = Buffer.alloc((w * 3 + 1) * h), top = hsl(hue, .6, .13), mid = hsl(hue + 30, .6, .45), low = hsl(hue + 65, .85, .72);
  const cx = w * (.6 + (seed * 37 % 25) / 100), cy = h * (.3 + (seed * 13 % 14) / 100), R = Math.min(w, h) * .085, hills = [];
  for (let k = 0; k < 4; k++) hills.push([hsl(hue + 25 - k * 10, .42 - k * .05, .34 - k * .085), (x) => h * (.56 + k * .115) + h * .07 * Math.sin(x / w * (5 + k * 2) + seed * 1.7 + k * 2) + h * .028 * Math.sin(x / w * (17 + k * 5) + seed + k)]);
  for (let y = 0, o = 0; y < h; y++) {
    raw[o++] = 0;
    const t = y / h / .72, sky = t < .6 ? mix(top, mid, t / .6) : mix(mid, low, Math.min(1, (t - .6) / .4));
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - cx, y - cy);
      let p = d < R ? mix(low, [255, 255, 255], .6) : mix(sky, low, .4 * Math.exp(-(d - R) / (R * 2.2)));
      for (const [col, f] of hills) if (y > f(x)) p = col;
      raw[o++] = p[0]; raw[o++] = p[1]; raw[o++] = p[2];
    }
  }
  const chunk = (n, d) => { const b = Buffer.concat([Buffer.from(n), d]), l = Buffer.alloc(4), z = Buffer.alloc(4); l.writeUInt32BE(d.length); z.writeUInt32BE(zlib.crc32(b)); return Buffer.concat([l, b, z]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))]);
}
// state: { mode: ok | empty | idle (nothing on the go) | norecent | down | revoked, clientsAfter: polls before the TV's Plex app shows up, log: [] }
export function fakePlex(state) {
  const pics = new Map(); let polls = 0;
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams, p = u.pathname;
    state.log.push({ method: req.method, path: p, query: req.url, token: req.headers['x-plex-token'], target: req.headers['x-plex-target-client-identifier'] });
    const send = (box) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ MediaContainer: box })); };
    const fail = (s) => { res.statusCode = s; res.end(); };
    if (state.mode === 'down') return fail(500);
    if (state.mode === 'revoked' || req.headers['x-plex-token'] !== 'test-token') return fail(401);
    if (p === '/hubs/continueWatching/items') return send({ Metadata: /empty|idle/.test(state.mode) ? [] : active });
    if (p === '/hubs/home/recentlyAdded') return state.mode === 'norecent' ? fail(500) : send({ Metadata: state.mode === 'empty' ? [] : recent[q.get('type')].map(added) });
    if (/^\/library\/metadata\/(201\/allLeaves|204\/children)$/.test(p)) return send({ Metadata: [[550, 0, 0], [551, 1, 1], [552, 1, 1], [555, 1, 0], [556, 1, 0, p.includes('204') ? 7000 : 0]].map(([k, s, v, o]) => ({ ratingKey: String(k), parentIndex: s, viewCount: v || undefined, viewOffset: o || undefined })) });
    if (p === '/identity') return send({ machineIdentifier: 'machine1' });
    if (p === '/clients') return send({ Server: polls++ >= (state.clientsAfter || 0) ? [{ name: 'TV', product: 'Plex for LG', machineIdentifier: 'tv1' }] : [] });
    if (p === '/playQueues' && req.method === 'POST') return send({ playQueueID: 7, playQueueSelectedItemID: 1, Metadata: [{ playQueueItemID: 1, key: '/library/metadata/100', viewOffset: /metadata\/100$/.test(q.get('uri')) ? 5000 : undefined }] });
    if (p === '/player/playback/playMedia') { if (!state.silent) res.end('ok'); return; } // silent: the app never answers, as LG's does
    if (p === '/status/sessions') return send({ Metadata: state.playing ? [{ ratingKey: state.playing, Player: { machineIdentifier: 'tv1' } }] : [] });
    if (p === '/photo/:/transcode') {
      const m = (q.get('url') || '').match(/\/library\/metadata\/(\d+)\/(\w+)/); if (!m) return fail(404);
      const k = m[1] + m[2];
      if (!pics.has(k)) pics.set(k, m[2] === 'art' ? png(960, 540, T[m[1]][4], +m[1] + 1) : png(240, 360, T[m[1]][4], +m[1] + 1));
      res.setHeader('Content-Type', 'image/png'); return res.end(pics.get(k));
    }
    fail(404);
  });
}
