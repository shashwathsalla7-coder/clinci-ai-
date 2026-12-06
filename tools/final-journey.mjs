// FINAL REAL JOURNEY (pilot clinic, TEST_API, operator's own allow-listed phone).
// Needs n8n running with WA-21 (dispatcher), WA-30 (staff endpoint) and their sub-workflows active.
// Creates two is_test appointments and lets the REAL automation send:
//   A) 2h reminder (dispatcher → WA-11 → WA-02 → Meta)
//   B) visit completed by staff (WA-30) → post-visit follow-up + feedback request (dispatcher → WA-12 → WA-02 → Meta)
// Usage: node tools/final-journey.mjs <phone digits, e.g. 919866174441>
import { spawnSync } from 'node:child_process';

const phone = process.argv[2];
if (!/^\d{10,15}$/.test(phone || '')) { console.error('usage: node tools/final-journey.mjs <phone_digits>'); process.exit(1); }
const sql = (q) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('SQL failed: ' + r.stderr.trim());
  return r.stdout.trim();
};
const BASE = 'http://localhost:5678/webhook';
const RUN = Date.now().toString(36);
const EVT = 1000001; // dr-ram (pilot clinic)
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
const book = (uid, startExpr, endExpr) => JSON.parse(sql(`SELECT wa.fn_apply_booking_state(jsonb_build_object('booking_uid','${uid}','event_type_id',${EVT},
  'start',(${startExpr})::text,'end',(${endExpr})::text,'booking_status','accepted','attendee_name','Final Test','attendee_phone','+${phone}',
  'whatsapp_consent',true,'feedback_consent',true,'is_test',true))::text`));

// 0) feedback is off by default: switch it on for the pilot during this test (restored by --restore)
const setFb = (enabled) => JSON.parse(sql(`SELECT wa.fn_platform_action(jsonb_build_object('action','set_clinic_setting','actor','final-journey',
  'clinic_slug','pilot-clinic','setting_key','feedback','setting_value',
  jsonb_build_object('enabled',${enabled},'link','https://example.com/feedback','delay_hours',48,'min_interval_days',30)))::text`));
if (process.argv[3] === '--restore') { log('feedback restored to off:', JSON.stringify(setFb(false))); process.exit(0); }
// If the clinic already has feedback switched on (with its own link), leave its setting exactly as it is.
const fbNow = sql("SELECT COALESCE((wa.setting('feedback', 1)->>'enabled')::boolean, false)::text");
if (fbNow === 'true') log('feedback already on for pilot (clinic link kept)');
else log('feedback on for pilot:', JSON.stringify(setFb(true)));

// A) 2h reminder (skip with --feedback-only)
const ONLY_B = process.argv.includes("--feedback-only");
const uidA = 'final_rem_' + RUN;
const a = ONLY_B ? null : book(uidA, "now() + interval '150 minutes'", "now() + interval '165 minutes'");
if (!ONLY_B) {
log('A booked:', JSON.stringify(a).slice(0, 200));
const apptA = sql(`SELECT appointment_id FROM wa.appointments WHERE booking_id='${uidA}'`);
log('A reminders:', sql(`SELECT wa.fn_schedule_reminders(jsonb_build_object('appointment_id',${apptA}))::text`).slice(0, 200));
log('A make 2h due:', sql(`SELECT wa.fn_test_make_due(jsonb_build_object('booking_uid','${uidA}','reminder_type','reminder_2h'))::text`));
}

// B) completed visit → follow-up + feedback
const uidB = 'final_visit_' + RUN;
const b = book(uidB, "now() + interval '5 minutes'", "now() + interval '20 minutes'");
log('B booked:', JSON.stringify(b).slice(0, 200));
const tok = JSON.parse(sql(`SELECT wa.fn_platform_action('{"action":"rotate_staff_token","clinic_slug":"pilot-clinic","actor":"final-journey"}')::text`)).staff_api_token;
const r = await fetch(BASE + '/wa/staff/consultation-completed', { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
  body: JSON.stringify({ booking_uid: uidB, outcome: 'completed', completed_by: 'Final Test Reception' }) });
log('B completed via WA-30:', r.status, (await r.text()).slice(0, 300));
log('B make due:', sql(`SELECT wa.fn_test_make_due(jsonb_build_object('booking_uid','${uidB}'))::text`));

// wait for the dispatcher (every 5 min)
const want = ONLY_B ? { [uidB]: ['feedback_request'] } : { [uidA]: ['reminder_2h'], [uidB]: ['post_visit_followup', 'feedback_request'] };
const t0 = Date.now();
let rows = '';
while (Date.now() - t0 < 9 * 60e3) {
  rows = sql(`SELECT a.booking_id || '|' || j.reminder_type || '|' || j.status || '|' || COALESCE(j.skip_reason, '') || '|' || COALESCE(j.last_error, '')
              FROM wa.reminder_jobs j JOIN wa.appointments a USING (appointment_id) WHERE a.booking_id IN ('${uidA}','${uidB}') ORDER BY 1`);
  const done = Object.entries(want).every(([u, types]) => types.every((t) => new RegExp(`^${u}\\|${t}\\|(sent|skipped|dead|cancelled|failed)`, 'm').test(rows)));
  if (done) break;
  await new Promise((s) => setTimeout(s, 15000));
}
log('JOBS:\n' + rows);
log('MESSAGES:\n' + sql(`SELECT l.message_type || '|' || l.template_name || '|' || l.message_status || '|' || COALESCE(l.http_status::text,'') || '|' || COALESCE(l.error_code,'')
  FROM wa.whatsapp_message_logs l JOIN wa.appointments a USING (appointment_id) WHERE a.booking_id IN ('${uidA}','${uidB}') ORDER BY l.id`));
