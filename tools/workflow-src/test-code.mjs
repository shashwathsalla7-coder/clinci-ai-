// Code for the WA-9x test-generator workflows. All tests are DRY_RUN only.
export const TEST_CODE = {

testGuard: { mode: 'runOnceForAllItems', js: String.raw`
const s = $input.first().json.result || {};
if (s.environment !== 'DRY_RUN') {
  throw new Error('Test generators only run when wa.automation_settings.messaging_environment = DRY_RUN (current: ' + s.environment + ').');
}
// Test generators run against the PILOT clinic (slug pilot-clinic) and its TEST_API number.
const pilot = (s.clinics || []).find((c) => c.slug === 'pilot-clinic');
if (!pilot) throw new Error('Pilot clinic (slug pilot-clinic) not found. Run db/003_seed.sql.');
const acc = (s.accounts || []).find((a) => a.clinic_id === pilot.clinic_id && a.environment === 'TEST_API');
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
return [{ json: { run_id: 'run_' + stamp + '_' + $execution.id, environment: s.environment,
                  clinic_id: pilot.clinic_id, phone_number_id: acc ? acc.phone_number_id : null } }];
` },

testData: { mode: 'runOnceForAllItems', js: String.raw`
// Synthetic canonical bookings. is_test=true rows are the only rows test helpers may modify or purge.
const guard = $('Test Guard').first().json;
const run = guard.run_id;
const t0 = Date.now();
const iso = (ms) => new Date(Math.floor(ms / 60000) * 60000).toISOString();
const later = (min) => new Date(t0 + min * 60000).toISOString();
const start = t0 + 26 * 3600e3;
const base = {
  trigger_event: 'BOOKING_CREATED', booking_uid: 'test_' + run, event_type_id: 7242057,
  start: iso(start), end: iso(start + 30 * 60000), timezone: 'Asia/Kolkata', booking_status: 'accepted',
  attendee_name: 'Test Patient', attendee_email: 'test.patient@example.com', attendee_phone: '+919876543210',
  whatsapp_consent: true, source_updated_at: new Date(t0).toISOString(), is_test: true,
};
const newStart = start + 48 * 3600e3;
return [{ json: {
  run_id: run, now_unix: String(Math.floor(t0 / 1000)), base,
  clinic_id: guard.clinic_id ?? null, phone_number_id: guard.phone_number_id ?? null,
  cancel:          { ...base, trigger_event: 'BOOKING_CANCELLED', booking_status: 'cancelled', source_updated_at: later(1) },
  cancel_again:    { ...base, trigger_event: 'BOOKING_CANCELLED', booking_status: 'cancelled', source_updated_at: later(2) },
  resched_new:     { ...base, trigger_event: 'BOOKING_RESCHEDULED', booking_uid: base.booking_uid + '_r', rescheduled_from_uid: base.booking_uid,
                     start: iso(newStart), end: iso(newStart + 30 * 60000), source_updated_at: later(1) },
  resched_old_evt: { ...base, trigger_event: 'BOOKING_CANCELLED', booking_status: 'cancelled', rescheduled_to_uid: base.booking_uid + '_r', source_updated_at: later(2) },
  stale:           { ...base, trigger_event: 'BOOKING_CANCELLED', booking_status: 'cancelled', source_updated_at: new Date(t0 - 3600e3).toISOString() },
  bad_phone:       { ...base, booking_uid: base.booking_uid + '_badphone', attendee_phone: '12345', attendee_email: 'bad.phone@example.com', attendee_name: 'Bad Phone Test' },
  no_consent:      { ...base, booking_uid: base.booking_uid + '_noconsent', attendee_phone: '+919800000001', attendee_email: 'no.consent@example.com',
                     attendee_name: 'No Consent Test', whatsapp_consent: null },
  optout_booking:  { ...base, booking_uid: base.booking_uid + '_optout' },
} }];
` },

toPatientFlow: { mode: 'runOnceForAllItems', js: String.raw`
// Same input shape WA-01 gives WA-10/11/12, but forced to DRY_RUN.
return [{ json: { state: $input.first().json.result, event_id: null, force_environment: 'DRY_RUN' } }];
` },

assertBooking: { mode: 'runOnceForAllItems', js: String.raw`
const run = $('Test Data').first().json.run_id; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'DRY_RUN', result: pass ? 'PASS' : 'FAIL', details } });
const first = $('Apply State (new booking)').first().json.result;
const dup = $('Apply State (duplicate event)').first().json.result;
const snap = $('Snapshot').first().json.result;
const conf = (snap.messages || []).filter((m) => m.type === 'appointment_confirmation');
const jobs = snap.jobs || [];
t('01 Appointment booked', snap.appointment?.status === 'confirmed' && first.action === 'send_confirmation', { status: snap.appointment?.status, action: first.action });
t('02 Confirmation sent once (DRY_RUN)', conf.length === 1 && conf[0].status === 'dry_run', conf);
t('02b 24h + 2h reminder jobs created', jobs.filter((j) => j.status === 'pending').length === 2, jobs);
t('11 Duplicate booking webhook ignored', dup.action === 'none' && dup.reason === 'NO_CHANGE' && jobs.length === 2, { action: dup.action, reason: dup.reason });
return out;
` },

assertCancel: { mode: 'runOnceForAllItems', js: String.raw`
const run = $('Test Data').first().json.run_id; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'DRY_RUN', result: pass ? 'PASS' : 'FAIL', details } });
const c = $('Apply State (cancel)').first().json.result;
const c2 = $('Apply State (cancel again)').first().json.result;
const snap = $('Snapshot').first().json.result;
const cm = (snap.messages || []).filter((m) => m.type === 'appointment_cancelled');
t('05 Appointment cancelled', snap.appointment?.status === 'cancelled' && c.action === 'send_cancellation', { status: snap.appointment?.status, action: c.action });
t('05b Cancellation message once (DRY_RUN)', cm.length === 1 && cm[0].status === 'dry_run', cm);
t('06 Old reminder jobs stopped', (snap.jobs || []).length === 2 && snap.jobs.every((j) => j.status === 'cancelled'), snap.jobs);
t('05c Repeated cancellation not re-notified', c2.action === 'none', { action: c2.action, reason: c2.reason });
return out;
` },

assertReschedule: { mode: 'runOnceForAllItems', js: String.raw`
const run = $('Test Data').first().json.run_id; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'DRY_RUN', result: pass ? 'PASS' : 'FAIL', details } });
const r = $('Apply State (rescheduled booking)').first().json.result;
const oe = $('Apply State (old booking event)').first().json.result;
const so = $('Snapshot (old)').first().json.result;
const sn = $('Snapshot (new)').first().json.result;
const rm = (sn.messages || []).filter((m) => m.type === 'appointment_rescheduled');
t('07 Appointment rescheduled', r.action === 'send_reschedule' && so.appointment?.status === 'rescheduled' && sn.appointment?.status === 'confirmed',
  { action: r.action, old: so.appointment?.status, new: sn.appointment?.status });
t('07b Reschedule message once (DRY_RUN)', rm.length === 1 && rm[0].status === 'dry_run', rm);
t('08 Old jobs cancelled, new jobs created', (so.jobs || []).every((j) => j.status === 'cancelled') && (sn.jobs || []).filter((j) => j.status === 'pending').length === 2,
  { old: so.jobs, new: sn.jobs });
t('20 Late event for the old booking ignored', oe.action === 'none', { action: oe.action, reason: oe.reason });
return out;
` },

assertReminders: { mode: 'runOnceForAllItems', js: String.raw`
const run = $('Test Data').first().json.run_id; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'DRY_RUN', result: pass ? 'PASS' : 'FAIL', details } });
const snap = $('Snapshot').first().json.result;
const jobs = snap.jobs || [], msgs = snap.messages || [];
const j24 = jobs.find((j) => j.type === 'reminder_24h'), j2 = jobs.find((j) => j.type === 'reminder_2h');
const m24 = msgs.filter((m) => m.type === 'appointment_reminder_24h'), m2 = msgs.filter((m) => m.type === 'appointment_reminder_2h');
t('03 24-hour reminder sent once', j24?.status === 'dry_run' && j24.attempts === 1 && m24.length === 1, { job: j24, messages: m24 });
t('04 2-hour reminder sent once', j2?.status === 'dry_run' && j2.attempts === 1 && m2.length === 1, { job: j2, messages: m2 });
t('19 Dispatcher re-runs do not resend', m24.length === 1 && m2.length === 1, { m24: m24.length, m2: m2.length });
return out;
` },

assertFailures: { mode: 'runOnceForAllItems', js: String.raw`
const run = $('Test Data').first().json.run_id; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'DRY_RUN', result: pass ? 'PASS' : 'FAIL', details } });
const conf = (name) => (($(name).first().json.result || {}).messages || []).find((m) => m.type === 'appointment_confirmation');
const bad = conf('Snapshot (bad phone)'), nc = conf('Snapshot (no consent)'), oo = conf('Snapshot (opted out)');
const optin = $('Inbound START').first().json.result;
const d1 = $('Duplicate Webhook #1').first().json.result, d2 = $('Duplicate Webhook #2').first().json.result;
const stale = $('Apply State (stale event)').first().json.result;
const unc = $('Simulate Uncertain Send').first().json.result;
t('12 Invalid patient number blocked', bad?.status === 'blocked' && bad?.reason === 'INVALID_PHONE', bad);
t('13 Missing consent blocked', nc?.status === 'blocked' && nc?.reason === 'NO_CONSENT', nc);
t('14 Opted-out patient blocked', oo?.status === 'blocked' && oo?.reason === 'OPTED_OUT', oo);
t('14b START re-subscribes', optin?.results?.[0]?.classification === 'opt_in' && optin?.results?.[0]?.reply_key === 'opt_in_ack', optin?.results);
t('11b Duplicate webhook delivery detected', d1?.should_process === true && d2?.is_duplicate === true, { d1, d2 });
t('20 Out-of-order (stale) event ignored', stale?.reason === 'STALE_EVENT' && stale?.action === 'none', stale);
t('22 Uncertain send never auto-retried', unc?.after_timeout === 'uncertain' && unc?.retry_decision === 'UNCERTAIN', unc);
return out;
` },

// ───────────── WA-96 final live-template test (REAL messages, operator's allow-listed number only)
finalGuard: { mode: 'runOnceForAllItems', js: String.raw`
// Refuses unless: platform cap = TEST_API (never LIVE), pilot clinic = TEST_API, LIVE switch off,
// and the pilot clinic allow-list has exactly the operator's number(s). Messages go ONLY to allowlist[0].
const s = $input.first().json.result || {};
const pilot = (s.clinics || []).find((c) => c.slug === 'pilot-clinic');
const fail = (m) => { throw new Error('Final test refused: ' + m); };
if (s.environment !== 'TEST_API') fail('platform environment must be TEST_API (is ' + s.environment + ')');
if (s.live_messaging_enabled) fail('LIVE switch must be off');
if (!pilot) fail('pilot clinic not found');
if (pilot.environment !== 'TEST_API') fail('pilot clinic environment must be TEST_API (is ' + pilot.environment + ')');
const allow = pilot.test_recipient_allowlist || [];
if (!allow.length) fail('pilot clinic allow-list is empty');
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
return [{ json: { run_id: 'final_' + stamp + '_' + $execution.id, clinic_id: pilot.clinic_id, recipient: String(allow[0]) } }];
` },

finalData: { mode: 'runOnceForAllItems', js: String.raw`
const g = $('Final Guard').first().json;
const t0 = Date.now();
const iso = (ms) => new Date(Math.floor(ms / 60000) * 60000).toISOString();
const start = t0 + 26 * 3600e3;
const base = { trigger_event: 'BOOKING_CREATED', booking_uid: g.run_id, event_type_id: 7242057,
  start: iso(start), end: iso(start + 30 * 60000), timezone: 'Asia/Kolkata', booking_status: 'accepted',
  attendee_name: 'Operator Test', attendee_phone: '+' + g.recipient, whatsapp_consent: true,
  source_updated_at: new Date(t0).toISOString(), is_test: true };
return [{ json: { ...g, base,
  cancel: { ...base, trigger_event: 'BOOKING_CANCELLED', booking_status: 'cancelled', source_updated_at: new Date(t0 + 60000).toISOString() } } }];
` },

toPatientFlowLive: { mode: 'runOnceForAllItems', js: String.raw`
// Same input WA-01 gives WA-10/11 — NOT forced to DRY_RUN: the clinic environment (TEST_API) applies.
return [{ json: { state: $input.first().json.result, event_id: null } }];
` },

assertFinal: { mode: 'runOnceForAllItems', js: String.raw`
const d = $('Final Data').first().json; const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: d.run_id, scenario, environment: 'TEST_API', result: pass ? 'PASS' : 'FAIL', details } });
const snap = $input.first().json.result || {};
const msgs = snap.messages || []; const jobs = snap.jobs || [];
const byType = (ty) => msgs.filter((m) => m.type === ty);
const okStatus = (m) => m && ['accepted', 'sent', 'delivered', 'read'].includes(m.status) && m.env === 'TEST_API';
t('F1 Confirmation template accepted by Meta (once)', byType('appointment_confirmation').length === 1 && okStatus(byType('appointment_confirmation')[0]), byType('appointment_confirmation'));
const j24 = jobs.find((j) => j.type === 'reminder_24h'); const j2 = jobs.find((j) => j.type === 'reminder_2h');
t('F2 24h reminder sent by the dispatcher, accepted by Meta (once)', j24?.status === 'sent' && byType('appointment_reminder_24h').length === 1 && okStatus(byType('appointment_reminder_24h')[0]), { job: j24, msg: byType('appointment_reminder_24h') });
t('F3 Cancellation template accepted by Meta (once)', byType('appointment_cancelled').length === 1 && okStatus(byType('appointment_cancelled')[0]), byType('appointment_cancelled'));
t('F4 Remaining 2h reminder stopped by the cancellation', j2?.status === 'cancelled', j2);
t('F5 Exactly 3 real messages for this booking, nothing else', msgs.filter((m) => m.env === 'TEST_API').length === 3 && msgs.every((m) => m.env === 'TEST_API'), msgs.map((m) => m.type + ':' + m.status));
return out;
` },

apiTargets: { mode: 'runOnceForAllItems', js: String.raw`
// Connectivity test for ONE clinic's TEST_API number (default: the pilot clinic).
const s = $input.first().json.result || {};
const slug = 'pilot-clinic';
const clinic = (s.clinics || []).find((c) => c.slug === slug);
if (!clinic) throw new Error('Clinic ' + slug + ' not found.');
const acc = (s.accounts || []).find((a) => a.clinic_id === clinic.clinic_id && a.environment === 'TEST_API');
if (!acc) throw new Error('Clinic ' + slug + ' has no TEST_API WhatsApp number (platform action register_whatsapp).');
const v = acc.graph_api_version;
return [{ json: {
  clinic_id: clinic.clinic_id,
  phone_url: 'https://graph.facebook.com/' + v + '/' + acc.phone_number_id + '?fields=display_phone_number,verified_name,quality_rating,code_verification_status,platform_type,messaging_limit_tier',
  templates_url: 'https://graph.facebook.com/' + v + '/' + acc.waba_id + '/message_templates?fields=name,status,language,category,rejected_reason&limit=100',
  subscribe_url: 'https://graph.facebook.com/' + v + '/' + acc.waba_id + '/subscribed_apps',
  allowlist: clinic.test_recipient_allowlist || [],
} }];
` },

apiReport: { mode: 'runOnceForAllItems', js: String.raw`
const run = 'api_' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '_' + $execution.id;
const out = [];
const t = (scenario, pass, details) => out.push({ json: { run_id: run, scenario, environment: 'TEST_API', result: pass ? 'PASS' : 'FAIL', details } });
const ph = $('Get Phone Number (TEST)').first().json;
const tp = $('List Templates (TEST)').first().json;
const sync = $('Sync Template Status').first().json.result || {};
t('API-1 Token valid and phone number readable', ph.statusCode === 200, { status: ph.statusCode, body: ph.statusCode === 200 ? ph.body : ph.body?.error });
t('API-2 Templates readable', tp.statusCode === 200 && Array.isArray(tp.body?.data), { status: tp.statusCode, count: tp.body?.data?.length });
// Only a real template list from Meta counts as a sync (an expired token returns 401 and an empty list).
t('API-3 Template registry synced', sync.ok === true && tp.statusCode === 200 && Array.isArray(tp.body?.data), { ...sync, meta_status: tp.statusCode });
// Without this subscription Meta sends NO delivery statuses or patient replies to the webhook.
let sb = {}; try { sb = $('Subscribe App to WhatsApp Account (TEST)').first().json || {}; } catch (e) { /* not executed */ }
t('API-4 App subscribed to the WhatsApp account (webhooks enabled)', sb.statusCode === 200 && sb.body?.success === true,
  { status: sb.statusCode, body: sb.statusCode === 200 ? sb.body : (sb.body?.error || sb.error?.message) });
return out;
` },

helloWorldInput: { mode: 'runOnceForAllItems', js: String.raw`
// Sends ONLY to the first number in test_recipient_allowlist. The send node is disabled until the operator approves.
const tg = $('Targets').first().json;
const allow = tg.allowlist || [];
if (!allow.length) throw new Error('test_recipient_allowlist is empty for this clinic - add your own verified test number first.');
const hour = new Date().toISOString().slice(0, 13).replace(/[-T]/g, '');
return [{ json: { clinic_id: tg.clinic_id, patient_phone: allow[0], template_name: 'hello_world', template_language: 'en_US', template_variables: [],
                  consent_status: true, message_type: 'connectivity_test', idempotency_key: 'hello_world:' + hour, environment: 'TEST_API' } }];
` },

};
