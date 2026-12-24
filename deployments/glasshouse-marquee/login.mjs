// Gets a Plex token with a plex.tv/link code and puts it on the clipboard. It is never printed.
import { spawnSync } from 'node:child_process';
const H = { Accept: 'application/json', 'X-Plex-Product': 'Glasshouse Marquee', 'X-Plex-Client-Identifier': 'glasshouse-marquee', 'X-Plex-Device-Name': 'Glasshouse Marquee' };
const call = async (path, method = 'GET') => {
  const r = await fetch('https://plex.tv/api/v2/pins' + path, { method, headers: H, signal: AbortSignal.timeout(10e3) });
  if (!r.ok) throw new Error('plex.tv answered ' + r.status);
  return r.json();
};
const pin = await call('', 'POST');
console.log(`Open https://plex.tv/link and enter: ${pin.code}`);
if (process.argv.includes('--check')) process.exit(0);
for (const end = Date.now() + 10 * 60e3; Date.now() < end;) {
  await new Promise((r) => setTimeout(r, 2000));
  const { authToken } = await call('/' + pin.id);
  if (!authToken) continue;
  if (spawnSync('pbcopy', { input: authToken }).status !== 0) { console.error('Could not reach the clipboard. Nothing was saved.'); process.exit(1); }
  console.log('Signed in. The token is on your clipboard: paste it into Bitwarden as "glasshouse-plex-token", then copy something else.');
  process.exit(0);
}
console.error('The code expired. Run this again.'); process.exit(1);
