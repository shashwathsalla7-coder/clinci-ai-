// Does what the front desk does on the dashboard reach the AI receptionists? (2026-11-25)
//   node tools/doctor-news-check.mjs [--late ravi]
// 1. (optional) presses "Running late" for a doctor through the real dashboard (temporary owner login, removed after).
//    Only patients still booked TODAY get a WhatsApp; run it when none are left, or accept that they are told.
// 2. Asks Priya's calendar tool (through the tunnel) for each doctor today and tomorrow: the answer must start with
//    the doctor news when there is any.
// 3. Checks the WhatsApp AI's instructions contain the same news.
import { voiceSecretHeader } from './voice-secret.mjs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { loadUsers, saveUsers, setPassword } from '../dashboard/auth.mjs';

const TUNNEL = process.env.N8N_BASE_URL || 'http://localhost:5678';
const DASH = 'http://127.0.0.1:4300';
const sql = (q) => spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' }).stdout.trim();
const lateIdx = process.argv.indexOf('--late'), lateDoc = lateIdx > 0 ? process.argv[lateIdx + 1] : null;
const ist = (d) => new Date(Date.now() + 5.5 * 3600e3 + d * 864e5).toISOString().slice(0, 10);

if (lateDoc) {
  const pw = randomBytes(12).toString('base64url'); let u = loadUsers(); setPassword(u, 'zz-news-check', pw, 'owner'); saveUsers(u);
  try {
    const H = { 'Content-Type': 'application/json', Origin: DASH };
    const l = await fetch(DASH + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'zz-news-check', password: pw }) });
    const sid = (l.headers.get('set-cookie') || '').split(';')[0];
    const p = await fetch(DASH + '/api/doctor-late', { method: 'POST', headers: { ...H, Cookie: sid }, body: JSON.stringify({ doctor_key: lateDoc, minutes: '15', mode: 'preview' }) }).then((r) => r.json());
    console.log('Running late, check first:', p.message, '| patients who would be told:', p.count);
    const a = await fetch(DASH + '/api/doctor-late', { method: 'POST', headers: { ...H, Cookie: sid }, body: JSON.stringify({ doctor_key: lateDoc, minutes: '15', mode: 'apply' }) }).then((r) => r.json());
    console.log('Running late, pressed:', a.ok !== false ? 'saved' : 'FAILED ' + (a.error || a.message), '\n');
  } finally { const u2 = loadUsers(); delete u2['zz-news-check']; saveUsers(u2); }
}

let ok = 0, n = 0;
for (const doc of ['ram', 'ravi']) for (const day of [ist(0), ist(1)]) {
  const expect = JSON.parse(sql(`SELECT wa.fn_voice_doctor_status('{"doctor_id":"${doc}","start":"${day}T09:00:00+05:30"}')`) || '{}').text || null;
  const r = await fetch(TUNNEL + '/webhook/multi-doctor-calendar', { method: 'POST', headers: { 'Content-Type': 'application/json', ...voiceSecretHeader() },
    body: JSON.stringify({ action: 'check_availability', doctor_id: doc, start: day + 'T00:00:00+05:30', end: day + 'T23:59:00+05:30', from_number: '+919000000001' }) });
  let j = await r.json().catch(() => ({})); if (Array.isArray(j)) j = j[0];
  const good = expect ? String(j.message || '').startsWith('Doctor news') && j.doctor_news === expect : !j.doctor_news;
  n++; if (good) ok++;
  console.log(`${good ? 'PASS' : 'FAIL'}  Priya asks for Dr ${doc} on ${day}: ${expect ? 'news told -> ' + String(j.message).slice(0, 150) : 'no news, normal answer'}`);
}
const prompt = sql('SELECT wa.ai_system_prompt(1)'), news = sql('SELECT wa.fn_clinic_doctor_news(1)');
const pgood = news ? prompt.includes(news.split('\n')[0]) : !prompt.includes('Doctor news'); n++; if (pgood) ok++;
console.log(`${pgood ? 'PASS' : 'FAIL'}  WhatsApp AI instructions carry the same news${news ? ':\n' + news : ' (none today)'}`);
console.log(`\n${ok}/${n} passed`);
