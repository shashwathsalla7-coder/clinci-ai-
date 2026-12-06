// Lock Priya's 2 calendar links with a secret header (2026-11-28). Without the lock, anyone who finds the public
// address can ask "whose number is this?" or make fake bookings.
//   node tools/lock-voice-webhooks.mjs status    is it locked?  (a call WITHOUT the secret: 200 = open, 403 = locked)
//   node tools/lock-voice-webhooks.mjs prepare   copies the secret from voice-webhook-secret.txt on the Desktop into
//                                                dashboard/.env (VOICE_WEBHOOK_SECRET) so the dashboard + tests keep working
//   node tools/lock-voice-webhooks.mjs lock      ONLY AFTER the header X-Voice-Secret is added to BOTH of Priya's tools
//   node tools/lock-voice-webhooks.mjs unlock    undo (if Priya cannot reach the calendar)
// Lock/unlock: export both workflows (backup in backups/), switch the webhook node to "Header Auth" with the
// n8n credential "Voice webhook secret", import, publish, wait, then prove: no secret -> 403, with secret -> 200.
// The secret is never printed.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { voiceSecretHeader } from './voice-secret.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook/';
const N8N = process.env.N8N_BIN || path.join(process.env.LOCALAPPDATA || '', 'npm-cache/_npx/5a772f630656e2ea/node_modules/n8n/bin/n8n');
const FLOWS = [{ id: 'UuPkGejHy0cBkOqs', path: 'multi-doctor-calendar', probe: { action: 'check_availability', doctor_id: 'ram', start: '2030-01-07T00:00:00+05:30', end: '2030-01-07T23:59:00+05:30' } },
               { id: '8SsRnNn2TW7kXhXr', path: 'clinic-cancel-reschedule-v2', probe: { action: 'find_booking', from_number: '+919000000001' } }];
const CRED = { httpHeaderAuth: { id: 'VoiceHookSecret1', name: 'Voice webhook secret' } };
const mode = process.argv[2];

const isLocked = (s) => s === 401 || s === 403, isIn = (s) => s >= 200 && s < 500 && !isLocked(s);   // 400 = reached, just a test question
const probe = async (f, headers = {}) => { try { const r = await fetch(BASE + f.path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(f.probe), signal: AbortSignal.timeout(30000) }); return r.status; } catch { return 0; } };
const n8n = (...a) => { const r = spawnSync(process.execPath, [N8N, ...a], { encoding: 'utf8', timeout: 180e3 }); if (r.status !== 0) throw new Error(a[0] + ' failed: ' + (r.stderr || r.stdout).trim().slice(-300)); return r.stdout; };

if (mode === 'status') {
  for (const f of FLOWS) { const s = await probe(f); console.log(f.path + ': ' + (isLocked(s) ? 'LOCKED' : isIn(s) ? 'OPEN (no secret needed)' : 'not reachable (' + s + ')')); }
  console.log('dashboard/.env has the secret: ' + (Object.keys(voiceSecretHeader()).length ? 'yes' : 'no'));
} else if (mode === 'prepare') {
  const envFile = path.join(ROOT, 'dashboard', '.env');
  const env = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  if (/^VOICE_WEBHOOK_SECRET=.+$/m.test(env)) { console.log('dashboard/.env already has VOICE_WEBHOOK_SECRET'); process.exit(0); }
  const src = [path.join(homedir(), 'OneDrive', 'Desktop', 'voice-webhook-secret.txt'), path.join(homedir(), 'Desktop', 'voice-webhook-secret.txt')].find(existsSync);
  if (!src) { console.log('voice-webhook-secret.txt not found on the Desktop'); process.exit(1); }
  // the file may hold a few lines of instructions: the secret is the one long code in it
  const codes = readFileSync(src, 'utf8').split(/\s+/).filter((t) => /^[A-Za-z0-9_\-]{24,}$/.test(t));
  if (codes.length !== 1) { console.log('the secret file does not look right (expected exactly one long code, found ' + codes.length + ')'); process.exit(1); }
  const s = codes[0];
  appendFileSync(envFile, (env && !env.endsWith('\n') ? '\n' : '') + 'VOICE_WEBHOOK_SECRET=' + s + '\n');
  console.log('done: dashboard/.env now has VOICE_WEBHOOK_SECRET (restart the dashboard to use it)');
} else if (mode === 'lock' || mode === 'unlock') {
  const hdr = voiceSecretHeader();
  if (mode === 'lock' && !Object.keys(hdr).length) { console.log('run "prepare" first'); process.exit(1); }
  const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const bdir = path.join(ROOT, 'backups', `voice-${mode}-${stamp}`), idir = path.join(bdir, 'import');
  mkdirSync(idir, { recursive: true });
  for (const f of FLOWS) {
    const file = path.join(bdir, f.id + '.json');
    n8n('export:workflow', '--id=' + f.id, '--output=' + file);
    let w = JSON.parse(readFileSync(file, 'utf8')); w = Array.isArray(w) ? w[0] : w;
    const hook = w.nodes.find((n) => n.type === 'n8n-nodes-base.webhook' && n.parameters.path === f.path);
    if (!hook) throw new Error('webhook node not found in ' + f.id);
    if (mode === 'lock') { hook.parameters.authentication = 'headerAuth'; hook.credentials = { ...(hook.credentials || {}), ...CRED }; }
    else { delete hook.parameters.authentication; if (hook.credentials) delete hook.credentials.httpHeaderAuth; }
    writeFileSync(path.join(idir, f.id + '.json'), JSON.stringify(w, null, 2));
  }
  n8n('import:workflow', '--separate', '--input=' + idir);
  for (const f of FLOWS) n8n('publish:workflow', '--id=' + f.id);
  console.log(`backup of the old versions: ${bdir}\nwaiting for n8n to pick up the change...`);
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) {
    await new Promise((r) => setTimeout(r, 6000));
    const res = await Promise.all(FLOWS.map(async (f) => [await probe(f), await probe(f, hdr)]));
    ok = res.every(([no, yes]) => (mode === 'lock' ? isLocked(no) : isIn(no)) && isIn(yes));
    if (ok || i === 39) FLOWS.forEach((f, k) => console.log(`${f.path}: without secret ${res[k][0]}, with secret ${res[k][1]}`));
  }
  console.log(ok ? (mode === 'lock' ? 'LOCKED: only callers with the secret get in.' : 'UNLOCKED again.') : 'NOT confirmed yet: run "status" in a minute.');
  process.exit(ok ? 0 : 1);
} else { console.log('usage: node tools/lock-voice-webhooks.mjs status|prepare|lock|unlock'); process.exit(1); }
