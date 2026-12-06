// Nightly job (2026-11-28), run by Windows Task Scheduler ("Clinic nightly backup", 11:30 PM).
//  1. the clinic database (patients, appointments, messages) via backup-db.mjs  -> wa-db-YYYYMMDD-HHMM.sql.gz.enc
//  2. the automation workflows + their saved logins (n8n)                         -> n8n-YYYYMMDD-HHMM.sqlite.enc
//     Both are LOCKED (AES-256-GCM, key in %USERPROFILE%\clinic-backup-key\backup.key, see backup-crypto.mjs).
//     Each locked file is opened again and compared before the unlocked copy is removed.
//  3. privacy clean-up (wa.fn_cleanup): empties old patient message text, WhatsApp AI chats, call transcripts.
// Keeps the newest 14 database and 7 n8n backups (~65 MB each). One line per step in nightly.log.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, unlinkSync, existsSync, statSync, readFileSync } from 'node:fs';
import { DatabaseSync, backup } from 'node:sqlite';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadKey, encryptFile, decryptBuffer } from './backup-crypto.mjs';

const dir = path.join(homedir(), 'clinic-backups');
const log = (m) => appendFileSync(path.join(dir, 'nightly.log'), `${new Date().toISOString()} ${m}\n`);
const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
let failed = false;
log('started');   // audit #1: a run that gets killed half-way is now visible in the log
// tell the clinic system how the backup went (health check alarms when the last good backup is > 30 h old)
const dbSql = (q) => spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8', timeout: 60e3 });
const report = (ok, why) => {
  const r = ok
    ? dbSql(`INSERT INTO wa.platform_settings(setting_key, setting_value, description) VALUES ('last_backup_ok', to_jsonb(now()), 'Last good nightly backup (written automatically)') ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now()`)
    : dbSql(`SELECT wa.raise_alert(NULL, 'critical', 'backup_failed', 'The nightly backup FAILED: ${String(why).replace(/'/g, '').slice(0, 150)}. Check that Docker is running, then run the backup again.', '{}'::jsonb, 'backup_failed:' || to_char(now(), 'YYYYMMDD'))`);
  if (r.status !== 0) log('could not report to the database: ' + (r.stderr || '').trim().slice(0, 150));
};

let key;
try { key = loadKey({ create: true, backupsDir: dir }); } catch (e) { failed = true; log('LOCK KEY PROBLEM: ' + e.message + ' (backups left unlocked)'); }

// lock one file, prove it opens again, then remove the unlocked copy
function lock(file) {
  if (!key) return file;
  const enc = file + '.enc';
  encryptFile(file, enc, key);
  if (!decryptBuffer(readFileSync(enc), key).equals(readFileSync(file))) throw new Error('locked copy did not match');
  unlinkSync(file);
  return enc;
}
function keepNewest(re, n) {
  const all = readdirSync(dir).filter((f) => re.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - n))) unlinkSync(path.join(dir, f));
}

// 1. database
const db = spawnSync(process.execPath, [path.join(dir, 'tools', 'backup-db.mjs'), '--dir', dir, '--keep', '14'], { encoding: 'utf8', timeout: 10 * 60e3 });
if (db.status === 0) {
  const m = db.stdout.match(/backup ok: (.+?\.sql\.gz)/);
  try { const out = m ? lock(m[1].trim()) : null; log('db ok: ' + (out || db.stdout.trim()) + (out ? ` (${Math.round(statSync(out).size / 1024)} KB)` : '')); }
  catch (e) { failed = true; log('db lock FAILED ' + e.message); }
  keepNewest(/^wa-db-\d{8}-\d{4}\.sql\.gz\.enc$/, 14);
} else { failed = true; log('db FAILED (is Docker running?) ' + (db.stderr || db.stdout || '').trim().slice(0, 300)); }

// 2. n8n workflows
const src = path.join(homedir(), '.n8n', 'database.sqlite');
if (existsSync(src)) {
  const out = path.join(dir, `n8n-${stamp}.sqlite`);
  try {
    const s = new DatabaseSync(src, { readOnly: true });
    await backup(s, out);
    s.close();
    const enc = lock(out);
    log(`n8n ok: ${enc} (${Math.round(statSync(enc).size / 1024)} KB)`);
    keepNewest(/^n8n-\d{8}-\d{4}\.sqlite(\.enc)?$/, 7);
  } catch (e) { failed = true; log('n8n FAILED ' + String(e.message).slice(0, 300)); }
} else log('n8n skipped: no database file');

// 3. privacy clean-up (after the backup, so tonight's backup is complete)
const cl = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', "SELECT wa.fn_cleanup('{}'::jsonb)"], { encoding: 'utf8', timeout: 5 * 60e3 });
if (cl.status === 0) log('privacy clean-up ok: ' + cl.stdout.trim());
else { failed = true; log('privacy clean-up FAILED ' + (cl.stderr || '').trim().slice(0, 300)); }

report(!failed, failed ? 'see clinic-backups\\nightly.log' : '');
process.exit(failed ? 1 : 0);
