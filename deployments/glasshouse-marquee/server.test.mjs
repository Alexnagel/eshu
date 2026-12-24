import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { fakePlex } from './fake-plex.mjs';
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + s.address().port)));
async function setup(t, state = {}, cfg = {}) {
  const st = { mode: 'ok', log: [], ...state }, fake = fakePlex(st), at = await listen(fake);
  const app = createApp({ token: 'test-token', plexUrl: at, playPoll: 10, playWait: 200, log: () => {}, ...cfg });
  const url = await listen(app);
  t.after(() => { for (const s of [fake, app]) { s.closeAllConnections(); s.close(); } });
  return { st, url, get: async (p, o) => { const r = await fetch(url + p, o); return { status: r.status, headers: r.headers, body: await r.json() }; } };
}
const LIST = '/v1/continue', POST = { method: 'POST', headers: { 'X-Marquee': '1' } };
test('lists what is being watched, with episode and progress, and never the token', async (t) => {
  const { get, st } = await setup(t), r = await get(LIST), [a, b, , next] = r.body.items;
  assert.equal(r.body.items.length, 8);
  assert.deepEqual([a.id, a.title, a.episode, a.left], ['108', 'Undertow', { season: 2, number: 4, title: 'The Second Door' }, 18]);
  assert.ok(Math.abs(a.progress - .62) < .001); assert.equal(b.episode, null); assert.deepEqual([next.progress, next.left], [0, null]);
  assert.ok(!JSON.stringify(r.body).includes('test-token')); assert.ok(st.log.every((l) => !l.query.includes('test-token')));
});
test('lists recently added shows, seasons, episodes and films', async (t) => {
  const { get, url } = await setup(t), { tv, films } = (await get(LIST)).body;
  assert.deepEqual(tv.map((x) => [x.title, x.group, x.episode, x.minutes]), [
    ['Northlight', { season: null, episodes: 17 }, null, null], ['Paper Tigers', { season: 3, episodes: 8 }, null, null], ['Undertow', null, { season: 1, number: 2, title: 'Slack Water' }, 45]]);
  assert.equal(films.length, 5); assert.equal(films[0].title, 'Low Tide'); assert.equal((await fetch(url + films[0].art)).status, 200);
});
test('recently added failing keeps its last titles and never blocks Continue Watching', async (t) => {
  const { get, st } = await setup(t, { mode: 'norecent' }, { ttl: 0 }), a = (await get(LIST)).body;
  assert.deepEqual([a.items.length, a.tv.length, a.films.length], [8, 0, 0]);
  st.mode = 'ok'; await get(LIST); st.mode = 'norecent';
  const b = (await get(LIST)).body; assert.deepEqual([b.items.length, b.tv.length, b.films.length], [8, 3, 5]);
});
test('a whole show counts as started when one of its episodes plays', async (t) => {
  const { get, st } = await setup(t, { silent: true, playing: '555' }, { startWait: 100 });
  assert.equal((await get('/v1/play/201', POST)).status, 200);
  assert.match(st.log.find((l) => l.path === '/playQueues').query, /metadata%2F555&/); // first unseen, specials skipped
});
test('a season resumes the episode being watched', async (t) => {
  const { get, st } = await setup(t); await get('/v1/play/204', POST);
  assert.match(st.log.find((l) => l.path === '/playQueues').query, /metadata%2F556&/);
  assert.equal(new URL(st.log.at(-1).query, 'http://x').searchParams.get('offset'), '7000');
});
test('asks Plex once within the cache time, also for simultaneous requests', async (t) => {
  const { get, st } = await setup(t);
  await Promise.all([get(LIST), get(LIST)]); await get(LIST);
  assert.equal(st.log.length, 3); // one for each row
});
test('serves the last list when Plex goes down, and says so', async (t) => {
  const { get, st } = await setup(t, {}, { ttl: 0 }); await get(LIST); st.mode = 'down';
  const r = await get(LIST); assert.deepEqual([r.status, r.body.stale, r.body.items.length], [200, true, 8]);
});
test('reports empty, unavailable, revoked and missing token', async (t) => {
  const { get, st } = await setup(t, { mode: 'empty' }, { ttl: 0 });
  assert.deepEqual((await get(LIST)).body.items, []);
  st.mode = 'revoked'; assert.deepEqual((await get(LIST)).body, { error: 'token_rejected' });
  const b = await setup(t, { mode: 'down' }); assert.deepEqual((await b.get(LIST)).body, { error: 'plex_unavailable' });
  const n = await setup(t, {}, { token: '' }); assert.equal((await n.get(LIST)).body.error, 'no_token'); assert.equal((await n.get('/healthz')).status, 200);
});
test('serves only pictures from the list', async (t) => {
  const { url, get } = await setup(t), a = (await get(LIST)).body.items[0];
  for (const k of ['wide', 'poster', 'art']) { const r = await fetch(url + a[k]); assert.equal(r.headers.get('content-type'), 'image/png'); assert.ok((await r.arrayBuffer()).byteLength > 1000); }
  assert.equal(a.logo, null);
  assert.equal((await get('/v1/img/999/poster')).status, 404); assert.equal((await get('/v1/img/108/other')).status, 404);
});
test('starts a title once the TV app shows up, at the address the TV can reach', async (t) => {
  const { get, st } = await setup(t, { clientsAfter: 3 }, { playerUrl: 'http://192.0.2.7:32400' });
  assert.equal((await get('/v1/play/100', POST)).status, 200);
  const p = st.log.at(-1); assert.equal(p.path, '/player/playback/playMedia'); assert.equal(p.target, 'tv1');
  const q = new URL(p.query, 'http://x').searchParams; assert.deepEqual([q.get('offset'), q.get('machineIdentifier'), q.get('address'), q.get('port')], ['5000', 'machine1', '192.0.2.7', '32400']);
});
test('resumes where watching stopped, even if the queue does not say', async (t) => {
  const { get, st } = await setup(t); await get('/v1/play/103', POST);
  assert.equal(new URL(st.log.at(-1).query, 'http://x').searchParams.get('offset'), String(Math.round(.31 * 48 * 60000)));
});
test('an app that starts but never answers counts as started, one that does not start fails', async (t) => {
  const { get, st } = await setup(t, { silent: true, playing: '100' }, { startWait: 100 });
  assert.equal((await get('/v1/play/100', POST)).status, 200);
  st.playing = null; assert.equal((await get('/v1/play/100', POST)).body.error, 'plex_unavailable');
});
test('refuses playback without the header, for unknown titles, or with no TV', async (t) => {
  const { get } = await setup(t, { clientsAfter: 999 });
  assert.equal((await get('/v1/play/100', { method: 'POST' })).status, 403);
  assert.equal((await get('/v1/play/999', POST)).body.error, 'not_found');
  assert.equal((await get('/v1/play/100', POST)).body.error, 'player_not_found');
});
test('only the launcher origin may read it', async (t) => {
  const { get } = await setup(t);
  assert.equal((await get(LIST, { headers: { Origin: 'http://localhost:8080' } })).headers.get('access-control-allow-origin'), 'http://localhost:8080');
  assert.equal((await get(LIST, { headers: { Origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);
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
