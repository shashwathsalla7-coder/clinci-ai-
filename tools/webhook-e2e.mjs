// End-to-end webhook tests against a RUNNING local n8n with WA-01, WA-03, WA-06 and WA-30 active.
//   node tools/webhook-e2e.mjs
// Signs requests exactly like Cal.com / Meta, using the secrets in wa.app_secrets (read via docker,
// never printed). Asserts HTTP responses AND database state. Only test data is created
// (is_test appointments, fake patient numbers, an "e2e-test-clinic"); no message can reach a real
// patient: fake numbers are blocked by the TEST_API allow-list.
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook';
const sql = (q) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('SQL failed: ' + r.stderr.trim());
  return r.stdout.trim();
};
const secret = (n) => sql(`SELECT secret_value FROM wa.app_secrets WHERE secret_name='${n}'`);
const S = { calcom: secret('calcom_webhook_secret'), meta: secret('meta_app_secret'), verify: secret('meta_webhook_verify_token'), admin: secret('platform_admin_token') };
for (const [k, v] of Object.entries(S)) if (!v) { console.error('missing secret ' + k); process.exit(2); }

const results = [];
const check = (c, msg, extra) => { if (!c) throw new Error(msg + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 600) : '')); };
async function t(name, fn) { try { await fn(); results.push([true, name]); } catch (e) { results.push([false, name, e.message]); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(500); } return v; }
async function post(path, body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, text, json };
}
const hmac = (key, raw) => createHmac('sha256', key).update(raw).digest('hex');
const RUN = Date.now().toString(36);
import { dbNow, cleanupTestNoise } from './test-cleanup.mjs';
const TEST_SINCE = dbNow();
sql("UPDATE wa.clinic_config SET active = true WHERE clinic_slug IN ('e2e-test-clinic','e2e-nokey-clinic')");   // test clinics only while testing
// Audit #7 (2026-12-01): WA-06 (operator API over the internet) stays OFF on purpose; the operator uses
// tools/clinic.mjs on this computer instead. When it is off, its own tests are SKIPPED and the other tests
// call the same database function directly.
const WA06_ON = (await post('/wa/platform/clinics', {})).status !== 404;
const admin = WA06_ON ? (b) => post('/wa/platform/clinics', b, { Authorization: 'Bearer ' + S.admin })
  : async (b) => { const r = JSON.parse(sql(`SELECT wa.fn_platform_action('${JSON.stringify(b).replace(/'/g, "''")}'::jsonb)`) || '{}');
                   return { status: r.ok ? 200 : 400, json: r }; };
const skipped = [];
const t6 = (name, fn) => (WA06_ON ? t(name, fn) : (skipped.push(name), Promise.resolve()));
const PILOT_PNID = '9000000000000002', E2E_PNID = '2999000000000001', E2E_EVT = 9911001;

// ───────────────────────── WA-06 Platform Admin API
let e2eToken, pilotToken;
await t6('WA-06 rejects missing and wrong admin token (401)', async () => {
  const a = await post('/wa/platform/clinics', { action: 'get_clinic', clinic_slug: 'pilot-clinic' });
  const b = await post('/wa/platform/clinics', { action: 'get_clinic', clinic_slug: 'pilot-clinic' }, { Authorization: 'Bearer wrong-token' });
  check(a.status === 401 && b.status === 401, 'not rejected', { a: a.status, b: b.status });
});
await t6('WA-06 get_clinic returns the pilot clinic without secrets', async () => {
  const r = await admin({ action: 'get_clinic', clinic_slug: 'pilot-clinic' });
  check(r.status === 200 && r.json?.ok && r.json.doctors.length === 2 && !/secret|token_sha/i.test(JSON.stringify(r.json.clinic)), 'get_clinic', r.json);
});
await t('WA-06 onboards a clinic (staff token once); duplicate slug → 400', async () => {
  let r = await admin({ action: 'onboard_clinic', clinic_slug: 'e2e-test-clinic', clinic_name: 'E2E Test Clinic', clinic_phone_display: '+91 80 0000 0000',
    doctors: [{ doctor_key: 'e2e', display_name: 'Dr E2E', calcom_event_type_id: E2E_EVT }], calcom_api_key: 'cal_e2e_fake_key_0123456789' });
  if (r.json?.error === 'CLINIC_EXISTS') r = await admin({ action: 'rotate_staff_token', clinic_slug: 'e2e-test-clinic' });
  check(r.status === 200 && r.json?.ok && r.json.staff_api_token?.length === 64, 'onboard', r.json);
  e2eToken = r.json.staff_api_token;
  const d = await admin({ action: 'onboard_clinic', clinic_slug: 'e2e-test-clinic', clinic_name: 'Again' });
  check(d.status === 400 && d.json?.error === 'CLINIC_EXISTS', 'duplicate', d);
});
await t('WA-06 register_whatsapp copies templates; another clinic cannot take the pilot number', async () => {
  const r = await admin({ action: 'register_whatsapp', clinic_slug: 'e2e-test-clinic', environment: 'TEST_API', waba_id: '2999000000000009', phone_number_id: E2E_PNID });
  check(r.status === 200 && r.json?.ok, 'register', r.json);
  const s = await admin({ action: 'register_whatsapp', clinic_slug: 'e2e-test-clinic', environment: 'LIVE', waba_id: '1111547874812779', phone_number_id: PILOT_PNID });
  check(s.status === 400 && s.json?.error === 'PHONE_NUMBER_ALREADY_CONNECTED', 'steal', s.json);
  const u = await admin({ action: 'no_such_action', clinic_slug: 'e2e-test-clinic' });
  check(u.status === 400 && u.json?.error === 'UNKNOWN_ACTION', 'unknown action', u.json);
});

// ───────────────────────── WA-30 staff completion
await t('WA-30 rejects missing token (401)', async () => {
  const r = await post('/wa/staff/consultation-completed', { booking_uid: 'x' });
  check(r.status === 401, 'not rejected', r.status);
});
await t('WA-30: another clinic\'s staff cannot complete the pilot visit; pilot staff can (follow-up scheduled)', async () => {
  const uid = 'e2e_visit_' + RUN;
  sql(`SELECT wa.fn_apply_booking_state(jsonb_build_object('booking_uid','${uid}','event_type_id',7242057,'start',(now()+interval '10 minutes')::text,
       'end',(now()+interval '40 minutes')::text,'booking_status','accepted','attendee_name','E2E Visit','attendee_phone','+91980' || lpad((extract(epoch from now())::bigint % 10000000)::text, 7, '0'),
       'whatsapp_consent',true,'is_test',true))`);
  const cross = await post('/wa/staff/consultation-completed', { booking_uid: uid, outcome: 'completed' }, { Authorization: 'Bearer ' + e2eToken });
  check(cross.status === 400 && cross.json?.error === 'APPOINTMENT_NOT_FOUND', 'cross-clinic completion', cross.json);
  pilotToken = (await admin({ action: 'rotate_staff_token', clinic_slug: 'pilot-clinic' })).json.staff_api_token;
  const ok = await post('/wa/staff/consultation-completed', { booking_uid: uid, outcome: 'completed', completed_by: 'E2E Reception' }, { Authorization: 'Bearer ' + pilotToken });
  check(ok.status === 200 && ok.json?.ok && ok.json.changed && ok.json.followup?.scheduled === true, 'completion', ok.json);
  const again = await post('/wa/staff/consultation-completed', { booking_uid: uid }, { Authorization: 'Bearer ' + pilotToken });
  check(again.status === 200 && again.json?.reason === 'ALREADY_RECORDED', 'repeat', again.json);
});

// ───────────────────────── WA-01 Cal.com webhook
const calBody = (trigger, uid, evt, extra = {}) => JSON.stringify({ triggerEvent: trigger, createdAt: new Date().toISOString(),
  payload: { uid, eventTypeId: evt, startTime: new Date(Date.now() + 864e5).toISOString(), endTime: new Date(Date.now() + 864e5 + 18e5).toISOString(),
             status: 'ACCEPTED', responses: { attendeePhoneNumber: { value: '+919800000088' } }, ...extra } });
const cal = (raw, sig) => post('/wa/calcom', raw, sig === undefined ? {} : { 'x-cal-signature-256': sig });
await t('WA-01 rejects unsigned and wrongly signed webhooks (401)', async () => {
  const raw = calBody('BOOKING_CREATED', 'e2e_bad_' + RUN, E2E_EVT);
  const a = await cal(raw); const b = await cal(raw, hmac('wrong', raw));
  check(a.status === 401 && b.status === 401, 'not rejected', { a: a.status, b: b.status });
  const tampered = await cal(raw.replace('ACCEPTED', 'CANCELLED'), hmac(S.calcom, raw));
  check(tampered.status === 401, 'tampered body accepted', tampered.status);
});
await t('WA-01 answers a signed PING', async () => {
  const raw = JSON.stringify({ triggerEvent: 'PING', createdAt: new Date().toISOString(), payload: {} });
  const r = await cal(raw, hmac(S.calcom, raw));
  check(r.status === 200 && r.json?.ping === true, 'ping', r);
});
await t('WA-01 signed booking → 200 fast; clinic resolved; Cal.com fetch with the CLINIC key fails (fake key) → recorded as authentication error with clinic_id', async () => {
  const uid = 'e2e_bk_' + RUN; const raw = calBody('BOOKING_CREATED', uid, E2E_EVT);
  const r = await cal(raw, hmac(S.calcom, raw));
  check(r.status === 200 && r.json?.received === true && r.json.duplicate === false, 'ack', r);
  const ev = await until(() => { const s = sql(`SELECT processing_status FROM wa.webhook_events WHERE source='calcom' AND external_id='${uid}'`); return s && s !== 'processing' && s !== 'received' ? s : null; });
  check(ev === 'failed', 'event should fail at the Cal.com fetch (fake key)', ev);
  const f = sql(`SELECT f.clinic_id || '|' || f.error_class FROM wa.failed_jobs f JOIN wa.webhook_events e ON e.event_id=f.webhook_event_id WHERE e.external_id='${uid}' ORDER BY f.id DESC LIMIT 1`);
  const e2eId = sql(`SELECT clinic_id FROM wa.clinic_config WHERE clinic_slug='e2e-test-clinic'`);
  check(f === `${e2eId}|authentication`, 'bad Cal.com key must be a non-retryable authentication failure for this clinic', f);
  const dup = await cal(raw, hmac(S.calcom, raw));
  check(dup.status === 200 && dup.json?.duplicate === true, 'duplicate delivery not detected', dup.json);
});
await t('WA-01 unknown event type and clinic without Cal.com key → ignored + platform alert', async () => {
  // A dedicated key-less test clinic (the pilot now has a real Cal.com key, so it can't be used for this).
  const NOKEY_EVT = 9911002;
  const ob = await admin({ action: 'onboard_clinic', clinic_slug: 'e2e-nokey-clinic', clinic_name: 'E2E No-Key Clinic', clinic_phone_display: '+91 80 0000 0001',
    doctors: [{ doctor_key: 'e2enokey', display_name: 'Dr NoKey', calcom_event_type_id: NOKEY_EVT }] });
  check(ob.json?.ok || ob.json?.error === 'CLINIC_EXISTS', 'onboard key-less clinic', ob.json);
  check(sql(`SELECT count(*) FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='e2e-nokey-clinic' AND s.secret_name='calcom_api_key'`) === '0', 'key-less clinic has a key');
  for (const [uid, evt, why] of [['e2e_unk_' + RUN, 1234567, 'UNKNOWN_EVENT_TYPE'], ['e2e_nokey_' + RUN, NOKEY_EVT, 'CALCOM_KEY_NOT_CONFIGURED']]) {
    const raw = calBody('BOOKING_CREATED', uid, evt);
    const r = await cal(raw, hmac(S.calcom, raw));
    check(r.status === 200, 'ack ' + why, r.status);
    const ev = await until(() => { const s = sql(`SELECT processing_status FROM wa.webhook_events WHERE source='calcom' AND external_id='${uid}'`); return s === 'ignored' ? s : null; });
    check(ev === 'ignored', why + ' not ignored', ev);
    const a = sql(`SELECT count(*) FROM wa.admin_alerts WHERE alert_type='calcom_event_not_routable' AND message LIKE '%${why}%'`);
    check(Number(a) >= 1, why + ' alert missing', a);
  }
});

// ───────────────────────── WA-03 Meta webhook
const metaPost = (body, sign = true) => { const raw = JSON.stringify(body); return post('/wa/meta', raw, sign ? { 'x-hub-signature-256': 'sha256=' + hmac(S.meta, raw) } : {}); };
const change = (pnid, value) => ({ object: 'whatsapp_business_account', entry: [{ id: '1111547874812779', changes: [{ field: 'messages',
  value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15551430576', phone_number_id: pnid }, ...value } }] }] });
await t('WA-03 verify challenge: right token echoes challenge, wrong token 403', async () => {
  const ok = await fetch(`${BASE}/wa/meta?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(S.verify)}&hub.challenge=e2e123`);
  const bad = await fetch(`${BASE}/wa/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=e2e123`);
  check(ok.status === 200 && (await ok.text()) === 'e2e123' && bad.status === 403, 'challenge', { ok: ok.status, bad: bad.status });
});
await t('WA-03 rejects unsigned POST (401)', async () => {
  const r = await metaPost(change(PILOT_PNID, { statuses: [] }), false);
  check(r.status === 401, 'not rejected', r.status);
});
await t('WA-03 delivery status for the real hello_world message → delivered, then read (monotonic, duplicate-safe)', async () => {
  const wamid = sql(`SELECT whatsapp_message_id FROM wa.whatsapp_message_logs WHERE template_name='hello_world' AND environment='TEST_API' ORDER BY id LIMIT 1`);
  check(wamid, 'no hello_world log');
  const ts = Math.floor(Date.now() / 1000);
  const st = (s, o) => change(PILOT_PNID, { statuses: [{ id: wamid, status: s, timestamp: String(ts + o), recipient_id: '919866174441' }] });
  const before = sql(`SELECT message_status FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='${wamid}'`);
  check((await metaPost(st('delivered', 2))).status === 200, 'ack');
  // first run: accepted -> delivered. Re-runs: already 'read' must NOT go back to 'delivered'.
  const want = before === 'read' ? 'read' : 'delivered';
  await sleep(3000);
  const d = await until(() => sql(`SELECT message_status FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='${wamid}'`) === want);
  check(d, 'expected ' + want, sql(`SELECT message_status FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='${wamid}'`));
  await metaPost(st('read', 5)); await metaPost(st('read', 5)); await metaPost(st('sent', 1));
  const r = await until(() => sql(`SELECT message_status FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='${wamid}'`) === 'read');
  await sleep(2000);
  const row = sql(`SELECT message_status || '|' || (sent_at IS NOT NULL) || '|' || (delivered_at IS NOT NULL) || '|' || (read_at IS NOT NULL) FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='${wamid}'`);
  check(r && row === 'read|true|true|true', 'status not monotonic', row);
});
await t('WA-03 → WA-05 inbound question from a non-allow-listed number: stored for the right clinic, staff escalation, reply blocked by allow-list', async () => {
  const from = '9198000' + String(Date.now()).slice(-5); const id = 'wamid.E2E_Q_' + RUN;
  const r = await metaPost(change(PILOT_PNID, { contacts: [{ wa_id: from, profile: { name: 'E2E' } }],
    messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Can I come 10 minutes early?' } }] }));
  check(r.status === 200, 'ack', r.status);
  const row = await until(() => sql(`SELECT clinic_id || '|' || classification || '|' || COALESCE(reply_key,'') || '|' || (escalation_id IS NOT NULL) FROM wa.inbound_messages WHERE whatsapp_message_id='${id}'`));
  // 2026-12-01: with the WhatsApp AI switched on for the pilot, a normal question goes to the AI (not straight to staff)
  if (sql("SELECT COALESCE(wa.ai_config(1)->>'enabled','false')") === 'true') {
    check(row === '1|unknown||false', 'inbound row (AI on)', row);
    const turn = await until(() => sql(`SELECT count(*) FROM wa.ai_turns t JOIN wa.inbound_messages i ON i.id = ANY (t.inbound_ids) WHERE i.whatsapp_message_id='${id}'`) !== '0' ? 'yes' : null);
    check(turn === 'yes', 'the question did not reach the WhatsApp AI');
    return;
  }
  check(row === '1|unknown|handoff_ack|true', 'inbound row', row);
  const reply = await until(() => sql(`SELECT message_status || '|' || COALESCE(failure_reason,'') FROM wa.whatsapp_message_logs WHERE idempotency_key='reply:${id}'`));
  check(reply === 'blocked|NOT_IN_TEST_ALLOWLIST', 'reply should be blocked (not allow-listed)', reply);
});
await t('WA-03 → WA-05 EMERGENCY words: 108 reply, emergency escalation, critical alert, staff alert started at once', async () => {
  const from = '9198002' + String(Date.now()).slice(-5); const id = 'wamid.E2E_EM_' + RUN;
  const r = await metaPost(change(PILOT_PNID, { contacts: [{ wa_id: from, profile: { name: 'E2E' } }],
    messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'naanna ki gunde noppi, emi cheyali' } }] }));
  check(r.status === 200, 'ack', r.status);
  const row = await until(() => sql(`SELECT i.classification || '|' || COALESCE(i.reply_key,'') || '|' || COALESCE(e.reason,'') FROM wa.inbound_messages i LEFT JOIN wa.staff_escalations e ON e.id = i.escalation_id WHERE i.whatsapp_message_id='${id}'`));
  check(row === 'emergency|emergency_ack|emergency', 'inbound row', row);
  const reply = await until(() => sql(`SELECT message_status || '|' || COALESCE(failure_reason,'') FROM wa.whatsapp_message_logs WHERE idempotency_key='reply:${id}'`));
  check(reply === 'blocked|NOT_IN_TEST_ALLOWLIST', 'reply should be blocked (not allow-listed)', reply);
  check(sql(`SELECT count(*) FROM wa.admin_alerts a JOIN wa.inbound_messages i ON (a.context->>'escalation_id')::bigint = i.escalation_id WHERE a.alert_type='patient_emergency' AND a.severity='critical' AND i.whatsapp_message_id='${id}'`) === '1', 'critical alert');
});
await t('WA-03 → WA-05 STOP opts the patient out of THIS clinic only; unknown number id ignored', async () => {
  const from = '9198001' + String(Date.now()).slice(-5); const id = 'wamid.E2E_STOP_' + RUN;
  await metaPost(change(E2E_PNID, { messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'STOP' } }] }));
  const row = await until(() => sql(`SELECT c.clinic_slug || '|' || p.whatsapp_opted_out FROM wa.patients p JOIN wa.clinic_config c USING (clinic_id) WHERE p.phone_e164='${from}'`));
  check(row === 'e2e-test-clinic|true', 'opt-out row', row);
  const uid = 'wamid.E2E_UNK_' + RUN;
  await metaPost(change('999999999999', { messages: [{ from, id: uid, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hi' } }] }));
  await sleep(4000);
  check(sql(`SELECT count(*) FROM wa.inbound_messages WHERE whatsapp_message_id='${uid}'`) === '0', 'message for unknown number stored');
  check(Number(sql(`SELECT count(*) FROM wa.admin_alerts WHERE alert_type='unknown_phone_number_id'`)) >= 1, 'no alert for unknown number');
  // An inbound message that needs no reply must still finish: no Meta event may stay 'processing'.
  const stuck = await until(() => { const n = sql(`SELECT count(*) FROM wa.webhook_events WHERE source='meta' AND processing_status='processing' AND received_at > now() - interval '5 minutes'`); return n === '0' ? 'none' : null; }, 12000);
  check(stuck === 'none', 'Meta event left in processing (WA-03 did not reach Mark Processed)');
});

// ───────────────────────── summary
const pass = results.filter((r) => r[0]).length;
for (const r of results) console.log(`${r[0] ? 'PASS' : 'FAIL'}  ${r[1]}${r[0] ? '' : '\n      -> ' + r[2]}`);
if (skipped.length) console.log(`SKIP  ${skipped.length} WA-06 web-API test(s): WA-06 is off on purpose (operator uses tools/clinic.mjs)`);
console.log(`\n${pass}/${results.length} passed`);
// audit #2: close this test's fake alerts / failures / escalations, and pause the test clinics again
try { console.log(cleanupTestNoise({ since: TEST_SINCE, phonePrefixes: ['91900', '91980'], bookingPrefix: 'e2e_', testClinics: ['e2e-test-clinic', 'e2e-nokey-clinic'] })); } catch (e) { console.log('clean-up failed: ' + e.message); }
sql("UPDATE wa.clinic_config SET active = false WHERE clinic_slug IN ('e2e-test-clinic','e2e-nokey-clinic')");
process.exit(pass === results.length ? 0 : 1);
