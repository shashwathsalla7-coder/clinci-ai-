// Database backup (2026-11-24): full pg_dump of whatsapp_automation, gzip-compressed, checked, old ones pruned.
//   node tools/backup-db.mjs [--dir <folder>] [--keep 14]
// Default folder: %USERPROFILE%\clinic-backups (Windows) or ~/clinic-backups. On the server, run it daily from cron and
// copy the folder off the server (a backup on the same disk does not survive a lost server).
// The dump contains patient data and secrets: keep the folder private.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, readFileSync } from 'node:fs';
import { createGzip, gunzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const dir = arg('--dir', path.join(homedir(), 'clinic-backups'));
const keep = Number(arg('--keep', 14));
mkdirSync(dir, { recursive: true });
const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
const file = path.join(dir, `wa-db-${stamp}.sql.gz`);

const dump = spawn('docker', ['exec', 'wa-postgres', 'pg_dump', '-U', 'wa_owner', '-d', 'whatsapp_automation', '--no-owner'], { stdio: ['ignore', 'pipe', 'pipe'] });
let err = '';
dump.stderr.on('data', (d) => { err += d; });
const out = createWriteStream(file, { mode: 0o600 });
const exited = new Promise((r) => dump.on('close', r));
await pipeline(dump.stdout, createGzip({ level: 9 }), out);
const code = await exited;
if (code !== 0) { unlinkSync(file); console.error('BACKUP FAILED:', err.trim().slice(0, 300)); process.exit(1); }

// check: it unpacks and has the main tables
const text = gunzipSync(readFileSync(file)).toString('utf8');
const ok = ['wa.appointments', 'wa.patients', 'wa.whatsapp_message_logs', 'wa.patient_consents'].every((t) => text.includes(t)) && text.includes('PostgreSQL database dump complete');
if (!ok) { console.error('BACKUP LOOKS INCOMPLETE:', file); process.exit(2); }

const all = readdirSync(dir).filter((f) => /^wa-db-\d{8}-\d{4}\.sql\.gz$/.test(f)).sort();
for (const f of all.slice(0, Math.max(0, all.length - keep))) unlinkSync(path.join(dir, f));
console.log(`backup ok: ${file} (${Math.round(statSync(file).size / 1024)} KB), keeping the newest ${keep}`);
