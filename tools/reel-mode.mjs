// REEL MODE (2026-12-01): film the WhatsApp messages arriving seconds apart instead of hours apart.
//
//   node tools/reel-mode.mjs film            (default gaps: 10 s, then 15 s)
//   node tools/reel-mode.mjs film --gap 20   (every message 20 s after the one before; 5..60)
//   node tools/reel-mode.mjs off             (only if a run was killed: puts everything back to normal)
//
// What it does while running:
//   1. The reminder sender (WA-21) checks every 5 seconds instead of every 5 minutes.
//   2. It waits for a NEW booking whose phone number is on the clinic's TEST allow-list (your own numbers).
//      Real patients are never touched.
//   3. After the booking confirmation, it moves that booking's reminders to now + gap, + gap, ...
//      Also the post-visit message, if you tap "Visit done" on the dashboard while filming.
//   4. When you press Ctrl+C (or after 20 minutes) WA-21 goes back to every 5 minutes.
// The booking itself is real (it is in the calendar): cancel it afterwards.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WA21 = '3dfeBEYfQOGkiA8m';
const N8N = path.join(process.env.LOCALAPPDATA || '', 'npm-cache/_npx/5a772f630656e2ea/node_modules/n8n/bin/n8n');
const BACKUP = path.join(ROOT, 'backups', 'reel-mode', 'WA-21-normal.json');
const TMP = path.join(os.tmpdir(), 'clinic-reel-mode');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const cmd = process.argv[2] || 'film';
const gap = Math.min(60, Math.max(5, Number(arg('--gap', 0)) || 0));
const gaps = gap ? null : [10, 15, 15];          // default: 10 s, then 15 s between messages
const gapAt = (i) => (gaps ? gaps[Math.min(i, gaps.length - 1)] : gap);

const sql = (q) => {
  const r = spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr.trim().slice(0, 300));
  return r.stdout.trim();
};
const n8n = (...a) => {
  const r = spawnSync(process.execPath, [N8N, ...a], { encoding: 'utf8', env: { ...process.env, N8N_RUNNERS_BROKER_PORT: '5699' } });
  if (r.status) throw new Error('n8n ' + a[0] + ' failed: ' + (r.stderr || r.stdout).trim().slice(-300));
  return r.stdout;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toLocaleTimeString('en-IN', { hour12: false });

function setInterval5s(on) {
  mkdirSync(TMP, { recursive: true }); mkdirSync(path.dirname(BACKUP), { recursive: true });
  const out = path.join(TMP, 'wa21-export.json');
  n8n('export:workflow', '--id=' + WA21, '--output=' + out);
  let w = JSON.parse(readFileSync(out, 'utf8')); w = Array.isArray(w) ? w[0] : w;
  const trig = w.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
  if (!trig) throw new Error('WA-21 has no schedule trigger');
  if (on) {
    if (!existsSync(BACKUP) || JSON.stringify(trig.parameters.rule).includes('"minutes"')) writeFileSync(BACKUP, JSON.stringify(w, null, 2));
    trig.parameters.rule = { interval: [{ field: 'seconds', secondsInterval: 5 }] };
  } else {
    trig.parameters.rule = { interval: [{ field: 'minutes', minutesInterval: 5 }] };
  }
  const dir = path.join(TMP, 'import'); mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'WA-21.json'), JSON.stringify(w, null, 2));
  n8n('import:workflow', '--separate', '--input=' + dir);
  n8n('publish:workflow', '--id=' + WA21);
}

async function film() {
  const up = await fetch('http://localhost:5678/healthz').then((r) => r.ok).catch(() => false);
  if (!up) { console.log('n8n is not running. Start it first, then run this again.'); process.exit(1); }
  const allow = sql(`SELECT count(*) FROM jsonb_array_elements_text(COALESCE(wa.setting('test_recipient_allowlist', 1), '[]'::jsonb))`);
  if (allow === '0') { console.log('The test allow-list is empty: add your own number first.'); process.exit(1); }
  const since = sql('SELECT now()');
  console.log(`[${now()}] Reel mode ON: the reminder sender now checks every 5 seconds.`);
  setInterval5s(true);
  let stopping = false;
  const stop = () => {
    if (stopping) return; stopping = true;
    console.log(`\n[${now()}] Putting the reminder sender back to every 5 minutes...`);
    try { setInterval5s(false); console.log('Normal mode again. Remember to cancel the test booking.'); }
    catch (e) { console.log('COULD NOT switch back: ' + e.message + '\nRun: node tools/reel-mode.mjs off'); }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  console.log(`[${now()}] Waiting for a new booking from a TEST number (book now on WhatsApp or by phone)...`);
  console.log('           Press Ctrl+C when you are done filming.');

  const sped = new Set(); const seenLogs = new Set(); let order = 0; let lastAt = Date.now();
  const deadline = Date.now() + 20 * 60e3;
  while (Date.now() < deadline) {
    // pending jobs of NEW bookings from allow-listed (test) numbers only
    const rows = sql(`SELECT j.id || '|' || j.reminder_type || '|' || right(p.phone_e164, 4)
        FROM wa.reminder_jobs j JOIN wa.appointments a USING (appointment_id) JOIN wa.patients p ON p.patient_id = a.patient_id
       WHERE a.created_at > '${since}'::timestamptz AND j.status = 'pending'
         AND COALESCE(wa.setting('test_recipient_allowlist', a.clinic_id), '[]'::jsonb) ? p.phone_e164
       ORDER BY CASE j.reminder_type WHEN 'reminder_24h' THEN 1 WHEN 'reminder_2h' THEN 2 ELSE 3 END, j.id`).split('\n').filter(Boolean);
    for (const r of rows) {
      const [id, type, last4] = r.split('|');
      if (sped.has(id)) continue;
      // first message waits gapAt(0) after the confirmation; each next one gapAt(i) after the previous
      const base = Math.max(Date.now(), lastAt);
      const at = new Date(base + gapAt(order) * 1000);
      sql(`UPDATE wa.reminder_jobs SET scheduled_at = '${at.toISOString()}', next_attempt_at = '${at.toISOString()}' WHERE id = ${Number(id)} AND status = 'pending'`);
      console.log(`[${now()}] ${type} for the number ending ${last4} will send at ${at.toLocaleTimeString('en-IN', { hour12: false })} (about ${gapAt(order)} s apart)`);
      sped.add(id); lastAt = at.getTime(); order++;
    }
    // report what went out
    const sent = sql(`SELECT l.id || '|' || l.message_type || '|' || l.message_status || '|' || COALESCE(l.failure_reason, '')
        FROM wa.whatsapp_message_logs l JOIN wa.appointments a USING (appointment_id)
       WHERE a.created_at > '${since}'::timestamptz AND l.message_status <> 'sending' ORDER BY l.id`).split('\n').filter(Boolean);
    for (const s of sent) {
      const [lid, t, st, why] = s.split('|'); if (seenLogs.has(lid)) continue; seenLogs.add(lid);
      console.log(`[${now()}]   -> WhatsApp ${t}: ${st}${why ? ' (' + why + ')' : ''}`);
    }
    await sleep(2500);
  }
  console.log('20 minutes passed.'); stop();
}

if (cmd === 'off') { setInterval5s(false); console.log('Normal mode: the reminder sender checks every 5 minutes again.'); }
else if (cmd === 'film') await film();
else console.log('Use: node tools/reel-mode.mjs film [--gap 15]   or   node tools/reel-mode.mjs off');
