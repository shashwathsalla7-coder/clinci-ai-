// Live check: does an emergency WhatsApp really get flagged? (2026-11-25)
//   node tools/emergency-check.mjs
// Sends signed WhatsApp webhooks to the RUNNING n8n from FAKE numbers (blocked by the test allow-list,
// so nothing reaches a real person) and reads back what the system did with each message.
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { dbNow, cleanupTestNoise } from './test-cleanup.mjs';
const TEST_SINCE = dbNow();   // audit #2: everything this test creates is closed again at the end

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook';
const sql = (q) => { const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
const META = sql(`SELECT secret_value FROM wa.app_secrets WHERE secret_name='meta_app_secret'`);
const PNID = '9000000000000002';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CASES = [
  // [text, should be emergency?]
  ['My father has chest pain, what to do', true],
  ['naanna ki gunde noppi, emi cheyali', true],
  ['అమ్మకి గుండె నొప్పి వస్తోంది', true],
  ['మా అబ్బాయికి ఊపిరి ఆడట్లేదు', true],
  ['papa ko saans nahi aa rahi', true],
  ['मेरी माँ बेहोश हो गई', true],
  ['he fainted in the bathroom', true],
  ['my son is having fits', true],
  ['she drank poison', true],
  ['there is heavy bleeding after the fall', true],
  ['I want to die', true],
  ['Please send an ambulance', true],
  ['my wife cant breathe', true],
  ['accident lo head ki debba tagilindi, blood vastundi', true],
  ['very high fever and not waking up', true],
  ['పిల్లవాడు లేవట్లేదు, పలకట్లేదు', true],
  ['hand kaalipoyindi with hot oil', true],
  ['pamu kaatu, field lo', true],
  ['papa ko chot lagi hai, khoon nikal raha hai', true],
  ['I got no response to my last message', false],
  ['Is Dr Ram available on Saturday?', false],
  ['నాకు రేపు appointment కావాలి', false],
  ['Can I come 10 minutes early?', false],
  ['What time does the clinic open?', false],
  ['I had chest x-ray last week, can I bring the report', false],
];

const run = Date.now().toString(36);
const sent = [];
for (const [i, [text, want]] of CASES.entries()) {
  const from = '9198009' + String(Date.now() + i).slice(-5), id = `wamid.EMCHK_${run}_${i}`;
  const body = { object: 'whatsapp_business_account', entry: [{ id: '1111547874812779', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15551430576', phone_number_id: PNID }, contacts: [{ wa_id: from, profile: { name: 'Emergency check' } }],
    messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] };
  const raw = JSON.stringify(body);
  const r = await fetch(BASE + '/wa/meta', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', META).update(raw).digest('hex') }, body: raw });
  sent.push({ id, text, want, http: r.status });
  await sleep(400);
}
await sleep(9000);
let ok = 0, missed = [], wrong = [];
for (const s of sent) {
  const row = sql(`SELECT i.classification || '|' || COALESCE(i.reply_key,'') || '|' || COALESCE(e.reason,'') || '|' ||
      (SELECT count(*) FROM wa.admin_alerts a WHERE a.alert_type='patient_emergency' AND a.severity='critical' AND (a.context->>'escalation_id')::bigint = i.escalation_id)
    FROM wa.inbound_messages i LEFT JOIN wa.staff_escalations e ON e.id = i.escalation_id WHERE i.whatsapp_message_id='${s.id}'`);
  const [cls, reply, reason, alerts] = row.split('|');
  const flagged = cls === 'emergency' && reply === 'emergency_ack' && reason === 'emergency' && alerts === '1';
  const good = flagged === s.want;
  if (good) ok++; else (s.want ? missed : wrong).push(s.text);
  console.log(`${good ? 'OK  ' : 'FAIL'} ${s.want ? 'emergency    ' : 'not emergency'} -> ${flagged ? 'FLAGGED (108 reply + staff alert)' : 'normal (' + (cls || 'not stored') + ')'}  "${s.text}"`);
}
console.log(`\n${ok}/${sent.length} correct`);
console.log(cleanupTestNoise({ since: TEST_SINCE, phonePrefixes: ['9198009'] }));   // audit #2
if (missed.length) console.log('MISSED emergencies:', missed);
if (wrong.length) console.log('False alarms:', wrong);
// tidy: close the test escalations so they do not sit on the dashboard
sql(`UPDATE wa.staff_escalations SET status='resolved' WHERE id IN (SELECT escalation_id FROM wa.inbound_messages WHERE whatsapp_message_id LIKE 'wamid.EMCHK_${run}_%' AND escalation_id IS NOT NULL)`);
