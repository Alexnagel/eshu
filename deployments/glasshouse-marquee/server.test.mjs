import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { fakePlex } from './fake-plex.mjs';
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + s.address().port)));
async function setup(t, state = {}, cfg = {}) {
  const st = { mode: 'ok', log: [], ...state }, lines = [], fake = fakePlex(st), at = await listen(fake);
  const app = createApp({ token: 'test-token', plexUrl: at, discoverUrl: at, resizeUrl: at, playPoll: 10, playWait: 200, log: (l) => lines.push(l), ...cfg });
  const url = await listen(app);
  t.after(() => { for (const s of [fake, app]) { s.closeAllConnections(); s.close(); } });
  return { st, url, lines, get: async (p, o) => { const r = await fetch(url + p, o); return { status: r.status, headers: r.headers, body: await r.json() }; } };
}
const POST = { method: 'POST', headers: { 'X-Marquee': '1' } };
test('lists the watchlist without leaking the token or library keys', async (t) => {
  const { get, st } = await setup(t), r = await get('/v1/watchlist');
  assert.equal(r.status, 200); assert.equal(r.body.items.length, 10);
  assert.deepEqual([r.body.items[0].title, r.body.items[0].minutes, r.body.items[0].onServer, r.body.items[2].onServer], ['The Salt Road', 128, true, false]);
  assert.equal(r.body.items[0].logo, null);
  assert.ok(!JSON.stringify(r.body).includes('test-token'));
  assert.ok(st.log.every((l) => !l.query.includes('test-token')));
});
test('asks Plex once within the cache time, also for simultaneous requests', async (t) => {
  const { get, st } = await setup(t);
  await Promise.all([get('/v1/watchlist'), get('/v1/watchlist')]); await get('/v1/watchlist');
  assert.equal(st.log.filter((l) => l.path.includes('watchlist')).length, 1);
});
test('serves the last list when Plex goes down, and says so', async (t) => {
  const { get, st } = await setup(t, {}, { ttl: 0 }); await get('/v1/watchlist'); st.mode = 'down';
  const r = await get('/v1/watchlist'); assert.equal(r.status, 200); assert.equal(r.body.stale, true); assert.equal(r.body.items.length, 10);
});
test('reports empty, unavailable, revoked and missing token', async (t) => {
  const { get, st } = await setup(t, { mode: 'empty' }, { ttl: 0 });
  assert.deepEqual((await get('/v1/watchlist')).body.items, []);
  st.mode = 'revoked'; assert.deepEqual((await get('/v1/watchlist')).body, { error: 'token_rejected' });
  const b = await setup(t, { mode: 'down' }); assert.deepEqual((await b.get('/v1/watchlist')).body, { error: 'plex_unavailable' });
  const n = await setup(t, {}, { token: '' }); assert.equal((await n.get('/v1/watchlist')).body.error, 'no_token'); assert.equal((await n.get('/healthz')).status, 200);
});
test('serves only images from the list', async (t) => {
  const { url, get } = await setup(t), ok = await fetch(url + '/v1/img/k0/poster');
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('content-type'), 'image/png'); assert.ok((await ok.arrayBuffer()).byteLength > 1000);
  assert.equal((await get('/v1/img/nope/poster')).status, 404); assert.equal((await get('/v1/img/k0/other')).status, 404);
});
test('starts a title once the TV app shows up', async (t) => {
  const { get, st } = await setup(t, { clientsAfter: 3 }, { playerUrl: 'http://192.0.2.7:32400' });
  assert.equal((await get('/v1/play/k0', POST)).status, 200);
  const p = st.log.at(-1); assert.equal(p.path, '/player/playback/playMedia'); assert.equal(p.target, 'tv1');
  const q = new URL(p.query, 'http://x').searchParams; assert.equal(q.get('offset'), '5000'); assert.equal(q.get('machineIdentifier'), 'machine1'); assert.deepEqual([q.get('address'), q.get('port')], ['192.0.2.7', '32400']);
});
test('refuses playback without the header, for titles not on the server, or with no TV', async (t) => {
  const { get } = await setup(t, { clientsAfter: 999 });
  assert.equal((await get('/v1/play/k0', { method: 'POST' })).status, 403);
  assert.equal((await get('/v1/play/k2', POST)).body.error, 'not_on_server');
  assert.equal((await get('/v1/play/k0', POST)).body.error, 'player_not_found');
});
test('only the launcher origin may read it', async (t) => {
  const { get } = await setup(t);
  assert.equal((await get('/v1/watchlist', { headers: { Origin: 'http://localhost:8080' } })).headers.get('access-control-allow-origin'), 'http://localhost:8080');
  assert.equal((await get('/v1/watchlist', { headers: { Origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);
});
test('starts through a symlink, as a ConfigMap mounts it', async (t) => {
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs'), { spawn } = await import('node:child_process'), { join } = await import('node:path'), { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'marquee-')), link = join(dir, 'server.mjs');
  symlinkSync(new URL('./server.mjs', import.meta.url).pathname, link);
  const p = spawn(process.execPath, [link], { env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1' } });
  t.after(() => { p.kill(); rmSync(dir, { recursive: true }); });
  const line = await new Promise((r, x) => { p.stdout.once('data', (d) => r(String(d))); p.once('exit', () => x(new Error('exited at once'))); });
  assert.match(line, /listening/);
});
