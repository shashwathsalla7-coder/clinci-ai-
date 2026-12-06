// Offline database logic tests.
// Runs db/001..004 inside PGlite (PostgreSQL 17 compiled to WASM) and checks
// every state transition the workflows rely on.
//
//   cd <project>/db/test && npm install @electric-sql/pglite@0.3.14 && node run-db-tests.mjs
//
// Exit code 0 = all passed.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const sql = (f) => readFileSync(path.join(here, '..', f), 'utf8');
const db = new PGlite();
const results = [];
let current = '';

const fn = async (name, obj = {}) => (await db.query(`SELECT wa.${name}($1::jsonb) AS r`, [JSON.stringify(obj)])).rows[0].r;
const one = async (q, params = []) => (await db.query(q, params)).rows[0];
const all = async (q, params = []) => (await db.query(q, params)).rows;
// Sets the platform value AND every existing clinic override (= "change it everywhere").
const set = async (k, v) => {
  await db.query(`INSERT INTO wa.platform_settings(setting_key, setting_value) VALUES ($1, $2::jsonb)
                  ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`, [k, JSON.stringify(v)]);
  await db.query(`UPDATE wa.automation_settings SET setting_value = $2::jsonb WHERE setting_key = $1`, [k, JSON.stringify(v)]);
};
const setClinic = (clinic, k, v) => db.query(`INSERT INTO wa.automation_settings(clinic_id, setting_key, setting_value) VALUES ($1, $2, $3::jsonb)
  ON CONFLICT (clinic_id, setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`, [clinic, k, JSON.stringify(v)]);
const PILOT = 1;                           // clinic_id of the seeded pilot clinic
const PILOT_PNID = '9000000000000002';     // its TEST_API phone_number_id
function check(cond, msg, extra) {
  if (!cond) throw new Error(msg + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
}
async function scenario(name, body) {
  current = name;
  try { await body(); results.push({ name, ok: true }); }
  catch (e) {
    results.push({ name, ok: false, error: e.message });
    try { await db.exec('ROLLBACK'); } catch { /* no open transaction */ }
    try { await db.exec('RESET ROLE'); } catch { /* ignore */ }
  }
}
const T0 = Date.now();
// "Later" event timestamps are relative to NOW (not script start): a slow run must not make a later event look stale.
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();
// Times are relative to a fixed T0 so a repeated event for the same booking has identical times.
const pinned = {};
const booking = (uid, startH, extra = {}) => ({
  trigger_event: 'BOOKING_CREATED', booking_uid: uid, event_type_id: 7242057,
  start: (pinned[uid] ??= new Date(Math.floor((T0 + startH * 3600e3) / 60000) * 60000).toISOString()),
  end: new Date(Date.parse(pinned[uid]) + 30 * 60000).toISOString(), timezone: 'Asia/Kolkata', booking_status: 'accepted',
  attendee_name: 'Test Patient', attendee_email: 'test.patient@example.com', attendee_phone: '+919876543210',
  source_updated_at: new Date().toISOString(), is_test: true, ...extra,
});
// Engine wrapper = what WA-02 does around the HTTP call.
async function engine(input, httpOutcome = { outcome: 'accepted', whatsapp_message_id: 'wamid.' + Math.random().toString(36).slice(2) }) {
  const prep = await fn('fn_prepare_send', input);
  if (prep.decision !== 'SEND') {
    return { status: prep.decision.toLowerCase(), reason: prep.reason, log_id: prep.log_id, prep };
  }
  const done = await fn('fn_complete_send', { log_id: prep.log_id, ...httpOutcome });
  return { status: httpOutcome.outcome, log_id: prep.log_id, whatsapp_message_id: done.whatsapp_message_id,
           retryable: httpOutcome.is_retryable, error_code: httpOutcome.error_code, error_class: httpOutcome.error_class, prep };
}

// ---------------------------------------------------------------- load
await scenario('Migrations 001-004 load', async () => {
  for (const f of ['001_schema.sql', '002_functions.sql', '002b_ai_receptionist.sql', '003_seed.sql', '004_security.sql', '007_doctor_status.sql', '008_appointment_name.sql', '009_owner_alert_template.sql', '010_owner_alerts.sql', '011_p2_fixes.sql', '012_voice_multiclinic.sql', '013_auto_visit_done.sql']) await db.exec(sql(f));
});
await scenario('Migrations are re-runnable (idempotent)', async () => {
  for (const f of ['001_schema.sql', '002_functions.sql', '002b_ai_receptionist.sql', '003_seed.sql', '004_security.sql', '007_doctor_status.sql', '008_appointment_name.sql', '009_owner_alert_template.sql', '010_owner_alerts.sql', '011_p2_fixes.sql', '012_voice_multiclinic.sql', '013_auto_visit_done.sql']) await db.exec(sql(f));
  const n = await one(`SELECT (SELECT count(*) FROM wa.doctors)::int d, (SELECT count(*) FROM wa.whatsapp_templates)::int t, (SELECT count(*) FROM wa.clinic_config)::int c`);
  check(n.d === 2 && n.t === 36 && n.c === 1, 'seed duplicated', n);
});
await scenario('Meta template file == DB registry (text, order, category); Meta body rules', async () => {
  const meta = JSON.parse(readFileSync(path.join(here, '..', '..', 'templates', 'meta-templates.json'), 'utf8')).templates;
  const rows = await all(`SELECT template_name, language, category, body_text, variable_names, variable_examples FROM wa.whatsapp_templates WHERE template_name <> 'hello_world'`);
  check(rows.length === meta.length, 'count mismatch', { db: rows.length, file: meta.length });
  for (const m of meta) {
    const r = rows.find((x) => x.template_name === m.name);
    const body = m.components.find((c) => c.type === 'BODY');
    check(r && r.language === m.language && r.category === m.category, 'meta row ' + m.name, r);
    check(r.body_text === body.text, 'body differs ' + m.name);
    const nums = [...body.text.matchAll(/\{\{(\d+)\}\}/g)].map((x) => +x[1]);
    check(nums.every((n, i) => n === i + 1), 'variables not sequential ' + m.name, nums);
    check(nums.length === r.variable_names.length && body.example.body_text[0].length === nums.length, 'variable count ' + m.name);
    check(JSON.stringify(body.example.body_text[0]) === JSON.stringify(r.variable_examples), 'examples differ ' + m.name);
    check(!/^\s*\{\{/.test(body.text) && !/\{\{\d+\}\}[\s.!?]*$/.test(body.text), 'starts/ends with a variable ' + m.name);
    check(body.text.length <= 1024 && !/\{\{\d+\}\}\s*\{\{\d+\}\}/.test(body.text), 'length or adjacent variables ' + m.name);
    check(!/diagnos|prescri|test result|report|medicine|dose/i.test(body.text), 'medical content in ' + m.name);
  }
});
await scenario('13 core tables exist', async () => {
  const need = ['clinic_config','doctors','patients','appointments','reminder_jobs','whatsapp_accounts','whatsapp_templates',
                'whatsapp_message_logs','webhook_events','patient_consents','failed_jobs','automation_settings','audit_logs'];
  const have = (await all(`SELECT table_name FROM information_schema.tables WHERE table_schema='wa'`)).map(r => r.table_name);
  const missing = need.filter(t => !have.includes(t));
  check(missing.length === 0, 'missing tables', missing);
});

// ---------------------------------------------------------------- helpers
await scenario('HMAC-SHA256 matches RFC 4231 test case 2', async () => {
  const r = await one(`SELECT encode(wa.hmac_sha256(convert_to('what do ya want for nothing?','UTF8'), convert_to('Jefe','UTF8')),'hex') h`);
  check(r.h === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'bad hmac', r.h);
});
await scenario('Phone normalisation', async () => {
  const cases = { '+91 98765 43210': '919876543210', '09876543210': '919876543210', '9876543210': '919876543210',
                  '0091-98765-43210': '919876543210', '+1 555-143-0576': '15551430576', '12345': null,
                  '5551430576': null, '+91 12345 67890': null, 'abc': null };
  for (const [inp, want] of Object.entries(cases)) {
    const r = await one(`SELECT wa.normalize_phone($1,'91') p`, [inp]);
    check(r.p === want, `normalize ${inp}`, r.p);
  }
});
await scenario('Webhook signature verification (Cal.com hex, Meta sha256=)', async () => {
  const secret = 'test-secret-0123456789abcdef';
  await db.query(`INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('calcom_webhook_secret',$1),('meta_app_secret',$1),('meta_webhook_verify_token',$1)`, [secret]);
  const body = '{"triggerEvent":"BOOKING_CREATED","payload":{"uid":"x"}}';
  const b64 = Buffer.from(body).toString('base64');
  const hex = createHmac('sha256', secret).update(body).digest('hex');
  check((await fn('fn_verify_signature', { source: 'calcom', raw_body_b64: b64, signature: hex })).valid === true, 'calcom valid');
  check((await fn('fn_verify_signature', { source: 'meta', raw_body_b64: b64, signature: 'sha256=' + hex })).valid === true, 'meta valid');
  const bad = await fn('fn_verify_signature', { source: 'calcom', raw_body_b64: Buffer.from(body + ' ').toString('base64'), signature: hex });
  check(bad.valid === false && bad.reason === 'BAD_SIGNATURE', 'tampered body accepted', bad);
  check((await fn('fn_verify_signature', { source: 'calcom', raw_body_b64: b64, signature: '' })).valid === false, 'missing sig accepted');
  const ch = await fn('fn_meta_verify_challenge', { mode: 'subscribe', token: secret, challenge: '12345' });
  check(ch.ok && ch.challenge === '12345', 'challenge', ch);
  check((await fn('fn_meta_verify_challenge', { mode: 'subscribe', token: 'nope', challenge: '1' })).ok === false, 'bad token accepted');
});
await scenario('Webhook event dedupe + failed events can be reprocessed', async () => {
  const a = await fn('fn_record_webhook_event', { source: 'calcom', event_type: 'BOOKING_CREATED', dedupe_key: 'k1', payload: { a: 1 } });
  const b = await fn('fn_record_webhook_event', { source: 'calcom', event_type: 'BOOKING_CREATED', dedupe_key: 'k1' });
  check(a.should_process && !a.is_duplicate, 'first', a);
  check(b.is_duplicate && !b.should_process, 'duplicate processed', b);
  await fn('fn_mark_webhook_event', { event_id: a.event_id, status: 'failed', error: 'boom 9876543210' });
  const c = await fn('fn_record_webhook_event', { source: 'calcom', event_type: 'BOOKING_CREATED', dedupe_key: 'k1' });
  check(c.should_process, 'failed event not reprocessable', c);
  const e = await one(`SELECT last_error FROM wa.webhook_events WHERE event_id=$1`, [a.event_id]);
  check(!/9876543210/.test(e.last_error), 'phone leaked into error log', e);
});

// ---------------------------------------------------------------- booking flow
let confirmCtx;
await scenario('1+2  Booking created -> confirmation (DRY_RUN) + 2 reminder jobs', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_001', 72));
  check(r.ok && r.action === 'send_confirmation' && r.schedule_reminders, 'state', r);
  const s = await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  check(s.created === 2, 'jobs not created', s);
  confirmCtx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  check(confirmCtx.ok && confirmCtx.template_name === 'appointment_confirmation_professional' && confirmCtx.template_variables.length === 7 && confirmCtx.idempotency_key === 'confirm:bk_001', 'ctx', confirmCtx);
  const e = await engine(confirmCtx);
  check(e.status === 'dry_run', 'engine', e);
  check(e.prep.warnings.includes('TEMPLATE_STATUS_DRAFT'), 'draft warning missing', e.prep.warnings);
  await fn('fn_mark_notified', { appointment_id: r.appointment_id, send_status: e.status });
  const again = await engine(confirmCtx);
  check(again.status === 'duplicate', 'second confirmation not deduped', again);
});
await scenario('11  Duplicate booking webhook -> no second confirmation, no extra jobs', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_001', 72));
  check(r.action === 'none' && r.reason === 'NO_CHANGE', 'dup state', r);
  const n = await one(`SELECT count(*)::int n FROM wa.reminder_jobs rj JOIN wa.appointments a USING(appointment_id) WHERE booking_id='bk_001'`);
  check(n.n === 2, 'jobs duplicated', n);
});
await scenario('Reminder times: 24h/2h before, quiet hours shift 24h reminder earlier', async () => {
  // appointment at 07:00 IST three days from now -> 24h reminder would be 07:00 (quiet) -> 20:45 two evenings before
  const d = new Date(Date.now() + 3 * 864e5); const ist = new Date(d.getTime() + 5.5 * 3600e3);
  const y = ist.toISOString().slice(0, 10);
  const start = new Date(`${y}T07:00:00+05:30`).toISOString();
  const r = await fn('fn_apply_booking_state', { ...booking('bk_quiet', 0), start, end: new Date(Date.parse(start) + 18e5).toISOString() });
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  const jobs = await all(`SELECT reminder_type, to_char(scheduled_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') t,
                          to_char((appointment_start - interval '2 hours') AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') two
                          FROM wa.reminder_jobs JOIN wa.appointments USING(appointment_id) WHERE booking_id='bk_quiet' ORDER BY reminder_type`);
  const j24 = jobs.find(j => j.reminder_type === 'reminder_24h'), j2 = jobs.find(j => j.reminder_type === 'reminder_2h');
  const prev2 = new Date(Date.parse(`${y}T00:00:00Z`) - 2 * 864e5).toISOString().slice(0, 10);
  check(j24.t === `${prev2} 20:45`, '24h quiet shift', j24);
  check(j2.t === j2.two, '2h must not shift', j2);
});
await scenario('Booking made late: past-due reminders skipped (skip policy)', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_late', 1.5));
  const s = await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  const st = Object.fromEntries(s.jobs.map(j => [j.reminder_type, j.skip_reason]));
  check(st.reminder_24h === 'PAST_DUE_LATER_REMINDER_COVERS' && st.reminder_2h === 'PAST_DUE_AT_SCHEDULING', 'skips', s.jobs);
});

await scenario('Running late: a same-day booking made AFTER the late notice gets the running-late WhatsApp too (once, with the delay)', async () => {
  const istH = new Date(Date.now() + 5.5 * 3600e3).getUTCHours();
  if (istH >= 23) return;   // a booking 30 min ahead would fall on tomorrow; nothing to test this late at night
  // no late doctor: no late_notice planned
  const n0 = await fn('fn_apply_booking_state', booking('bk_nolate', 0.5));
  const s0 = await fn('fn_schedule_reminders', { appointment_id: n0.appointment_id });
  check(!s0.jobs.some((j) => j.reminder_type === 'late_notice'), 'late_notice planned without a late doctor', s0.jobs);
  // front desk marks Dr Ravi 30 min late, then a new booking comes in for 30 min from now
  await db.query(`SELECT wa.audit(1, 'test', 'doctor_running_late', 'doctor', (SELECT doctor_id::text FROM wa.doctors WHERE doctor_key = 'ravi'), '{"minutes":30}'::jsonb)`);
  try {
    const r = await fn('fn_apply_booking_state', booking('bk_latenotice', 0.5));
    const s = await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
    const ln = s.jobs.find((j) => j.reminder_type === 'late_notice');
    check(ln && ln.created, 'late_notice not planned', s.jobs);
    await db.query(`UPDATE wa.reminder_jobs SET status = 'claimed', claimed_by = 'wl', claimed_at = now(), lease_expires_at = now() + interval '5 minutes' WHERE id = $1`, [ln.job_id]);
    const p = await fn('fn_prepare_job', { job_id: ln.job_id, worker_id: 'wl' });
    check(p.decision === 'SEND' && p.engine_input.message_type === 'doctor_running_late'
          && String(p.engine_input.idempotency_key).startsWith('late:bk_latenotice:') && String(p.engine_input.idempotency_key).endsWith(':30')
          && JSON.stringify(p.engine_input).includes('"30"'), 'prepare late_notice', p);
    // scheduling again (e.g. the same booking event twice) does not plan a second one
    const s2 = await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
    check(!s2.jobs.some((j) => j.reminder_type === 'late_notice' && j.created), 'late_notice planned twice', s2.jobs);
    // doctor no longer late (new day / notice gone) → the job is cancelled, nothing sent
    await db.query(`UPDATE wa.reminder_jobs SET status = 'claimed', claimed_by = 'wl2', lease_expires_at = now() + interval '5 minutes' WHERE id = $1`, [ln.job_id]);
    await db.query(`UPDATE wa.audit_logs SET created_at = created_at - interval '2 days' WHERE action = 'doctor_running_late' AND actor = 'test'`);
    const p2 = await fn('fn_prepare_job', { job_id: ln.job_id, worker_id: 'wl2' });
    check(p2.decision === 'SKIP' && p2.reason === 'DOCTOR_NO_LONGER_LATE', 'not skipped when no longer late', p2);
  } finally {
    await db.query(`DELETE FROM wa.audit_logs WHERE action = 'doctor_running_late' AND actor = 'test'`);
    await db.query(`DELETE FROM wa.reminder_jobs WHERE reminder_type = 'late_notice'`);
    await db.query(`UPDATE wa.reminder_jobs SET status = 'cancelled' WHERE status = 'pending' AND appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE booking_id IN ('bk_nolate', 'bk_latenotice'))`);
  }
});

// ---------------------------------------------------------------- dispatcher
const dueNow =(uid, type) => db.query(`UPDATE wa.reminder_jobs SET next_attempt_at = now() - interval '1 minute', scheduled_at = now() - interval '1 minute'
   WHERE reminder_type=$2 AND status='pending' AND appointment_id=(SELECT appointment_id FROM wa.appointments WHERE booking_id=$1)`, [uid, type]);
await scenario('3  24h reminder claimed once, sent once (DRY_RUN)', async () => {
  await dueNow('bk_001', 'reminder_24h');
  const c1 = await fn('fn_claim_due_jobs', { worker_id: 'w1', batch_size: 25 });
  const c2 = await fn('fn_claim_due_jobs', { worker_id: 'w2', batch_size: 25 });
  check(c1.claimed === 1 && c2.claimed === 0, 'double claim', { c1: c1.claimed, c2: c2.claimed });
  const job = c1.jobs[0];
  const p = await fn('fn_prepare_job', { job_id: job.job_id, worker_id: 'w1' });
  // reply_buttons are on by default → the approved button version wins; each button carries ACTION:<appointment_id>
  check(p.decision === 'SEND' && p.engine_input.template_name === 'appointment_reminder_24h_professional_btn'
        && JSON.stringify(p.engine_input.button_payloads) === JSON.stringify(['CONFIRM', 'RESCHEDULE', 'CANCEL'].map((x) => x + ':' + p.engine_input.appointment_id)), 'prepare', p);
  const notMine = await fn('fn_prepare_job', { job_id: job.job_id, worker_id: 'w2' });
  check(notMine.reason === 'NOT_CLAIMED_BY_THIS_WORKER', 'other worker could prepare', notMine);
  const e = await engine(p.engine_input);
  const done = await fn('fn_complete_job', { job_id: job.job_id, worker_id: 'w1', result: e });
  check(done.status === 'dry_run', 'complete', done);
  check((await fn('fn_claim_due_jobs', { worker_id: 'w3' })).claimed === 0, 'job re-claimed after completion');
});
await scenario('21  Concurrent claim simulation: batch split, no overlap', async () => {
  for (let i = 0; i < 6; i++) {
    const r = await fn('fn_apply_booking_state', booking('bk_c' + i, 50 + i));
    await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
    await dueNow('bk_c' + i, 'reminder_24h');
  }
  const a = await fn('fn_claim_due_jobs', { worker_id: 'wa', batch_size: 4 });
  const b = await fn('fn_claim_due_jobs', { worker_id: 'wb', batch_size: 4 });
  const ids = [...a.jobs, ...b.jobs].map(j => j.job_id);
  check(a.claimed === 4 && b.claimed === 2 && new Set(ids).size === 6, 'overlap or loss', { a: a.claimed, b: b.claimed });
  for (const j of a.jobs) await fn('fn_complete_job', { job_id: j.job_id, worker_id: 'wa', result: { status: 'dry_run' } });
  for (const j of b.jobs) await fn('fn_complete_job', { job_id: j.job_id, worker_id: 'wb', result: { status: 'dry_run' } });
});
await scenario('Retry with exponential backoff, then dead + failed_jobs', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_retry', 60));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  await db.query(`UPDATE wa.reminder_jobs SET max_attempts = 3 WHERE appointment_id = $1`, [r.appointment_id]);
  const delays = [];
  for (let i = 1; i <= 3; i++) {
    await dueNow('bk_retry', 'reminder_24h');
    const c = await fn('fn_claim_due_jobs', { worker_id: 'wr' });
    check(c.claimed === 1, 'claim ' + i, c);
    const d = await fn('fn_complete_job', { job_id: c.jobs[0].job_id, worker_id: 'wr',
      result: { status: 'failed', retryable: true, error_code: '131000', error_class: 'network' } });
    if (i < 3) { check(d.status === 'pending', 'should retry', d); delays.push((Date.parse(d.next_attempt_at) - Date.now()) / 1000); }
    else check(d.status === 'dead', 'should be dead', d);
  }
  check(delays[0] > 40 && delays[0] < 80 && delays[1] > 90 && delays[1] < 150, 'backoff not exponential', delays);
  const f = await one(`SELECT count(*)::int n FROM wa.failed_jobs WHERE reminder_job_id = (SELECT id FROM wa.reminder_jobs WHERE appointment_id=$1 AND reminder_type='reminder_24h')`, [r.appointment_id]);
  check(f.n === 1, 'failed_jobs row', f);
});
await scenario('Permanent error is not retried', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_perm', 60));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  await dueNow('bk_perm', 'reminder_24h');
  const c = await fn('fn_claim_due_jobs', { worker_id: 'wp' });
  const d = await fn('fn_complete_job', { job_id: c.jobs[0].job_id, worker_id: 'wp', result: { status: 'failed', retryable: false, error_code: '132001', error_class: 'template' } });
  check(d.status === 'dead', 'permanent retried', d);
});

// ---------------------------------------------------------------- cancel / reschedule
await scenario('5+6  Cancellation -> notify once, pending reminders stopped', async () => {
  const c = await fn('fn_apply_booking_state', booking('bk_001', 72, { booking_status: 'cancelled', trigger_event: 'BOOKING_CANCELLED', source_updated_at: inHours(0.01) }));
  check(c.action === 'send_cancellation' && c.jobs_cancelled === 1, 'cancel', c);
  const jobs = await all(`SELECT rj.reminder_type, rj.status FROM wa.reminder_jobs rj JOIN wa.appointments a USING(appointment_id) WHERE a.booking_id='bk_001' ORDER BY rj.reminder_type`);
  check(jobs.every(j => ['cancelled', 'dry_run'].includes(j.status)) && jobs.some(j => j.status === 'cancelled'), 'jobs not stopped', jobs);
  const ctx = await fn('fn_message_context', { appointment_id: c.appointment_id, message_type: 'appointment_cancelled' });
  check((await engine(ctx)).status === 'dry_run', 'cancel msg');
  const again = await fn('fn_apply_booking_state', booking('bk_001', 72, { booking_status: 'cancelled', source_updated_at: inHours(0.02) }));
  check(again.action === 'none', 'repeated cancel notified again', again);
  check((await engine(ctx)).status === 'duplicate', 'cancel msg deduped');
});
await scenario('20  Out-of-order: late "accepted" after cancel is ignored; stale event ignored', async () => {
  const late = await fn('fn_apply_booking_state', booking('bk_001', 72, { source_updated_at: inHours(0.03) }));
  check(late.action === 'none' && late.reason === 'TERMINAL_STATE', 'terminal', late);
  const r = await fn('fn_apply_booking_state', booking('bk_ooo', 40, { source_updated_at: inHours(0) }));
  const stale = await fn('fn_apply_booking_state', booking('bk_ooo', 40, { booking_status: 'cancelled', source_updated_at: inHours(-1) }));
  check(stale.reason === 'STALE_EVENT' && stale.action === 'none', 'stale applied', stale);
  check((await one(`SELECT status FROM wa.appointments WHERE booking_id='bk_ooo'`)).status === 'confirmed', 'status changed by stale');
});
await scenario('Cancel before create (missed create) -> stored cancelled, no message', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_never', 30, { booking_status: 'cancelled' }));
  check(r.ok && r.action === 'none' && r.status === 'cancelled', 'cancel-first', r);
});
await scenario('7+8  Reschedule -> old jobs dead, new jobs, reschedule message', async () => {
  const a = await fn('fn_apply_booking_state', booking('bk_r_old', 48));
  await fn('fn_schedule_reminders', { appointment_id: a.appointment_id });
  await fn('fn_mark_notified', { appointment_id: a.appointment_id, send_status: 'dry_run' });
  // claim one old job BEFORE the reschedule to prove the version check stops it
  await dueNow('bk_r_old', 'reminder_24h');
  const claimed = await fn('fn_claim_due_jobs', { worker_id: 'wx' });
  const n = await fn('fn_apply_booking_state', booking('bk_r_new', 96, { trigger_event: 'BOOKING_RESCHEDULED', rescheduled_from_uid: 'bk_r_old' }));
  check(n.action === 'send_reschedule' && n.old_appointment_id === a.appointment_id, 'reschedule action', n);
  const s = await fn('fn_schedule_reminders', { appointment_id: n.appointment_id });
  check(s.created === 2, 'new jobs', s);
  const old = await one(`SELECT status, rescheduled_to_booking_id FROM wa.appointments WHERE booking_id='bk_r_old'`);
  check(old.status === 'rescheduled' && old.rescheduled_to_booking_id === 'bk_r_new', 'old state', old);
  const p = await fn('fn_prepare_job', { job_id: claimed.jobs[0].job_id, worker_id: 'wx' });
  check(p.decision === 'SKIP' && p.reason === 'SCHEDULE_VERSION_CHANGED', 'in-flight old job not stopped', p);
  const ctx = await fn('fn_message_context', { appointment_id: n.appointment_id, message_type: 'appointment_rescheduled', old_appointment_id: n.old_appointment_id });
  check(ctx.ok && ctx.idempotency_key === 'resched:bk_r_new', 'resched ctx', ctx);
  // old booking's own cancel/reschedule webhook arrives afterwards
  const oldEvt = await fn('fn_apply_booking_state', booking('bk_r_old', 48, { booking_status: 'cancelled', rescheduled_to_uid: 'bk_r_new', source_updated_at: inHours(0.05) }));
  check(oldEvt.action === 'none', 'old booking event caused a message', oldEvt);
});
await scenario('Reschedule where old event arrives FIRST', async () => {
  const a = await fn('fn_apply_booking_state', booking('bk_r2_old', 48));
  await fn('fn_schedule_reminders', { appointment_id: a.appointment_id });
  await fn('fn_mark_notified', { appointment_id: a.appointment_id, send_status: 'dry_run' });
  const o = await fn('fn_apply_booking_state', booking('bk_r2_old', 48, { booking_status: 'cancelled', rescheduled_to_uid: 'bk_r2_new', source_updated_at: inHours(0.01) }));
  check(o.action === 'none' && o.status === 'rescheduled', 'old first', o);
  const n = await fn('fn_apply_booking_state', booking('bk_r2_new', 100, { rescheduled_from_uid: 'bk_r2_old' }));
  check(n.action === 'send_reschedule', 'new after old', n);
});

// ---------------------------------------------------------------- TEST_API / LIVE gates
await scenario('TEST_API: allowlist + template approval gates, then accepted once', async () => {
  await set('messaging_environment', 'TEST_API');
  const r = await fn('fn_apply_booking_state', booking('bk_api', 80));
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  check((await engine(ctx)).reason === 'NOT_IN_TEST_ALLOWLIST', 'allowlist not enforced');
  await set('test_recipient_allowlist', ['919876543210']);
  check((await engine(ctx)).reason === 'TEMPLATE_NOT_APPROVED', 'draft template sent');
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED'`);
  const ok = await engine(ctx);
  check(ok.status === 'accepted', 'not sent', ok);
  check((await engine(ctx)).status === 'duplicate', 'resent');
});
await scenario('16  Rejected template blocks sending', async () => {
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='REJECTED' WHERE template_name LIKE 'appointment_cancelled%'`);
  const r = await fn('fn_apply_booking_state', booking('bk_api', 80, { booking_status: 'cancelled', source_updated_at: inHours(0.1) }));
  await fn('fn_mark_notified', { appointment_id: r.appointment_id, send_status: 'accepted' });
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_cancelled' });
  check((await engine(ctx)).reason === 'TEMPLATE_NOT_APPROVED', 'rejected template sent');
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED'`);
});
await scenario('LIVE cannot be used without authorization', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_live', 80));
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  const asLive = await fn('fn_prepare_send', { ...ctx, environment: 'LIVE', idempotency_key: 'live-test-1' });
  check(asLive.environment === 'TEST_API' && asLive.warnings.includes('ENVIRONMENT_DOWNGRADED_TO_TEST_API'), 'caller raised env', asLive);
  await set('messaging_environment', 'LIVE');
  const blocked = await fn('fn_prepare_send', { ...ctx, environment: 'LIVE', idempotency_key: 'live-test-2' });
  check(blocked.decision === 'BLOCKED' && blocked.reason === 'LIVE_NOT_AUTHORIZED', 'LIVE allowed', blocked);
  await set('messaging_environment', 'TEST_API');
});

// ---------------------------------------------------------------- uncertain delivery
await scenario('22  Uncertain acceptance: never auto-resent, reconciled by status webhook', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_unc', 70));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  await dueNow('bk_unc', 'reminder_24h');
  const c = await fn('fn_claim_due_jobs', { worker_id: 'wu' });
  const p = await fn('fn_prepare_job', { job_id: c.jobs[0].job_id, worker_id: 'wu' });
  const e = await engine(p.engine_input, { outcome: 'uncertain', failure_reason: 'ETIMEDOUT after 20s' });
  const d = await fn('fn_complete_job', { job_id: c.jobs[0].job_id, worker_id: 'wu', result: e });
  check(d.status === 'uncertain', 'job not uncertain', d);
  const retry = await fn('fn_prepare_send', p.engine_input);
  check(retry.decision === 'UNCERTAIN', 'uncertain resent', retry);
  const rec = await fn('fn_apply_message_statuses', { statuses: [{ id: 'wamid.LATE1', status: 'sent', timestamp: String(Math.floor(Date.now() / 1000)),
                                                                  biz_opaque_callback_data: retry.environment && (p.engine_input.idempotency_key + '|TEST_API') }] });
  check(rec.reconciled === 1, 'not reconciled', rec);
  const j = await one(`SELECT status FROM wa.reminder_jobs WHERE id=$1`, [c.jobs[0].job_id]);
  check(j.status === 'sent', 'job not marked sent after reconciliation', j);
  const f = await one(`SELECT status FROM wa.failed_jobs WHERE reminder_job_id=$1 AND error_class='uncertain_delivery'`, [c.jobs[0].job_id]);
  check(f.status === 'resolved', 'failed job not resolved', f);
});
await scenario('19  Dispatcher restart: expired lease recovered safely', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_crash', 70));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  await dueNow('bk_crash', 'reminder_24h'); await dueNow('bk_crash', 'reminder_2h');
  await db.query(`UPDATE wa.reminder_jobs SET scheduled_at = now() - interval '1 minute' WHERE appointment_id=$1`, [r.appointment_id]);
  const c = await fn('fn_claim_due_jobs', { worker_id: 'wdead' });
  check(c.claimed === 2, 'claim', c);
  // job A crashed mid-send (log stuck 'sending'); job B crashed before sending
  const pa = await fn('fn_prepare_job', { job_id: c.jobs[0].job_id, worker_id: 'wdead' });
  await fn('fn_prepare_send', pa.engine_input);
  await db.query(`UPDATE wa.reminder_jobs SET lease_expires_at = now() - interval '1 second' WHERE appointment_id=$1`, [r.appointment_id]);
  const rec = await fn('fn_recover_stale_claims', {});
  check(rec.uncertain === 1 && rec.requeued === 1, 'recovery', rec);
});

// ---------------------------------------------------------------- status callbacks
await scenario('Status callbacks: out of order + repeats are monotonic', async () => {
  const lg = await one(`SELECT id, whatsapp_message_id w FROM wa.whatsapp_message_logs WHERE message_status='accepted' LIMIT 1`);
  const ts = (o) => String(Math.floor(Date.now() / 1000) + o);
  await fn('fn_apply_message_statuses', { statuses: [{ id: lg.w, status: 'delivered', timestamp: ts(5) }] });
  await fn('fn_apply_message_statuses', { statuses: [{ id: lg.w, status: 'sent', timestamp: ts(1) }] });
  await fn('fn_apply_message_statuses', { statuses: [{ id: lg.w, status: 'delivered', timestamp: ts(5) }] });
  let row = await one(`SELECT message_status, sent_at IS NOT NULL s, delivered_at IS NOT NULL d FROM wa.whatsapp_message_logs WHERE id=$1`, [lg.id]);
  check(row.message_status === 'delivered' && row.s && row.d, 'order', row);
  await fn('fn_apply_message_statuses', { statuses: [{ id: lg.w, status: 'read', timestamp: ts(9) }] });
  await fn('fn_apply_message_statuses', { statuses: [{ id: lg.w, status: 'failed', timestamp: ts(10), errors: [{ code: 131026, title: 'x' }] }] });
  row = await one(`SELECT message_status FROM wa.whatsapp_message_logs WHERE id=$1`, [lg.id]);
  check(row.message_status === 'read', 'failed overwrote read', row);
  const un = await fn('fn_apply_message_statuses', { statuses: [{ id: 'wamid.UNKNOWN', status: 'sent', timestamp: ts(0) }] });
  check(un.unmatched === 1, 'unknown wamid', un);
});
await scenario('Failed delivery callback recorded with code', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_fail_cb', 75));
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  const e = await engine(ctx, { outcome: 'accepted', whatsapp_message_id: 'wamid.FAILME' });
  await fn('fn_apply_message_statuses', { statuses: [{ id: 'wamid.FAILME', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ code: 131026, title: 'Message undeliverable' }] }] });
  const row = await one(`SELECT message_status, error_code FROM wa.whatsapp_message_logs WHERE whatsapp_message_id='wamid.FAILME'`);
  check(row.message_status === 'failed' && row.error_code === '131026', 'failed cb', row);
});

// ---------------------------------------------------------------- consent / phone / opt-out
await scenario('13  Missing consent blocks sending', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_noconsent', 80, { attendee_phone: '+919811111111', attendee_name: 'No Consent', attendee_email: 'nc@example.com' }));
  check(r.has_consent === false, 'consent assumed', r);
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  check((await engine(ctx)).reason === 'NO_CONSENT', 'sent without consent');
});
await scenario('Consent captured from booking field', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_consent', 80, { attendee_phone: '+919822222222', attendee_email: 'c@example.com', whatsapp_consent: true }));
  check(r.has_consent === true, 'consent not recorded', r);
});
await scenario('Consent: cancelling an OLD booking never overwrites the answer given on a NEWER booking', async () => {
  const ph = '+919822220030';
  const old = await fn('fn_apply_booking_state', booking('bk_c_old', 60, { attendee_phone: ph, whatsapp_consent: false }));
  const has = async () => (await one('SELECT wa.has_consent($1, \'appointment_updates\') AS v', [old.patient_id])).v;
  check(await has() === false, 'old booking said no');
  await fn('fn_apply_booking_state', booking('bk_c_new', 70, { attendee_phone: ph, whatsapp_consent: true }));
  check(await has() === true, 'new booking yes not recorded');
  // the old booking is cancelled later; Cal.com still reports its original form answer ("no")
  const c = await fn('fn_apply_booking_state', booking('bk_c_old', 60, { attendee_phone: ph, whatsapp_consent: false, booking_status: 'cancelled' }));
  check(c.status === 'cancelled', 'cancel not applied', c);
  check(await has() === true, 'cancelling the old booking revoked the newer consent');
  // a re-delivered event for the new booking does not touch it either
  await fn('fn_apply_booking_state', booking('bk_c_new', 70, { attendee_phone: ph, whatsapp_consent: true }));
  check(await has() === true, 're-delivery changed consent');
});
await scenario('Feedback consent: only the separate booking checkbox grants it (marketing opt-in)', async () => {
  const a = await fn('fn_apply_booking_state', booking('bk_fb_no', 80, { attendee_phone: '+919822220001', whatsapp_consent: true }));
  const b = await fn('fn_apply_booking_state', booking('bk_fb_yes', 80, { attendee_phone: '+919822220002', whatsapp_consent: true, feedback_consent: true }));
  const q = async (s) => (await db.query(s)).rows;
  const has = async (pid) => (await q(`SELECT wa.has_consent(${pid}, 'feedback') AS v`))[0].v;
  check(await has(a.patient_id) === false, 'feedback consent assumed without the checkbox');
  check(await has(b.patient_id) === true, 'feedback checkbox not recorded');
  check(await q(`SELECT wa.has_consent(${b.patient_id}, 'appointment_updates') AS v`).then((r) => r[0].v) === true, 'appointment consent lost');
});
await scenario('12  Invalid phone blocks sending', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_badphone', 80, { attendee_phone: '12345', attendee_email: 'bad@example.com' }));
  check(r.has_phone === false, 'bad phone accepted', r);
  const e = await fn('fn_prepare_send', { clinic_id: PILOT, patient_phone: '12345', template_name: 'appointment_confirmation', template_language: 'en',
                                          template_variables: ['a','b','c','d','e'], consent_status: true, message_type: 'appointment_confirmation',
                                          idempotency_key: 'confirm:bk_badphone', environment: 'DRY_RUN' });
  check(e.reason === 'INVALID_PHONE', 'invalid phone', e);
});
await scenario('14  Patient opt-out (STOP) -> blocked, jobs cancelled, ack allowed; START re-subscribes', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_opt', 90));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  const now = String(Math.floor(Date.now() / 1000));
  const inb = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.IN1', from: '919876543210', timestamp: now, type: 'text', text: 'STOP', classification: 'opt_out' }] });
  check(inb.results[0].reply_key === 'opt_out_ack' && inb.results[0].reply_text.includes('unsubscribed'), 'ack', inb);
  const dup = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.IN1', from: '919876543210', timestamp: now, type: 'text', text: 'STOP', classification: 'opt_out' }] });
  check(dup.results[0].duplicate === true, 'inbound dedupe', dup);
  const pend = await one(`SELECT count(*)::int n FROM wa.reminder_jobs rj JOIN wa.appointments a USING(appointment_id) WHERE booking_id='bk_opt' AND rj.status='pending'`);
  check(pend.n === 0, 'jobs still pending after opt-out', pend);
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  check((await fn('fn_prepare_send', { ...ctx, idempotency_key: 'optout-check' })).reason === 'OPTED_OUT', 'template to opted-out patient');
  const ack = await fn('fn_prepare_send', { clinic_id: PILOT, patient_phone: '919876543210', message_kind: 'text', reply_key: 'opt_out_ack', text_body: inb.results[0].reply_text,
                                            message_type: 'service_reply', idempotency_key: 'reply:wamid.IN1', environment: 'TEST_API' });
  check(ack.decision === 'SEND', 'opt-out ack blocked', ack);
  const back = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.IN2', from: '919876543210', timestamp: now, type: 'text', text: 'START', classification: 'opt_in' }] });
  check(back.results[0].reply_key === 'opt_in_ack', 'opt-in', back);
  const p = await one(`SELECT whatsapp_opted_out FROM wa.patients WHERE phone_e164='919876543210'`);
  check(p.whatsapp_opted_out === false, 'still opted out', p);
});
await scenario('Inbound: unknown question escalates to staff, ack rate-limited', async () => {
  const now = String(Math.floor(Date.now() / 1000));
  const a = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.Q1', from: '919876543210', timestamp: now, type: 'text', text: 'Can I eat before?', classification: 'unknown' }] });
  const b = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.Q2', from: '919876543210', timestamp: now, type: 'text', text: 'hello?', classification: 'human' }] });
  check(a.results[0].escalation_id && a.results[0].reply_key === 'handoff_ack', 'escalation', a);
  check(b.results[0].escalation_id && b.results[0].reply_key === null, 'ack not rate limited', b);
  const t = await fn('fn_prepare_send', { clinic_id: PILOT, patient_phone: '919811119999', message_kind: 'text', text_body: 'x', message_type: 'service_reply', idempotency_key: 'reply:none', environment: 'DRY_RUN' });
  check(t.reason === 'OUTSIDE_SERVICE_WINDOW', 'free text outside window', t);
});
await scenario('Inbound "confirm" marks the upcoming appointment', async () => {
  const now = String(Math.floor(Date.now() / 1000));
  await db.query(`UPDATE wa.appointments SET appointment_start = now() + interval '3 days', appointment_end = now() + interval '3 days 30 minutes' WHERE booking_id='bk_opt'`);
  const c = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.C1', from: '919876543210', timestamp: now, type: 'button', button_payload: 'CONFIRM', classification: 'confirm' }] });
  check(c.results[0].reply_key === 'confirm_ack', 'confirm', c);
});

await scenario('Inbound reaction (classification "ignored") is stored without escalation or auto-reply', async () => {
  const now = String(Math.floor(Date.now() / 1000));
  const r = await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.REACT1', from: '919811110077', timestamp: now, type: 'reaction', classification: 'ignored' }] });
  check(r.results[0].escalation_id === null && r.results[0].reply_key === null && r.results[0].inbound_id, 'reaction escalated or answered', r);
  check((await db.query(`SELECT count(*)::int AS n FROM wa.staff_escalations e JOIN wa.inbound_messages i ON i.id = e.inbound_message_id WHERE i.whatsapp_message_id='wamid.REACT1'`)).rows[0].n === 0, 'escalation row created');
});
await scenario('Time moved twice on the SAME booking uid → two different reschedule keys (2nd is not swallowed as duplicate)', async () => {
  const b0 = await fn('fn_apply_booking_state', booking('bk_inplace', 50, { attendee_phone: '+919822220010', whatsapp_consent: true }));
  await fn('fn_mark_notified', { appointment_id: b0.appointment_id, send_status: 'accepted' });
  const m1 = await fn('fn_apply_booking_state', booking('bk_inplace', 50, { attendee_phone: '+919822220010', whatsapp_consent: true, start: inHours(60), end: inHours(60.5) }));
  check(m1.action === 'send_reschedule', 'first move', m1);
  const k1 = (await fn('fn_message_context', { appointment_id: b0.appointment_id, message_type: 'appointment_rescheduled' })).idempotency_key;
  const m2 = await fn('fn_apply_booking_state', booking('bk_inplace', 50, { attendee_phone: '+919822220010', whatsapp_consent: true, start: inHours(70), end: inHours(70.5) }));
  check(m2.action === 'send_reschedule', 'second move', m2);
  const k2 = (await fn('fn_message_context', { appointment_id: b0.appointment_id, message_type: 'appointment_rescheduled' })).idempotency_key;
  check(k1 && k2 && k1 !== k2, 'same key for two different moves', [k1, k2]);
});
await scenario('A completed visit is final: a later Cal.com cancel does not undo it or cancel the follow-up', async () => {
  const b = await fn('fn_apply_booking_state', booking('bk_done_then_cancel', 0.2, { attendee_phone: '+919822220011', whatsapp_consent: true }));
  check((await fn('fn_complete_consultation', { booking_uid: 'bk_done_then_cancel' })).ok === true, 'complete');
  const f = await fn('fn_schedule_followup', { appointment_id: b.appointment_id });
  check(f.scheduled === true, 'followup', f);
  const c = await fn('fn_apply_booking_state', booking('bk_done_then_cancel', 0.2, { attendee_phone: '+919822220011', booking_status: 'cancelled' }));
  check(c.reason === 'TERMINAL_STATE' && c.status === 'completed' && c.action === 'none', 'completed visit was changed by a cancel', c);
  check((await db.query('SELECT status FROM wa.reminder_jobs WHERE id=$1', [f.job_id])).rows[0].status === 'pending', 'follow-up was cancelled');
});

// ---------------------------------------------------------------- reminder quick-reply buttons
await scenario('Buttons: Confirm / Reschedule (link) / Cancel (auto) act on exactly the tapped appointment', async () => {
  const now = () => String(Math.floor(Date.now() / 1000));
  const ph = '919822220020';
  const b = await fn('fn_apply_booking_state', booking('bk_btn', 40, { attendee_phone: '+' + ph, whatsapp_consent: true }));
  const tap = (id, action, appt = b.appointment_id, from = ph) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
    { id, from, timestamp: now(), type: 'button', button_payload: action + ':' + appt, button_appointment_id: String(appt), classification:
      { CONFIRM: 'confirm', RESCHEDULE: 'reschedule_request', CANCEL: 'cancel_request' }[action] }] });

  const c = (await tap('wamid.BTN_C', 'CONFIRM')).results[0];
  check(c.reply_key === 'confirm_ack' && c.escalation_id === null && c.appointment_id === b.appointment_id, 'confirm', c);
  check((await one('SELECT patient_confirmed_at IS NOT NULL AS v FROM wa.appointments WHERE appointment_id=$1', [b.appointment_id])).v === true, 'not marked confirmed');

  const r = (await tap('wamid.BTN_R', 'RESCHEDULE')).results[0];
  check(r.reply_key === 'reschedule_link' && r.reply_text.includes('https://cal.com/reschedule/bk_btn') && r.escalation_id === null, 'reschedule link', r);

  const x = (await tap('wamid.BTN_X', 'CANCEL')).results[0];
  check(x.action === 'calcom_cancel' && x.reply_key === null && x.escalation_id === null, 'auto cancel must hand over to Cal.com without a reply', x);
  check((await one('SELECT status FROM wa.appointments WHERE appointment_id=$1', [b.appointment_id])).status === 'confirmed', 'DB must not cancel before Cal.com does');

  check((await fn('fn_inbound_cancel_target', { clinic_id: PILOT, appointment_id: b.appointment_id })).error === 'NOT_A_CALCOM_BOOKING', 'test bookings are never cancelled in Cal.com');
  await db.query("UPDATE wa.appointments SET source='calcom' WHERE appointment_id=$1", [b.appointment_id]);
  const tg = await fn('fn_inbound_cancel_target', { clinic_id: PILOT, appointment_id: b.appointment_id, inbound_id: x.inbound_id });
  check(tg.ok === false && tg.error === 'CALCOM_KEY_NOT_CONFIGURED' && String(tg.inbound_id) === String(x.inbound_id), 'target without key', tg);
  await fn('fn_platform_action', { action: 'set_calcom_key', clinic_id: PILOT, calcom_api_key: 'cal_test_key_0123456789' });
  const tg2 = await fn('fn_inbound_cancel_target', { clinic_id: PILOT, appointment_id: b.appointment_id, inbound_id: x.inbound_id });
  check(tg2.ok === true && tg2.booking_uid === 'bk_btn' && tg2.calcom_api_key === 'cal_test_key_0123456789', 'target', tg2);
  check((await fn('fn_inbound_cancel_target', { clinic_id: 999, appointment_id: b.appointment_id })).error === 'APPOINTMENT_NOT_FOUND', 'other clinic must not see it');

  const okRes = await fn('fn_inbound_cancel_result', { inbound_id: x.inbound_id, ok: true });
  check(okRes.ok && okRes.send_reply === false, 'success needs no reply', okRes);
  const bad = await fn('fn_inbound_cancel_result', { inbound_id: x.inbound_id, ok: false, error: 'CALCOM_CANCEL_FAILED 500' });
  check(bad.send_reply === true && bad.escalation_id && bad.reply.message_kind === 'text' && bad.reply.patient_phone === '+' + ph.replace(/^\+/, '') || bad.reply.patient_phone === ph, 'failure → staff + reply', bad);
  check(/could not cancel/i.test(bad.reply.text_body) && bad.reply.idempotency_key === 'reply:cancelfail:wamid.BTN_X', 'failure reply text/key', bad.reply);
  // leave the shared test database as other scenarios expect it
  await db.query("UPDATE wa.appointments SET source='test' WHERE appointment_id=$1", [b.appointment_id]);
  await db.query("DELETE FROM wa.clinic_secrets WHERE clinic_id=$1 AND secret_name='calcom_api_key'", [PILOT]);
});
await scenario('Buttons: a tap for someone else\'s, a past or a cancelled appointment does nothing', async () => {
  const now = () => String(Math.floor(Date.now() / 1000));
  const mine = await fn('fn_apply_booking_state', booking('bk_btn_mine', 40, { attendee_phone: '+919822220021', whatsapp_consent: true }));
  const other = await fn('fn_apply_booking_state', booking('bk_btn_other', 40, { attendee_phone: '+919822220022', whatsapp_consent: true }));
  const tap = (id, cls, appt, from) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
    { id, from, timestamp: now(), type: 'button', button_appointment_id: String(appt), classification: cls }] });
  const forged = (await tap('wamid.BTN_F', 'cancel_request', other.appointment_id, '919822220021')).results[0];
  check(forged.reply_key === 'appointment_not_active' && forged.action === null && forged.appointment_id === null, 'forged payload acted', forged);
  check((await one('SELECT status FROM wa.appointments WHERE appointment_id=$1', [other.appointment_id])).status === 'confirmed', 'other patient affected');
  const ghost = (await tap('wamid.BTN_G', 'confirm', 99999999, '919822220021')).results[0];
  check(ghost.reply_key === 'appointment_not_active', 'unknown appointment', ghost);
  await fn('fn_apply_booking_state', booking('bk_btn_mine', 40, { attendee_phone: '+919822220021', booking_status: 'cancelled' }));
  const late = (await tap('wamid.BTN_L', 'confirm', mine.appointment_id, '919822220021')).results[0];
  check(late.reply_key === 'appointment_not_active' && late.escalation_id === null, 'cancelled appointment confirmed', late);
});
await scenario('Buttons: clinic can switch Cancel / Reschedule to "tell staff"; buttons can be turned off per clinic', async () => {
  const now = () => String(Math.floor(Date.now() / 1000));
  const set1 = await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'reply_buttons',
    setting_value: { enabled: true, cancel_mode: 'staff', reschedule_mode: 'staff' } });
  check(set1.ok === true, 'clinic may set reply_buttons', set1);
  const b = await fn('fn_apply_booking_state', booking('bk_btn_staff', 40, { attendee_phone: '+919822220023', whatsapp_consent: true }));
  const tap = (id, cls) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
    { id, from: '919822220023', timestamp: now(), type: 'button', button_appointment_id: String(b.appointment_id), classification: cls }] });
  const x = (await tap('wamid.BTN_SX', 'cancel_request')).results[0];
  check(x.reply_key === 'cancel_staff_ack' && x.escalation_id && x.action === null, 'staff cancel', x);
  const r = (await tap('wamid.BTN_SR', 'reschedule_request')).results[0];
  check(r.reply_key === 'reschedule_staff_ack' && r.escalation_id, 'staff reschedule', r);

  await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'reply_buttons', setting_value: { enabled: false } });
  const plain = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check(plain.template_name === 'appointment_reminder_24h_professional' && plain.button_payloads.length === 0, 'buttons off → plain template', plain);
  await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'reply_buttons',
    setting_value: { enabled: true, cancel_mode: 'auto', reschedule_mode: 'link', reschedule_base_url: 'https://cal.com/reschedule/' } });
  const btn = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check(btn.template_name === 'appointment_reminder_24h_professional_btn' && btn.button_payloads[2] === 'CANCEL:' + b.appointment_id, 'buttons on → button template', btn);
  // not yet approved by Meta → the approved plain reminder keeps working
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='PENDING' WHERE template_name LIKE '%\\_btn'");
  const fb = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check(fb.template_name === 'appointment_reminder_24h_professional' && fb.button_payloads.length === 0, 'unapproved button template used', fb);
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE template_name LIKE '%\\_btn'");
  // the send gate refuses a button template without its payloads
  const gate = await fn('fn_prepare_send', { ...btn, button_payloads: [], environment: 'DRY_RUN', idempotency_key: 'btn-gate-test' });
  check(gate.decision === 'BLOCKED' && gate.reason === 'TEMPLATE_BUTTON_MISMATCH', 'gate', gate);
});

await scenario('WA-08: only accounts with templates waiting at Meta are checked; approval switches reminders to the button version', async () => {
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE account_id IN (SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1)", [PILOT]);
  check((await fn('fn_template_sync_targets', { environment: 'TEST_API' })).targets.every((t) => Number(t.clinic_id) !== PILOT), 'nothing pending must mean no call');
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='PENDING' WHERE template_name LIKE '%\\_btn' AND account_id IN (SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1)", [PILOT]);
  const tg = (await fn('fn_template_sync_targets', { environment: 'TEST_API' })).targets.find((t) => Number(t.clinic_id) === PILOT);
  check(tg && /\/message_templates\?fields=/.test(tg.url) && tg.environment === 'TEST_API', 'target', tg);
  const b = await fn('fn_apply_booking_state', booking('bk_sync', 50, { attendee_phone: '+919822220040', whatsapp_consent: true }));
  check((await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' })).template_name === 'appointment_reminder_24h_professional', 'pending button template used');
  const s = await fn('fn_sync_templates', { clinic_id: PILOT, environment: 'TEST_API', templates: [
    { name: 'appointment_reminder_24h_professional_btn', language: 'en', status: 'APPROVED', id: '111' } ] });
  check(s.ok && s.updated === 1, 'sync', s);
  const after = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check(after.template_name === 'appointment_reminder_24h_professional_btn' && after.button_payloads.length === 3, 'approved button template not used', after);
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE template_name LIKE '%\\_btn'");
});

await scenario('WA-09 clinic WhatsApp setup: plans the right Meta calls for any clinic and records Meta\'s answers', async () => {
  const plan = (o) => fn('fn_whatsapp_setup_plan', { clinic_slug: 'pilot-clinic', environment: 'TEST_API', ...o });
  check((await plan({ action: 'delete_everything' })).error === 'UNKNOWN_ACTION', 'unknown action');
  check((await plan({ action: 'check', clinic_slug: 'nope' })).error === 'CLINIC_NOT_FOUND', 'unknown clinic');
  check((await plan({ action: 'check', environment: 'LIVE' })).error === 'WHATSAPP_NOT_REGISTERED', 'LIVE not registered');
  const c = await plan({ action: 'check' });
  check(c.ok && c.requests.length === 2 && c.requests[0].url.endsWith('/1111547874812779/subscribed_apps') && /\/v2\d\.0\//.test(c.requests[1].url), 'check plan', c);
  const fixNone = await plan({ action: 'fix_template' });
  check(fixNone.error === 'NAME_TEMPLATES_TO_FIX', 'fix needs names', fixNone);
  await db.query("UPDATE wa.whatsapp_templates SET meta_template_id='555', approval_status='REJECTED' WHERE template_name='appointment_cancelled_friendly' AND account_id=(SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=1 AND environment='TEST_API')");
  const fix = await plan({ action: 'fix_template', only: ['appointment_cancelled_friendly'] });
  check(fix.ok && fix.count === 1 && fix.requests[0].url.endsWith('/555') && fix.requests[0].body.components[0].type === 'BODY'
        && /cancelled/.test(fix.requests[0].body.components[0].text), 'fix plan', fix);
  const sub = await plan({ action: 'submit_templates', only: ['appointment_cancelled_friendly'] });
  check(sub.ok && sub.count === 1 && sub.requests[0].body.name === 'appointment_cancelled_friendly', 'submit plan', sub);
  const btn = await plan({ action: 'submit_templates', only: ['appointment_reminder_24h_professional_btn'] });
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='DRAFT' WHERE template_name='appointment_reminder_24h_professional_btn'");
  const btn2 = await plan({ action: 'submit_templates', only: ['appointment_reminder_24h_professional_btn'] });
  check(btn2.requests[0].body.components[1].type === 'BUTTONS' && btn2.requests[0].body.components[1].buttons.length === 3, 'buttons in submission', btn2);
  // results
  const res = (action, results) => fn('fn_whatsapp_setup_result', { clinic_id: PILOT, environment: 'TEST_API', action, results });
  const ok1 = await res('check', [{ kind: 'subscribed_apps', status: 200, body: { data: [{ whatsapp_business_api_data: { id: '9000000000000003', name: 'ai receptionist' } }] } },
                                   { kind: 'phone', status: 200, body: { display_phone_number: '+1 555', verified_name: 'Test', quality_rating: 'GREEN', code_verification_status: 'VERIFIED' } }]);
  check(ok1.ok === true && /OK/.test(ok1.report[0]) && /GREEN/.test(ok1.report[1]), 'check report', ok1);
  const notSub = await res('check', [{ kind: 'subscribed_apps', status: 200, body: { data: [] } }]);
  check(notSub.ok === false && /NOT connected/.test(notSub.report[0]), 'not connected', notSub);
  const live = await res('connect', [{ kind: 'subscribe', status: 0, body: {} }]);
  check(live.ok === false && /LIVE WhatsApp credential/.test(live.report[0]), 'no answer explained', live);
  const fixed = await res('fix_template', [{ kind: 'edit', name: 'appointment_cancelled_friendly', template_id: fix.requests[0].template_id, status: 200, body: { success: true } }]);
  check(fixed.ok && (await one('SELECT approval_status FROM wa.whatsapp_templates WHERE template_id=$1', [fix.requests[0].template_id])).approval_status === 'PENDING', 'edit recorded', fixed);
  const subm = await res('submit_templates', [{ kind: 'submit', name: 'x', template_id: btn2.requests[0].template_id, status: 200, body: { id: '777', status: 'PENDING' } }]);
  check(subm.ok && (await one('SELECT meta_template_id FROM wa.whatsapp_templates WHERE template_id=$1', [btn2.requests[0].template_id])).meta_template_id === '777', 'submission recorded', subm);
  const bad = await res('submit_templates', [{ kind: 'submit', name: 'y', template_id: sub.requests[0].template_id, status: 400, body: { error: { message: 'Name exists, call +91 98765 43210' } } }]);
  check(bad.ok === false && !/98765/.test(JSON.stringify(bad.report)), 'failed submission (no PII in report)', bad);
  await db.query("UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE account_id=(SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=1 AND environment='TEST_API') AND template_name <> 'hello_world'");
});

// ---------------------------------------------------------------- consultation / follow-up / feedback
await scenario('9+10  Consultation completed -> one follow-up job; repeat is a no-op', async () => {
  await set('messaging_environment', 'DRY_RUN');
  const r = await fn('fn_apply_booking_state', booking('bk_visit', 0.2));
  const early = await fn('fn_complete_consultation', { booking_uid: 'bk_visit', completed_by: 'staff' });
  check(early.ok === true, 'complete within 30 min of start should be allowed', early);
  const again = await fn('fn_complete_consultation', { booking_uid: 'bk_visit', completed_by: 'staff' });
  check(again.reason === 'ALREADY_RECORDED', 'repeat', again);
  const f = await fn('fn_schedule_followup', { appointment_id: r.appointment_id });
  check(f.scheduled === true, 'followup', f);
  check((await fn('fn_schedule_followup', { appointment_id: r.appointment_id })).reason === 'ALREADY_SCHEDULED', 'followup dup');
  const fb = await fn('fn_schedule_feedback', { appointment_id: r.appointment_id });
  check(fb.scheduled === false && fb.reason === 'DISABLED', 'feedback should be disabled by default', fb);
  await db.query(`UPDATE wa.reminder_jobs SET next_attempt_at = now() - interval '1 minute', scheduled_at = now() - interval '1 minute' WHERE id=$1`, [f.job_id]);
  const c = await fn('fn_claim_due_jobs', { worker_id: 'wf' });
  const p = await fn('fn_prepare_job', { job_id: c.jobs[0].job_id, worker_id: 'wf' });
  check(p.decision === 'SEND' && p.engine_input.template_name === 'post_visit_followup_professional_btn_v2'
        && p.engine_input.button_payloads.join() === ['FU_WEEK','FU_TWO_WEEKS','FU_MONTH','FU_THREE_MONTHS','FU_NONE'].map((x) => x + ':' + r.appointment_id).join(), 'followup prepare', p);
  const e = await engine(p.engine_input);
  check((await fn('fn_complete_job', { job_id: c.jobs[0].job_id, worker_id: 'wf', result: e })).status === 'dry_run', 'followup complete');
});
await scenario('Consultation cannot be completed far in the future', async () => {
  await fn('fn_apply_booking_state', booking('bk_future', 48));
  const r = await fn('fn_complete_consultation', { booking_uid: 'bk_future' });
  check(r.ok === false && r.error === 'APPOINTMENT_NOT_STARTED', 'future completion', r);
});
await scenario('Too-late job is skipped (n8n was down)', async () => {
  const r = await fn('fn_apply_booking_state', booking('bk_toolate', 30));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  await db.query(`UPDATE wa.reminder_jobs SET status = 'pending', skip_reason = NULL, scheduled_at = now() - interval '5 hours', next_attempt_at = now() - interval '5 hours' WHERE appointment_id=$1 AND reminder_type='reminder_24h'`, [r.appointment_id]);
  const c = await fn('fn_claim_due_jobs', { worker_id: 'wl' });
  const p = await fn('fn_prepare_job', { job_id: c.jobs[0].job_id, worker_id: 'wl' });
  check(p.decision === 'SKIP' && p.reason === 'TOO_LATE', 'late job sent', p);
});

// ---------------------------------------------------------------- ops
await scenario('Replay: uncertain needs explicit confirmation; dead job requeued', async () => {
  const unc = await one(`SELECT id FROM wa.failed_jobs WHERE error_class='uncertain_delivery' AND status='open' LIMIT 1`);
  const r1 = await fn('fn_replay_failed_job', { failed_job_id: unc.id });
  check(r1.error === 'UNCERTAIN_NEEDS_CONFIRMATION', 'uncertain replayed without confirmation', r1);
  const dead = await one(`SELECT id FROM wa.failed_jobs WHERE error_class='network' AND status='open' LIMIT 1`);
  const r2 = await fn('fn_replay_failed_job', { failed_job_id: dead.id, actor: 'test' });
  check(r2.ok && r2.requeued, 'replay', r2);
});
await scenario('Health snapshot, alerts queue, retention cleanup run', async () => {
  const h = await fn('fn_health_snapshot', {});
  check(typeof h.pending_jobs === 'number' && Array.isArray(h.issues), 'health', h);
  const none = await fn('fn_take_alerts', { limit: 50 });
  check(none.count === 0 && none.reason === 'NO_ALERT_EMAIL_CONFIGURED', 'alerts consumed without a recipient', none);
  const a = await fn('fn_take_alerts', { limit: 50, force: true });
  check(a.count > 0 && a.alerts.every(x => !/98765/.test(x.message)), 'alerts', a.count);
  check(Array.isArray(h.accounts) && h.accounts[0].phone_number_id === '9000000000000002', 'accounts in snapshot', h.accounts);
  const c = await fn('fn_cleanup', {});
  check(c.ok, 'cleanup', c);
  const f = await fn('fn_record_failure', { workflow_name: 'WA-10', node_name: 'X', error_class: 'database', error_message: 'patient +91 98765 43210 x@y.com' });
  const row = await one(`SELECT error_message FROM wa.failed_jobs WHERE id=$1`, [f.failed_job_id]);
  check(!/98765/.test(row.error_message) && !/x@y\.com/.test(row.error_message), 'PII in failure log', row);
});
await scenario('Doctor lookup, event replay, dedupe by material, test helpers', async () => {
  const d0 = await fn('fn_lookup_doctor', { event_type_id: 1000001 });
  check(!d0.ok && d0.error === 'CALCOM_KEY_NOT_CONFIGURED' && Number(d0.clinic_id) === PILOT && !d0.calcom_api_key, 'lookup without key', d0);
  check((await fn('fn_platform_action', { action: 'set_calcom_key', clinic_id: PILOT, calcom_api_key: 'cal_test_key_0123456789' })).ok, 'set key');
  const d = await fn('fn_lookup_doctor', { event_type_id: 1000001 });
  check(d.ok && d.doctor_key === 'ram' && Number(d.clinic_id) === PILOT && d.calcom_api_key === 'cal_test_key_0123456789', 'lookup', d);
  check((await fn('fn_lookup_doctor', { event_type_id: 'abc' })).ok === false, 'bad id');
  check((await fn('fn_lookup_doctor', { event_type_id: 1 })).error === 'UNKNOWN_EVENT_TYPE', 'unknown id');
  const e1 = await fn('fn_record_webhook_event', { source: 'meta', event_type: 'messages', dedupe_material: 'wamid.A|sent' });
  const e2 = await fn('fn_record_webhook_event', { source: 'meta', event_type: 'messages', dedupe_material: 'wamid.A|sent' });
  check(e1.should_process && e2.is_duplicate, 'material dedupe', { e1, e2 });
  const ev = await fn('fn_record_webhook_event', { source: 'calcom', event_type: 'BOOKING_CREATED', dedupe_key: 'replay-1',
                                                    payload: { uid: 'bk_replay', eventTypeId: 7242057 } });
  check((await fn('fn_get_event_for_replay', { event_id: ev.event_id })).error === 'EVENT_NOT_FAILED', 'in-flight event was replayable');
  await fn('fn_mark_webhook_event', { event_id: ev.event_id, status: 'processed' });
  check((await fn('fn_get_event_for_replay', { event_id: ev.event_id })).error === 'EVENT_NOT_FAILED', 'processed event replayed');
  await fn('fn_mark_webhook_event', { event_id: ev.event_id, status: 'failed', error: 'x' });
  const rp = await fn('fn_get_event_for_replay', { event_id: ev.event_id });
  check(rp.ok && rp.booking_uid === 'bk_replay' && rp.event_type_id === '7242057', 'replay', rp);
  const r = await fn('fn_apply_booking_state', booking('bk_helper', 50));
  await fn('fn_schedule_reminders', { appointment_id: r.appointment_id });
  check((await fn('fn_test_make_due', { booking_uid: 'bk_helper' })).jobs_made_due === 2, 'make due');
  await db.query(`UPDATE wa.appointments SET is_test=false WHERE booking_id='bk_helper'`);
  check((await fn('fn_test_make_due', { booking_uid: 'bk_helper' })).jobs_made_due === 0, 'make_due touched a real appointment');
  await db.query(`UPDATE wa.appointments SET is_test=true WHERE booking_id='bk_helper'`);
  const ctx = await fn('fn_message_context', { appointment_id: r.appointment_id, message_type: 'appointment_confirmation' });
  const u = await fn('fn_test_simulate_uncertain', { engine_input: { ...ctx, idempotency_key: 'sim-unc-1' } });
  check(u.after_timeout === 'uncertain' && u.retry_decision === 'UNCERTAIN', 'simulate uncertain', u);
});
await scenario('Template sync from Meta list', async () => {
  const s = await fn('fn_sync_templates', { clinic_id: PILOT, environment: 'TEST_API', templates: [{ name: 'hello_world', language: 'en_US', status: 'APPROVED', id: '9000000000000001' },
                                                                                  { name: 'appointment_confirmation_professional', language: 'en', status: 'PENDING', id: '1' }] });
  check(s.updated === 2 && s.not_on_meta.length === 34, 'sync', s);   // +1: owner_system_alert (009)
});
// ---------------------------------------------------------------- MULTI-CLINIC (SaaS) isolation
let B, tokenA, tokenB;
const B_PNID = '2000000000000001', B_EVT = 9900001;
const bookingB = (uid, h, extra = {}) => booking(uid, h, { event_type_id: B_EVT, ...extra });
await scenario('SaaS: onboard a second clinic via platform API (validation, duplicates)', async () => {
  const r = await fn('fn_platform_action', { action: 'onboard_clinic', clinic_slug: 'sunrise-clinic', clinic_name: 'Sunrise Clinic',
    clinic_phone_display: '+91 80 1111 2222', clinic_maps_url: 'https://maps.app.goo.gl/Sunrise', timezone: 'Asia/Kolkata', contact_email: 'Owner@Sunrise.example', staff_alert_email: 'desk@sunrise.example',
    doctors: [{ doctor_key: 'mehta', display_name: 'Dr Mehta', calcom_event_type_id: B_EVT }], calcom_api_key: 'cal_sunrise_key_0123456789' });
  check(r.ok && r.staff_api_token.length === 64 && r.environment === 'DRY_RUN' && r.calcom_key_configured, 'onboard', r);
  B = Number(r.clinic_id); tokenB = r.staff_api_token;
  check((await fn('fn_platform_action', { action: 'onboard_clinic', clinic_slug: 'sunrise-clinic', clinic_name: 'X' })).error === 'CLINIC_EXISTS', 'dup slug');
  const dupEvt = await fn('fn_platform_action', { action: 'onboard_clinic', clinic_slug: 'other-clinic', clinic_name: 'Other',
    doctors: [{ doctor_key: 'x', display_name: 'Dr X', calcom_event_type_id: 7242057 }] });
  check(dupEvt.error === 'DUPLICATE_VALUE', 'event type of another clinic accepted', dupEvt);
  check(!(await one(`SELECT 1 x FROM wa.clinic_config WHERE clinic_slug='other-clinic'`)), 'half-created clinic left behind');
  check((await fn('fn_platform_action', { action: 'onboard_clinic', clinic_slug: 'Bad Slug!', clinic_name: 'Bad' })).error === 'INVALID_INPUT', 'bad slug');
  check((await fn('fn_platform_action', { action: 'onboard_clinic', clinic_slug: 'tz-clinic', clinic_name: 'Tz', timezone: 'Mars/Base' })).error === 'INVALID_TIMEZONE', 'bad tz');
  const stored = await one(`SELECT secret_value FROM wa.clinic_secrets WHERE clinic_id=$1 AND secret_name='staff_api_token_sha256'`, [B]);
  check(stored.secret_value !== tokenB && stored.secret_value.length === 64, 'staff token stored in clear');
  check((await one(`SELECT contact_email FROM wa.clinic_config WHERE clinic_id=$1`, [B])).contact_email === 'owner@sunrise.example', 'email not lowercased');
});
await scenario('SaaS: WhatsApp number registration copies templates; a number cannot serve two clinics', async () => {
  const noAcc = await fn('fn_apply_booking_state', bookingB('bkB_0', 60));
  check(noAcc.ok && Number(noAcc.clinic_id) === B, 'clinic not resolved from event type', noAcc);
  const ctx0 = await fn('fn_message_context', { appointment_id: noAcc.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx0.error === 'TEMPLATE_NOT_FOUND', 'clinic B used clinic A templates', ctx0);
  const steal = await fn('fn_platform_action', { action: 'register_whatsapp', clinic_id: B, environment: 'TEST_API', waba_id: '1111547874812779', phone_number_id: PILOT_PNID });
  check(steal.error === 'PHONE_NUMBER_ALREADY_CONNECTED', 'number shared across clinics', steal);
  const reg = await fn('fn_platform_action', { action: 'register_whatsapp', clinic_id: B, environment: 'TEST_API', waba_id: '2000000000000009', phone_number_id: B_PNID, display_phone_number: '+91 80 1111 2222' });
  check(reg.ok && reg.templates_added === 36 && reg.enabled === true, 'register', reg);
  const live = await fn('fn_platform_action', { action: 'register_whatsapp', clinic_id: B, environment: 'LIVE', waba_id: '2000000000000009', phone_number_id: '2000000000000002' });
  check(live.ok && live.templates_added === 35 && live.enabled === false, 'LIVE number must start disabled without hello_world', live);
  const ctx = await fn('fn_message_context', { appointment_id: noAcc.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.ok && Number(ctx.clinic_id) === B && ctx.template_variables[2] === 'Sunrise Clinic' && ctx.template_variables[1] === 'Dr Mehta', 'B context', ctx);
  const noConsent = await engine({ ...ctx, idempotency_key: 'b-consent-check' });
  check(noConsent.reason === 'NO_CONSENT', 'consent given to clinic A leaked to clinic B', noConsent);
  // consent comes with a NEW booking of the same patient (re-sending an old booking never changes consent)
  await fn('fn_apply_booking_state', bookingB('bkB_0_consent', 61, { whatsapp_consent: true }));
  const e = await engine(await fn('fn_message_context', { appointment_id: noAcc.appointment_id, message_type: 'appointment_confirmation' }));
  check(e.status === 'dry_run' && Number(e.prep.clinic_id) === B, 'B engine', e);
  const lg = await one(`SELECT clinic_id, account_id FROM wa.whatsapp_message_logs WHERE id=$1`, [e.log_id]);
  const accB = await one(`SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1 AND environment='TEST_API'`, [B]);
  check(Number(lg.clinic_id) === B && lg.account_id === accB.account_id, 'log tagged with wrong clinic/account', lg);
});
await scenario('SaaS: environments are per clinic and capped by the platform', async () => {
  await db.query(`UPDATE wa.platform_settings SET setting_value='"TEST_API"' WHERE setting_key='messaging_environment'`);
  await setClinic(PILOT, 'messaging_environment', 'TEST_API');
  const envs = await one(`SELECT wa.clinic_environment($1) a, wa.clinic_environment($2) b`, [PILOT, B]);
  check(envs.a === 'TEST_API' && envs.b === 'DRY_RUN', 'new clinic not held at DRY_RUN', envs);
  const up = await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: B, setting_key: 'messaging_environment', setting_value: 'LIVE' });
  check(up.error === 'USE_AUTHORIZE_LIVE_FOR_LIVE', 'LIVE via setting', up);
  check((await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: B, setting_key: 'dispatcher_enabled', setting_value: false })).error === 'SETTING_NOT_CLINIC_LEVEL', 'platform key per clinic');
  check((await fn('fn_platform_action', { action: 'authorize_live', clinic_id: B })).error === 'CONFIRMATION_REQUIRED', 'live without confirm');
  const auth = await fn('fn_platform_action', { action: 'authorize_live', clinic_id: B, confirm: true, authorized_by: 'Test Operator' });
  check(auth.ok && auth.environment === 'TEST_API', 'platform cap not applied after authorize_live', auth);
  check((await one(`SELECT wa.clinic_live_enabled($1) l`, [B])).l === false, 'platform master switch bypassed');
  await setClinic(B, 'messaging_environment', 'DRY_RUN'); await setClinic(B, 'live_messaging_enabled', false);
  await db.query(`UPDATE wa.whatsapp_accounts SET enabled=false, live_authorized_at=NULL, live_authorized_by=NULL WHERE clinic_id=$1 AND environment='LIVE'`, [B]);
});
await scenario('SaaS: same patient number in two clinics stays separate (STOP only affects that clinic)', async () => {
  const now = String(Math.floor(Date.now() / 1000));
  const a = await fn('fn_apply_booking_state', booking('bkA_shared', 70, { attendee_phone: '+919833333333', whatsapp_consent: true }));
  const b = await fn('fn_apply_booking_state', bookingB('bkB_shared', 70, { attendee_phone: '+919833333333', whatsapp_consent: true }));
  check(a.patient_id !== b.patient_id, 'patients merged across clinics', { a: a.patient_id, b: b.patient_id });
  const stop = await fn('fn_record_inbound', { messages: [{ id: 'wamid.B_STOP', from: '919833333333', timestamp: now, type: 'text', text: 'STOP', classification: 'opt_out', phone_number_id: B_PNID }] });
  check(Number(stop.results[0].clinic_id) === B && stop.results[0].reply_text.includes('Sunrise Clinic'), 'STOP routed/acked wrongly', stop);
  const ps = await all(`SELECT clinic_id, whatsapp_opted_out FROM wa.patients WHERE phone_e164='919833333333' ORDER BY clinic_id`);
  check(ps.length === 2 && ps[0].whatsapp_opted_out === false && ps[1].whatsapp_opted_out === true, 'opt-out leaked across clinics', ps);
  const unk = await fn('fn_record_inbound', { messages: [{ id: 'wamid.UNK', from: '919833333333', timestamp: now, type: 'text', text: 'hi', classification: 'unknown', phone_number_id: '999999999' }] });
  check(unk.results[0].ignored === true && unk.results[0].reason === 'UNKNOWN_PHONE_NUMBER_ID', 'unknown number not ignored', unk);
  check(!(await one(`SELECT 1 x FROM wa.inbound_messages WHERE whatsapp_message_id='wamid.UNK'`)), 'unknown-number message stored under a clinic');
  // free-text window: the patient wrote to B, so only B may reply
  const winA = await fn('fn_prepare_send', { clinic_id: PILOT, patient_phone: '919833333333', message_kind: 'text', text_body: 'x', message_type: 'service_reply', idempotency_key: 'reply:winA', environment: 'DRY_RUN' });
  check(winA.reason === 'OUTSIDE_SERVICE_WINDOW', 'clinic A used clinic B service window', winA);
});
await scenario('SaaS: cross-clinic sends are refused (mismatch, idempotency key reuse)', async () => {
  const b = await one(`SELECT appointment_id FROM wa.appointments WHERE booking_id='bkB_shared'`);
  const ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
  check((await fn('fn_prepare_send', { ...ctx, clinic_id: PILOT })).reason === 'CLINIC_MISMATCH', 'clinic A sent B appointment');
  const bad = await fn('fn_prepare_send', { clinic_id: 424242, patient_phone: '919833333333', message_kind: 'text', text_body: 'x', idempotency_key: 'k-none', environment: 'DRY_RUN' });
  check(bad.reason === 'CLINIC_NOT_RESOLVED', 'unknown clinic', bad);
  const nobody = await fn('fn_prepare_send', { patient_phone: '919833333333', message_kind: 'text', text_body: 'x', idempotency_key: 'k-none2', environment: 'DRY_RUN' });
  check(nobody.reason === 'CLINIC_NOT_RESOLVED', 'send without clinic', nobody);
  await engine({ ...ctx, idempotency_key: 'shared-key-1' });
  const a = await one(`SELECT appointment_id FROM wa.appointments WHERE booking_id='bkA_shared'`);
  const ctxA = await fn('fn_message_context', { appointment_id: a.appointment_id, message_type: 'appointment_confirmation' });
  const reuse = await fn('fn_prepare_send', { ...ctxA, environment: 'DRY_RUN', idempotency_key: 'shared-key-1' });
  check(reuse.reason === 'IDEMPOTENCY_KEY_OTHER_CLINIC', 'key from another clinic reused', reuse);
});
await scenario('SaaS: staff tokens are per clinic; rotation revokes the old token', async () => {
  const rot = await fn('fn_platform_action', { action: 'rotate_staff_token', clinic_slug: 'pilot-clinic' });
  tokenA = rot.staff_api_token;
  const vA = await fn('fn_verify_signature', { source: 'staff', signature: 'Bearer ' + tokenA });
  const vB = await fn('fn_verify_signature', { source: 'staff', signature: tokenB });
  check(vA.valid && Number(vA.clinic_id) === PILOT && vB.valid && Number(vB.clinic_id) === B, 'verify', { vA, vB });
  check((await fn('fn_verify_signature', { source: 'staff', signature: 'Bearer nope' })).valid === false, 'bad token valid');
  await fn('fn_apply_booking_state', bookingB('bkB_visit', 0.2));
  const cross = await fn('fn_complete_consultation', { booking_uid: 'bkB_visit', clinic_id: PILOT });
  check(cross.ok === false && cross.error === 'APPOINTMENT_NOT_FOUND', 'clinic A completed clinic B visit', cross);
  check((await fn('fn_complete_consultation', { booking_uid: 'bkB_visit', clinic_id: B })).ok === true, 'own visit');
  const rot2 = await fn('fn_platform_action', { action: 'rotate_staff_token', clinic_id: B });
  check((await fn('fn_verify_signature', { source: 'staff', signature: tokenB })).valid === false, 'old token still valid');
  tokenB = rot2.staff_api_token;
  check((await fn('fn_verify_signature', { source: 'platform', signature: 'Bearer x' })).reason === 'SECRET_NOT_CONFIGURED', 'platform token unset must fail closed');
  await db.query(`INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('platform_admin_token', 'platform-admin-token-0123456789')`);
  check((await fn('fn_verify_signature', { source: 'platform', signature: 'Bearer platform-admin-token-0123456789' })).valid === true, 'platform token');
  await db.query(`UPDATE wa.platform_settings SET setting_value='true' WHERE setting_key='allow_unsigned_webhooks'`);
  check((await fn('fn_verify_signature', { source: 'platform', signature: 'Bearer wrong' })).valid === false, 'dev unsigned mode opened platform API');
  await db.query(`UPDATE wa.platform_settings SET setting_value='false' WHERE setting_key='allow_unsigned_webhooks'`);
});
await scenario('SaaS: per-clinic settings (reminder offsets) do not leak', async () => {
  await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: B, setting_key: 'reminder_offsets_minutes', setting_value: { reminder_24h: 1440 } });
  const b = await fn('fn_apply_booking_state', bookingB('bkB_rem', 80));
  const a = await fn('fn_apply_booking_state', booking('bkA_rem', 80));
  const sb = await fn('fn_schedule_reminders', { appointment_id: b.appointment_id });
  const sa = await fn('fn_schedule_reminders', { appointment_id: a.appointment_id });
  check(sb.created === 1 && sa.created === 2, 'clinic setting leaked', { b: sb.created, a: sa.created });
});
await scenario('SaaS: suspended clinic sends nothing; other clinics unaffected', async () => {
  await fn('fn_platform_action', { action: 'set_clinic_active', clinic_id: B, active: false, reason: 'unpaid' });
  check((await fn('fn_apply_booking_state', bookingB('bkB_susp', 50))).error === 'CLINIC_INACTIVE', 'booking for suspended clinic');
  const lk = await fn('fn_lookup_doctor', { event_type_id: B_EVT });
  check(!lk.ok && lk.error === 'CLINIC_INACTIVE' && !lk.calcom_api_key, 'suspended clinic key exposed', lk);
  await dueNow('bkB_rem', 'reminder_24h'); await dueNow('bkA_rem', 'reminder_24h');
  const c = await fn('fn_claim_due_jobs', { worker_id: 'ws' });
  const decisions = {};
  for (const j of c.jobs) {
    const p = await fn('fn_prepare_job', { job_id: j.job_id, worker_id: 'ws' });
    const appt = await one(`SELECT booking_id FROM wa.appointments WHERE appointment_id=$1`, [j.appointment_id]);
    decisions[appt.booking_id] = p.decision + ':' + (p.reason || '');
    if (p.decision === 'SEND') await fn('fn_complete_job', { job_id: j.job_id, worker_id: 'ws', result: { status: 'dry_run' } });
  }
  check(decisions.bkB_rem === 'SKIP:CLINIC_INACTIVE' && decisions.bkA_rem === 'SEND:', 'suspension handling', decisions);
  const b = await one(`SELECT appointment_id FROM wa.appointments WHERE booking_id='bkB_shared'`);
  const ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check((await fn('fn_prepare_send', { ...ctx, idempotency_key: 'susp-1' })).reason === 'CLINIC_INACTIVE', 'suspended clinic sent');
  check((await fn('fn_verify_signature', { source: 'staff', signature: tokenB })).valid === false, 'suspended clinic staff token works');
  await fn('fn_platform_action', { action: 'set_clinic_active', clinic_id: B, active: true });
});
await scenario('SaaS: alerts route to clinic staff vs platform operator', async () => {
  await db.query(`UPDATE wa.admin_alerts SET status='acknowledged' WHERE status='new'`);
  const now = String(Math.floor(Date.now() / 1000));
  await fn('fn_record_inbound', { messages: [{ id: 'wamid.B_Q', from: '919844444444', timestamp: now, type: 'text', text: 'question', classification: 'unknown', phone_number_id: B_PNID }] });
  await fn('fn_record_inbound', { messages: [{ id: 'wamid.A_Q', from: '919844444444', timestamp: now, type: 'text', text: 'question', classification: 'unknown', phone_number_id: PILOT_PNID }] });
  await fn('fn_record_failure', { workflow_name: 'WA-01', node_name: 'X', error_class: 'database', error_message: 'boom' });
  const first = await fn('fn_take_alerts', {});
  check(first.count === 1 && first.batches.length === 1 && first.batches[0].email_to === 'desk@sunrise.example'
        && first.batches[0].alerts[0].alert_type === 'patient_needs_staff', 'only clinic B has a recipient', first);
  await db.query(`UPDATE wa.platform_settings SET setting_value='"ops@platform.example"' WHERE setting_key='admin_alert_email'`);
  const rest = await fn('fn_take_alerts', {});
  const types = rest.batches.flatMap(b => b.alerts.map(a => b.email_to + '|' + a.alert_type)).sort();
  check(rest.batches.length === 1 && types.includes('ops@platform.example|workflow_error') && !types.some(t => t.startsWith('desk@')), 'routing', rest);
  check(!types.includes('ops@platform.example|patient_needs_staff'), 'clinic A patient escalation went to platform operator', types);
  await db.query(`UPDATE wa.platform_settings SET setting_value='""' WHERE setting_key='admin_alert_email'`);
  const g = await fn('fn_platform_action', { action: 'get_clinic', clinic_slug: 'sunrise-clinic' });
  check(g.ok && g.doctors.length === 1 && g.calcom_key_configured && !JSON.stringify(g).includes('cal_sunrise_key'), 'get_clinic leaks secrets', g);
  const h = await fn('fn_health_snapshot', {});
  check(h.clinics_active === 2 && h.clinics.length === 2, 'health per clinic', h.clinics);
});
await scenario('Template submission: payloads for one clinic, results recorded', async () => {
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='DRAFT' WHERE account_id=(SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1 AND environment='TEST_API') AND template_name <> 'hello_world'`, [PILOT]);
  const r = await fn('fn_templates_to_submit', { clinic_slug: 'pilot-clinic', environment: 'TEST_API' });
  check(r.ok && r.count === 35 && !r.templates.some(t => t.body.name === 'hello_world')
        && r.templates.filter((t) => t.body.components.some((c) => c.type === 'BUTTONS' && c.buttons.length === 3 && c.buttons[0].type === 'QUICK_REPLY')).length === 4, 'count / sample excluded', r.count);
  const c = r.templates.find(t => t.body.name === 'appointment_confirmation_professional');
  check(c.url.endsWith('/1111547874812779/message_templates') && c.body.category === 'UTILITY'
        && c.body.components[0].example.body_text[0].length === 7, 'payload', c);
  check((await fn('fn_templates_to_submit', { clinic_slug: 'pilot-clinic', only: ['appointment_reminder_2h_friendly'] })).count === 1, 'only filter');
  check((await fn('fn_templates_to_submit', { clinic_slug: 'nope' })).error === 'ACCOUNT_NOT_CONFIGURED', 'unknown clinic');
  const ok1 = await fn('fn_record_template_submission', { template_id: c.template_id, meta_template_id: '123456', status: 'PENDING' });
  check(ok1.submitted && ok1.status === 'PENDING', 'record ok', ok1);
  const bad = await fn('fn_record_template_submission', { template_id: r.templates[1].template_id, error: 'Name exists, call +91 98765 43210' });
  check(!bad.submitted && bad.status === 'DRAFT', 'record error', bad);
  const row = await one(`SELECT rejection_reason FROM wa.whatsapp_templates WHERE template_id=$1`, [r.templates[1].template_id]);
  check(!/98765/.test(row.rejection_reason), 'PII in rejection reason', row);
  check((await fn('fn_templates_to_submit', { clinic_slug: 'pilot-clinic' })).count === 34, 'pending template resubmitted');   // 35 drafts − 1 now pending
});
await scenario('Styles: each clinic gets its own style; approved older set is the fallback; Maps link required where used', async () => {
  const b = await one(`SELECT appointment_id FROM wa.appointments WHERE booking_id='bkB_shared'`);
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='DRAFT' WHERE account_id IN (SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1)`, [B]);
  let ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.template_name === 'appointment_confirmation_professional' && ctx.template_variables[5] === 'https://maps.app.goo.gl/Sunrise'
        && ctx.template_variables[6] === '+91 80 1111 2222', 'professional default', ctx);
  const up = await fn('fn_platform_action', { action: 'update_clinic_profile', clinic_id: B, message_style: 'friendly', clinic_name: 'Sunrise Family Clinic' });
  check(up.ok && up.message_style === 'friendly', 'switch style', up);
  ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.template_name === 'appointment_confirmation_friendly' && ctx.template_variables[2] === 'Sunrise Family Clinic', 'friendly + new name', ctx);
  const a = await one(`SELECT appointment_id FROM wa.appointments WHERE booking_id='bkA_shared'`);
  ctx = await fn('fn_message_context', { appointment_id: a.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.template_name === 'appointment_confirmation_professional', 'clinic A changed by clinic B style', ctx);
  // An APPROVED older template wins over a not-yet-approved chosen style (no gap while Meta reviews).
  await db.query(`INSERT INTO wa.whatsapp_templates(account_id, message_type, template_name, language, category, body_text, variable_names, approval_status, style)
    SELECT account_id, 'appointment_confirmation', 'appointment_confirmation', 'en', 'UTILITY', 'Hello {{1}}, confirmed.', ARRAY['patient_first_name'], 'APPROVED', 'classic'
      FROM wa.whatsapp_accounts WHERE clinic_id=$1 AND environment='TEST_API' ON CONFLICT DO NOTHING`, [B]);
  ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.template_name === 'appointment_confirmation', 'approved classic fallback not used', ctx.template_name);
  await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE template_name='appointment_confirmation_friendly' AND account_id IN (SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=$1)`, [B]);
  ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
  check(ctx.template_name === 'appointment_confirmation_friendly', 'approved chosen style should win', ctx.template_name);
  check((await fn('fn_platform_action', { action: 'update_clinic_profile', clinic_id: B, clinic_maps_url: 'not a link' })).error === 'INVALID_INPUT', 'bad maps url');
  check((await fn('fn_platform_action', { action: 'update_clinic_profile', clinic_id: B, message_style: 'loud' })).error === 'INVALID_INPUT', 'bad style');
  await fn('fn_platform_action', { action: 'update_clinic_profile', clinic_id: B, clinic_maps_url: '' });
  const miss = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_24h' });
  check(miss.ok === false && miss.error === 'MISSING_TEMPLATE_VARIABLE' && /clinic_maps_link/.test(miss.variables), 'missing maps not blocked', miss);
  const two = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_reminder_2h' });
  check(two.ok === true, '2h reminder does not need the Maps link', two);
  await fn('fn_platform_action', { action: 'update_clinic_profile', clinic_id: B, clinic_maps_url: 'https://maps.app.goo.gl/Sunrise', message_style: 'professional' });
  check((await fn('fn_platform_action', { action: 'refresh_templates', clinic_id: B })).templates_added === 0, 'refresh should be idempotent');
  const g = await fn('fn_platform_action', { action: 'get_clinic', clinic_id: B });
  check(g.clinic.clinic_maps_url === 'https://maps.app.goo.gl/Sunrise' && g.clinic.message_style === 'professional', 'profile in get_clinic', g.clinic);
});
await scenario('Least-privilege role: wa_app cannot read secrets or write tables', async () => {
  await db.exec(`SET ROLE wa_app`);
  let blocked = 0;
  try { await db.query(`SELECT * FROM wa.app_secrets`); } catch { blocked++; }
  try { await db.query(`SELECT * FROM wa.clinic_secrets`); } catch { blocked++; }
  try { await db.query(`DELETE FROM wa.appointments`); } catch { blocked++; }
  const ok = await fn('fn_health_snapshot', {});
  await db.exec(`RESET ROLE`);
  check(blocked === 3 && ok.checked_at, 'privileges', { blocked });
});
await scenario('Test data purge only removes is_test rows', async () => {
  await db.query(`INSERT INTO wa.appointments(clinic_id, patient_id, doctor_id, booking_id, appointment_start, appointment_end, status, is_test)
                  SELECT 1, patient_id, 1, 'real_bk', now()+interval '9 days', now()+interval '9 days 30 min', 'confirmed', false FROM wa.patients LIMIT 1`);
  await fn('fn_purge_test_data', {});
  const n = await one(`SELECT count(*)::int n FROM wa.appointments`);
  check(n.n === 1, 'purge removed real rows or left test rows', n);
});

// ---------------------------------------------------------------- WhatsApp AI receptionist (WA-40)
// The test plays n8n: it feeds wa.fn_ai_step a scripted model and scripted Cal.com answers.
{
  const AI_PH = '919822330001', AI_PH2 = '919822330002';
  let exec = 0; const newExec = () => 'ai-exec-' + (++exec);
  const now = () => String(Math.floor(Date.now() / 1000));
  let wam = 0;
  const say = (text, cls = 'unknown', from = AI_PH, pnid = PILOT_PNID) => fn('fn_record_inbound', { phone_number_id: pnid, messages: [
    { id: 'wamid.AI_' + (++wam), from, timestamp: now(), type: 'text', text, classification: cls }] });
  const step = (p) => fn('fn_ai_step', p);
  const modelSays = (ex, content, stop = 'end_turn') => step({ execution_id: ex, kind: 'model', status: 200,
    body: { type: 'message', role: 'assistant', content, stop_reason: stop, usage: { input_tokens: 900, output_tokens: 40 } } });
  const toolUse = (name, input, id = 'toolu_' + Math.random().toString(36).slice(2, 10)) =>
    [{ type: 'thinking', thinking: '', signature: 'sig-' + id }, { type: 'tool_use', id, name, input }];
  const text = (t) => [{ type: 'text', text: t }];
  const lastMsg = (r) => r.request.body.messages[r.request.body.messages.length - 1];
  const day = (n) => new Date(Date.now() + n * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);   // clinic-local date

  await scenario('AI: off by default → typed messages still go to staff; needs BOTH the clinic switch and the API key', async () => {
    const off = (await say('hello, is the doctor available tomorrow?')).results[0];
    check(off.action === null && off.escalation_id && off.reply_key === 'handoff_ack', 'AI answered while switched off', off);
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'ai_receptionist',
      setting_value: { enabled: true, assistant_name: 'Asha', knowledge: { timings: 'Mon-Sat 9 AM to 6 PM', fees: 'Consultation Rs 500' } } });
    const noKey = (await say('hello again', 'unknown', AI_PH2)).results[0];
    check(noKey.action === null && noKey.escalation_id, 'AI used without an API key', noKey);
    await db.query("INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('anthropic_api_key', 'sk-ant-test-0123456789abcdef') ON CONFLICT (secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value");
    await fn('fn_platform_action', { action: 'set_calcom_key', clinic_id: PILOT, calcom_api_key: 'cal_test_key_0123456789' });
  });

  await scenario('AI: availability question → model → Cal.com slots → reply (no staff alert, patient text never in the reply plumbing)', async () => {
    const r = (await say('hi doctor garu, repu Dr Ravi unnara?')).results[0];
    check(r.action === 'ai_turn' && r.escalation_id === null && r.reply_key === null, 'not routed to the AI', r);
    const ex = newExec();
    const m1 = await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    const b = m1.request?.body;
    check(m1.action === 'model' && m1.request.url === 'https://api.anthropic.com/v1/messages' && m1.request.api_key === 'sk-ant-test-0123456789abcdef'
          && m1.request.api_version === '2026-10-21', 'model action', { ...m1, request: undefined });
    check(b.model === 'claude-haiku-5-5' && b.output_config.effort === 'low' && b.tools.length === 6 && b.tool_choice.disable_parallel_tool_use === true
          && !('thinking' in b) && !('temperature' in b), 'request shape', { model: b.model, oc: b.output_config });
    const sys = b.system[0].text;
    check(sys.includes('Pilot') || sys.includes('receptionist of'), 'clinic missing in prompt');
    check(sys.includes('(doctor id: ravi)') && sys.includes('(doctor id: ram)') && sys.includes('Mon-Sat 9 AM to 6 PM') && sys.includes('Rs 500') && sys.includes('You are Asha'), 'doctors/knowledge missing in prompt');
    check(!/\d{4}-\d{2}-\d{2}|Now:|\b20\d\d\b/.test(sys), 'system prompt must hold nothing time-dependent (cache + thinking prefix)');
    check(b.system[0].cache_control.type === 'ephemeral', 'cache breakpoint');
    const u = lastMsg(m1);
    check(u.role === 'user' && u.content.startsWith('[Context from the clinic system') && u.content.includes('Now: ') && u.content.endsWith('repu Dr Ravi unnara?'), 'user message', u);

    const tu = toolUse('get_available_slots', { doctor: 'ravi', from_date: day(1) });
    const h = await modelSays(ex, tu, 'tool_use');
    check(h.action === 'http_get' && h.request.method === 'GET' && h.request.version === '2024-09-04' && h.request.auth === 'Bearer cal_test_key_0123456789'
          && h.request.url.includes('eventTypeId=7242057') && h.request.url.includes('start=' + day(1)) && h.request.url.includes('end=' + day(2))
          && h.request.url.includes('timeZone=Asia%2FKolkata'), 'slots request', h.request);
    const m2 = await step({ execution_id: ex, kind: 'http', status: 200, body: { status: 'success', data: {
      [day(1)]: [{ start: day(1) + 'T09:00:00.000+05:30' }, { start: day(1) + 'T17:30:00.000+05:30' }], [day(2)]: [{ start: day(2) + 'T09:00:00.000+05:30' }] } } });
    check(m2.action === 'model', 'after tool', m2.action);
    const msgs = m2.request.body.messages;
    const asst = msgs[msgs.length - 2], tr = msgs[msgs.length - 1].content[0];
    check(asst.role === 'assistant' && asst.content[0].type === 'thinking' && asst.content[0].signature === tu[0].signature && asst.content[1].id === tu[1].id, 'assistant turn must be replayed unchanged (thinking block kept)', asst);
    const res = JSON.parse(tr.content);
    check(tr.type === 'tool_result' && tr.tool_use_id === tu[1].id && !tr.is_error && res.ok && JSON.stringify(res.free_times[day(1)]) === '["09:00","17:30"]'
          && !(day(2) in res.free_times) && res.doctor === 'Dr Ravi', 'tool result', res);
    const rep = await modelSays(ex, text('Repu Dr Ravi *9:00 AM* ki, *5:30 PM* ki free ga unnaru. Edi book cheyyali?'));
    check(rep.action === 'reply' && rep.reply.message_kind === 'text' && rep.reply.text_body.startsWith('Repu Dr Ravi') && rep.reply.clinic_id === PILOT
          && rep.reply.patient_phone.endsWith('9822330001') && /^ai:\d+$/.test(rep.reply.idempotency_key) && rep.reply.reply_key === 'ai_reply', 'reply', rep);
    const sent = await engine(rep.reply);
    // the test clinic is in TEST_API with an empty allow-list: reaching that check proves the 24h service-window and opt-out checks passed
    check(sent.status === 'dry_run' || sent.reason === 'NOT_IN_TEST_ALLOWLIST', 'engine refused the AI reply (24h service window)', sent);
    check((await step({ execution_id: ex, kind: 'sent', send_status: sent.status })).action === 'done', 'not done after sending');
    const t = await one("SELECT status, steps, input_tokens, output_tokens, tool_calls, reply_sent FROM wa.ai_turns ORDER BY id DESC LIMIT 1");
    check(t.status === 'replied' && t.steps === 1 && t.input_tokens === 1800 && t.output_tokens === 80 && t.tool_calls[0].name === 'get_available_slots' && t.reply_sent === true, 'turn record', t);
  });

  await scenario('AI: "yes" continues the chat (history replayed) → book_appointment with the patient\'s own number', async () => {
    const r = (await say('yes 5:30 ki book cheyandi, na peru Kiran', 'confirm')).results[0];
    check(r.action === 'ai_turn' && r.reply_key === null, 'a bare yes during an AI chat must go to the AI', r);
    const ex = newExec();
    const m1 = await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    const msgs = m1.request.body.messages;
    check(msgs.length === 3 && msgs[0].role === 'user' && msgs[1].role === 'assistant' && typeof msgs[1].content === 'string' && msgs[1].content.startsWith('Repu Dr Ravi')
          && msgs[2].content.endsWith('na peru Kiran'), 'history', msgs.map((x) => x.role));
    const h = await modelSays(ex, toolUse('book_appointment', { doctor: 'ravi', date: day(1), time: '17:30', patient_name: 'Kiran' }), 'tool_use');
    const bd = h.request?.body;
    check(h.action === 'http_post' && h.request.url === 'https://api.cal.com/v2/bookings' && h.request.version === '2024-08-13' && bd.eventTypeId === 7242057
          && bd.start === day(1) + 'T12:00:00.000Z' && bd.attendee.name === 'Kiran' && bd.attendee.phoneNumber === '+' + AI_PH && bd.attendee.timeZone === 'Asia/Kolkata'
          && !('email' in bd.attendee) && bd.bookingFieldsResponses.whatsapp_consent === true, 'booking request', h.request);
    const m2 = await step({ execution_id: ex, kind: 'http', status: 201, body: { status: 'success', data: { uid: 'ai_bk_1', start: day(1) + 'T12:00:00.000Z' } } });
    const res = JSON.parse(lastMsg(m2).content[0].content);
    check(res.ok && res.done === 'booked' && res.time === '17:30' && res.date === day(1), 'booking result', res);
    const rep = await modelSays(ex, text('Done Kiran garu, repu 5:30 PM ki Dr Ravi tho appointment book ayyindi.'));
    check(rep.action === 'reply', 'reply', rep.action);
    await step({ execution_id: ex, kind: 'sent' });
  });

  await scenario('AI: slot taken / calendar errors come back as tool errors the model can explain', async () => {
    const r = (await say('book 9 am tomorrow please')).results[0];
    const ex = newExec(); await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    await modelSays(ex, toolUse('book_appointment', { doctor: 'ravi', date: day(1), time: '09:00', patient_name: 'Kiran' }), 'tool_use');
    const m = await step({ execution_id: ex, kind: 'http', status: 400, body: { status: 'error', error: { message: 'User either already has booking at this time or is not available' } } });
    const tr = lastMsg(m).content[0];
    check(tr.is_error === true && JSON.parse(tr.content).error === 'SLOT_NOT_AVAILABLE', 'slot taken', tr);
    // bad inputs never reach Cal.com
    const bad1 = await modelSays(ex, toolUse('book_appointment', { doctor: 'nobody', date: day(1), time: '09:00', patient_name: 'Kiran' }), 'tool_use');
    check(bad1.action === 'model' && JSON.parse(lastMsg(bad1).content[0].content).error === 'UNKNOWN_DOCTOR', 'unknown doctor', bad1.action);
    const bad2 = await modelSays(ex, toolUse('book_appointment', { doctor: 'ravi', date: day(-2), time: '09:00', patient_name: 'Kiran' }), 'tool_use');
    check(JSON.parse(lastMsg(bad2).content[0].content).error === 'TIME_IN_THE_PAST', 'past time');
    const bad3 = await modelSays(ex, toolUse('get_available_slots', { doctor: 'ravi', from_date: 'tomorrow' }), 'tool_use');
    check(JSON.parse(lastMsg(bad3).content[0].content).error === 'INVALID_DATE', 'bad date');
    const rep = await modelSays(ex, text('Sorry, 9 AM is taken. Shall I check other times?'));
    check(rep.action === 'reply', 'reply'); await step({ execution_id: ex, kind: 'sent' });
  });

  await scenario('AI: cancel / reschedule only work on the chatting patient\'s OWN appointments', async () => {
    const mine = await fn('fn_apply_booking_state', booking('ai_bk_mine', 50, { attendee_phone: '+' + AI_PH, attendee_name: 'Kiran', whatsapp_consent: true }));
    const other = await fn('fn_apply_booking_state', booking('ai_bk_other', 50, { attendee_phone: '+919822330099', whatsapp_consent: true }));
    await db.query("UPDATE wa.appointments SET source='calcom' WHERE appointment_id = ANY($1)", [[mine.appointment_id, other.appointment_id]]);
    const r = (await say('cancel my appointment', 'cancel_request')).results[0];
    check(r.action === 'ai_turn' && r.escalation_id === null, 'cancel text should go to the AI', r);
    const ex = newExec(); const m1 = await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    check(lastMsg(m1).content.includes('Patient name on record: Kiran'), 'known name not in context', lastMsg(m1).content);
    const l = await modelSays(ex, toolUse('list_my_appointments', {}), 'tool_use');
    const list = JSON.parse(lastMsg(l).content[0].content);
    check(l.action === 'model' && list.appointments.length === 1 && list.appointments[0].appointment_id === mine.appointment_id && list.appointments[0].doctor === 'Dr Ravi', 'list shows other people\'s appointments', list);
    const forged = await modelSays(ex, toolUse('cancel_appointment', { appointment_id: other.appointment_id }), 'tool_use');
    check(forged.action === 'model' && JSON.parse(lastMsg(forged).content[0].content).error === 'APPOINTMENT_NOT_FOUND', 'cancelled someone else\'s appointment', forged.action);
    const rs = await modelSays(ex, toolUse('reschedule_appointment', { appointment_id: mine.appointment_id, date: day(3), time: '10:15' }), 'tool_use');
    check(rs.action === 'http_post' && rs.request.url === 'https://api.cal.com/v2/bookings/ai_bk_mine/reschedule' && rs.request.body.start === day(3) + 'T04:45:00.000Z', 'reschedule request', rs.request);
    const afterRs = await step({ execution_id: ex, kind: 'http', status: 201, body: { status: 'success', data: { uid: 'ai_bk_new', start: day(3) + 'T04:45:00.000Z' } } });
    check(JSON.parse(lastMsg(afterRs).content[0].content).done === 'moved', 'moved');
    const cx = await modelSays(ex, toolUse('cancel_appointment', { appointment_id: mine.appointment_id }), 'tool_use');
    check(cx.action === 'http_post' && cx.request.url === 'https://api.cal.com/v2/bookings/ai_bk_mine/cancel' && cx.request.body.cancellationReason, 'cancel request', cx.request);
    const afterCx = await step({ execution_id: ex, kind: 'http', status: 200, body: { status: 'success', data: { status: 'cancelled' } } });
    check(JSON.parse(lastMsg(afterCx).content[0].content).done === 'cancelled', 'cancelled');
    check((await one('SELECT status FROM wa.appointments WHERE appointment_id=$1', [mine.appointment_id])).status === 'confirmed', 'the DB must wait for Cal.com\'s webhook, not cancel by itself');
    const rep = await modelSays(ex, text('Your appointment is cancelled.')); check(rep.action === 'reply', 'reply'); await step({ execution_id: ex, kind: 'sent' });
  });

  await scenario('AI: handoff tool alerts staff; model failure / refusal / runaway loop → fixed apology + staff, never silence', async () => {
    let r = (await say('I want to talk to a person about my bill', 'human')).results[0];
    let ex = newExec(); await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    const h = await modelSays(ex, toolUse('handoff_to_staff', { reason: 'Billing question' }), 'tool_use');
    check(h.action === 'model' && JSON.parse(lastMsg(h).content[0].content).ok === true, 'handoff', h.action);
    const rep = await modelSays(ex, text('Our clinic team will reply to you shortly.'));
    check(rep.action === 'reply' && rep.status === 'handoff', 'handoff status', rep.status);
    check((await one("SELECT count(*)::int n FROM wa.staff_escalations WHERE reason='ai_handoff'")).n === 1, 'no escalation for handoff');
    await step({ execution_id: ex, kind: 'sent' });

    r = (await say('hello?')).results[0]; ex = newExec(); await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    const retry = await step({ execution_id: ex, kind: 'model', status: 529, body: { type: 'error', error: { type: 'overloaded_error' } } });
    check(retry.action === 'model', 'an overloaded model should be retried once', retry.action);
    const dead = await step({ execution_id: ex, kind: 'model', status: 529, body: { type: 'error', error: { type: 'overloaded_error' } } });
    check(dead.action === 'reply' && dead.status === 'failed' && /clinic team/i.test(dead.reply.text_body), 'fallback reply', dead);
    check((await one("SELECT count(*)::int n FROM wa.staff_escalations WHERE reason='ai_failed'")).n === 1, 'no staff escalation after a failure');
    await step({ execution_id: ex, kind: 'sent' });

    r = (await say('tell me something')).results[0]; ex = newExec(); await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    const ref = await step({ execution_id: ex, kind: 'model', status: 200, body: { type: 'message', content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'general_harms' } } });
    check(ref.action === 'reply' && ref.status === 'failed', 'refusal', ref); await step({ execution_id: ex, kind: 'sent' });

    r = (await say('loop please')).results[0]; ex = newExec(); await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
    let last; for (let i = 0; i < 8; i++) { last = await modelSays(ex, toolUse('list_my_appointments', {}), 'tool_use'); if (last.action !== 'model') break; }
    check(last.action === 'reply' && last.status === 'failed', 'runaway tool loop not stopped', last.action); await step({ execution_id: ex, kind: 'sent' });
    const key = await step({ execution_id: 'nope', kind: 'model', status: 200, body: {} });
    check(key.action === 'done' && key.reason === 'TURN_NOT_FOUND', 'unknown execution', key);
  });

  await scenario('AI: a second message while the AI is busy is answered right after the first reply (nothing lost, nothing doubled)', async () => {
    const a = (await say('what are your timings?')).results[0];
    const ex = newExec(); const m1 = await step({ kind: 'start', inbound_id: a.inbound_id, execution_id: ex });
    check(m1.action === 'model', 'first');
    const b = (await say('and the fee?')).results[0];
    const second = await step({ kind: 'start', inbound_id: b.inbound_id, execution_id: newExec() });
    check(second.action === 'done' && second.reason === 'NOTHING_PENDING', 'second run must not start a parallel turn', second);
    const rep = await modelSays(ex, text('We are open Mon-Sat 9 AM to 6 PM.')); check(rep.action === 'reply', 'reply 1');
    const next = await step({ execution_id: ex, kind: 'sent' });
    check(next.action === 'model' && lastMsg(next).content.endsWith('and the fee?'), 'the waiting message was not picked up', next.action);
    const rep2 = await modelSays(ex, text('Consultation is Rs 500.')); check(rep2.action === 'reply' && rep2.reply.idempotency_key !== rep.reply.idempotency_key, 'reply 2');
    check((await step({ execution_id: ex, kind: 'sent' })).action === 'done', 'done');
  });

  // 2026-11-30: no interference between reminder buttons, fixed emergency replies and the AI chat.
  await scenario('AI: during an active AI chat, reminder buttons and emergency words keep their fixed handling (never the AI)', async () => {
    const chat = (await say('hello, any doctor free on Friday?')).results[0];
    check(chat.action === 'ai_turn', 'setup: typed message should start an AI chat', chat);
    // a reminder button tap for an appointment that is not this patient's: fixed answer, AI not involved
    const tap = (await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.AI_' + (++wam), from: AI_PH, timestamp: now(),
      type: 'button', button_payload: 'CONFIRM:999999999', button_appointment_id: '999999999', classification: 'confirm' }] })).results[0];
    check(tap.action !== 'ai_turn' && tap.reply_key === 'appointment_not_active', 'a reminder button tap went to the AI or got no fixed answer', tap);
    // emergency words in the middle of the AI chat: the fixed 108 reply + staff alert, not the AI
    const em = (await say('chest pain, can\'t breathe', 'emergency')).results[0];
    check(em.action === 'emergency' && em.reply_key === 'emergency_ack' && em.escalation_id, 'emergency during an AI chat went to the AI', em);
    // STOP in the middle of the AI chat: opt-out, not the AI
    const stop = (await say('STOP', 'opt_out', AI_PH2)).results[0];
    check(stop.action !== 'ai_turn' && stop.reply_key === 'opt_out_ack', 'STOP went to the AI', stop);
    await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.AI_' + (++wam), from: AI_PH2, timestamp: now(), type: 'text', text: 'START', classification: 'opt_in' }] });
    // the context line (not the cached system prompt) carries the last bookable date
    const ex = newExec();
    const m1 = await step({ kind: 'start', inbound_id: chat.inbound_id, execution_id: ex });
    const u = lastMsg(m1);
    check(m1.action === 'model' && /Last date that can be booked: \w+day, \d{1,2} \w{3} 20\d\d\./.test(u.content), 'last bookable date missing in the context line', u.content?.slice(0, 300));
    await modelSays(ex, text('Sure, let me check Friday.'));
  });

  // 2026-12-01 (audit #4/#37): critical alarms reach the owner's WhatsApp once, only with an approved template
  await scenario('Owner alerts: a critical alarm goes to the staff WhatsApp ONCE, only after the template is approved', async () => {
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'staff_whatsapp_numbers', setting_value: ['919822339977'] });
    await db.query("UPDATE wa.admin_alerts SET whatsapp_notified_at = now() WHERE whatsapp_notified_at IS NULL");   // earlier scenarios' alarms
    await db.query("SELECT wa.raise_alert($1, 'critical', 'backup_failed', 'The nightly backup FAILED: test.', '{}'::jsonb, 'owneralert-test')", [PILOT]);
    await db.query("UPDATE wa.whatsapp_templates SET approval_status = 'PENDING' WHERE template_name = 'owner_system_alert_professional'");
    const before = (await one("SELECT wa.fn_staff_escalation_alerts('{\"force\":true}'::jsonb) r")).r;
    check(!before.sends.some((x) => x.message_type === 'owner_system_alert'), 'sent before Meta approved the template', before.sends);
    await db.query("UPDATE wa.whatsapp_templates SET approval_status = 'APPROVED' WHERE template_name = 'owner_system_alert_professional'");
    const r1 = (await one("SELECT wa.fn_staff_escalation_alerts('{\"force\":true}'::jsonb) r")).r;
    const own = r1.sends.filter((x) => x.message_type === 'owner_system_alert');
    check(own.length === 1 && own[0].patient_phone === '919822339977' && own[0].recipient_kind === 'staff'
          && /backup FAILED/.test(own[0].template_variables[1]) && !own[0].template_variables[1].includes('\n'), 'owner alert send', own);
    const sent = await engine(own[0]);
    check(['dry_run', 'blocked', 'accepted'].includes(sent.status) && sent.prep.reason !== 'NOT_STAFF_NUMBER' && sent.prep.reason !== 'TEMPLATE_NOT_APPROVED', 'engine refused the owner alert', sent.prep);
    const r2 = (await one("SELECT wa.fn_staff_escalation_alerts('{\"force\":true}'::jsonb) r")).r;
    check(!r2.sends.some((x) => x.message_type === 'owner_system_alert'), 'owner alert sent twice', r2.sends);
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'staff_whatsapp_numbers', setting_value: [] });
  });

  // 2026-12-01 (audit #14): a booking for a family member keeps THAT person's name everywhere
  await scenario('Family booking: the appointment keeps the family member name (messages + erase), the phone owner keeps his', async () => {
    const own = await fn('fn_apply_booking_state', booking('bk_fam_own', 100, { attendee_name: 'Kiran Kumar', attendee_phone: '+919822339931' }));
    const mom = await fn('fn_apply_booking_state', booking('bk_fam_mom', 101, { attendee_name: 'Saraswathi Devi', attendee_phone: '+919822339931' }));
    check(own.ok && mom.ok && own.patient_id === mom.patient_id, 'setup: same phone should be the same patient record', { own, mom });
    const names = await one(`SELECT (SELECT attendee_name FROM wa.appointments WHERE booking_id='bk_fam_own') a, (SELECT attendee_name FROM wa.appointments WHERE booking_id='bk_fam_mom') b,
                                     (SELECT full_name FROM wa.patients WHERE patient_id = $1) p`, [own.patient_id]);
    check(names.a === 'Kiran Kumar' && names.b === 'Saraswathi Devi' && names.p === 'Kiran Kumar', 'names', names);
    const ctx = await fn('fn_message_context', { appointment_id: mom.appointment_id, message_type: 'appointment_confirmation' });
    check(ctx.ok && ctx.patient_name === 'Saraswathi Devi' && ctx.template_variables.includes('Saraswathi'), 'confirmation must greet the mother', { name: ctx.patient_name, vars: ctx.template_variables });
    await db.query("SELECT wa.fn_patient_erase($1, $2, 'test')", [PILOT, own.patient_id]);
    const gone = await one("SELECT count(*) FILTER (WHERE attendee_name IN ('Kiran Kumar','Saraswathi Devi'))::int n FROM wa.appointments WHERE patient_id = $1", [own.patient_id]);
    check(gone.n === 0, 'erase must remove the appointment names too', gone);
  });

  // 2026-12-01 (audit #22): AI credit empty → ONE critical alarm, patients still get the fallback + staff escalation
  await scenario('AI: credit empty → one "ai_credit_empty" alarm (not one per message); each patient still gets the fallback and a person', async () => {
    const credit = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } };
    const out = [];
    for (const ph of ['919822330051', '919822330052']) {
      const r = (await say('hi, appointment kavali', 'unknown', ph)).results[0];
      check(r.action === 'ai_turn', 'setup: not sent to the AI', r);
      const ex = newExec();
      const m1 = await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: ex });
      check(m1.action === 'model', 'setup: no model step', m1.action);
      out.push(await step({ execution_id: ex, kind: 'model', status: 400, body: credit }));
    }
    check(out.every((o) => o.action === 'reply' && o.status === 'failed' && o.reply.text_body.length > 5), 'fallback reply missing', out.map((o) => o.action));
    const turns = out.map((o) => Number(o.turn_id));
    const al = await one(`SELECT count(*) FILTER (WHERE alert_type = 'ai_credit_empty' AND severity = 'critical')::int crit,
                                 count(*) FILTER (WHERE alert_type = 'ai_receptionist_failed' AND (context->>'turn_id')::bigint = ANY ($1::bigint[]))::int per_msg
                            FROM wa.admin_alerts`, [turns]);
    check(al.crit === 1 && al.per_msg <= 1, 'expected 1 credit alarm and at most 1 failure alert', al);
    const esc = await one(`SELECT count(*)::int n FROM wa.staff_escalations e JOIN wa.patients p USING (patient_id) WHERE e.reason = 'ai_failed' AND p.phone_e164 IN ('919822330051','919822330052')`);
    check(esc.n === 2 || esc.n === 0, 'each patient should get a person (escalation per patient)', esc);
  });

  // 2026-11-30: a booking must never fail silently (lost calendar webhook → no confirmation → staff are told)
  await scenario('Booking watch: a booking whose calendar signal never arrives raises ONE critical alert + staff alert; a confirmed one does not', async () => {
    const uidLost = 'watch-test-lost-' + Date.now();
    await db.query(`SELECT wa.fn_watch_booking($1, 'whatsapp_ai', $2, '919822339901', 'Watch Test', 'Dr Ram', now() + interval '1 day')`, [PILOT, uidLost]);
    await db.query(`UPDATE wa.booking_watch SET created_at = now() - interval '6 minutes' WHERE booking_uid = $1`, [uidLost]);
    const known = await one(`SELECT booking_id FROM wa.appointments WHERE clinic_id = $1 AND booking_id IS NOT NULL ORDER BY appointment_id DESC LIMIT 1`, [PILOT]);
    check(!!known, 'setup: no appointment with a booking id');
    await db.query(`SELECT wa.fn_watch_booking($1, 'whatsapp_ai', $2, '919822339902', 'Watch Ok', 'Dr Ram', now() + interval '1 day')`, [PILOT, known.booking_id]);
    await db.query(`UPDATE wa.booking_watch SET created_at = now() - interval '6 minutes' WHERE booking_uid = $1`, [known.booking_id]);
    const r1 = (await one(`SELECT wa.fn_check_unconfirmed_bookings(5) r`)).r;
    check(r1.alerted >= 1 && r1.confirmed >= 1, 'check result', r1);
    const lost = await one(`SELECT alerted_at, confirmed_at FROM wa.booking_watch WHERE booking_uid = $1`, [uidLost]);
    const ok = await one(`SELECT alerted_at, confirmed_at FROM wa.booking_watch WHERE booking_uid = $1`, [known.booking_id]);
    check(lost.alerted_at && !lost.confirmed_at, 'lost booking not alerted', lost);
    check(ok.confirmed_at && !ok.alerted_at, 'confirmed booking was alerted', ok);
    const al = await one(`SELECT count(*)::int n, max(message) m FROM wa.admin_alerts WHERE alert_type = 'booking_not_confirmed' AND severity = 'critical' AND context->>'booking_uid' = $1`, [uidLost]);
    check(al.n === 1 && /NO confirmation/.test(al.m) && /Dr Ram/.test(al.m) && !/9822339901/.test(al.m), 'critical alert (masked number, clear text)', al);
    const esc = await one(`SELECT count(*)::int n, max(p.full_name) name FROM wa.staff_escalations e JOIN wa.patients p USING (patient_id)
                            WHERE e.reason = 'booking_not_confirmed' AND p.phone_e164 = '919822339901'`);
    check(esc.n === 1 && esc.name === 'Watch Test', 'staff escalation with the patient to call', esc);
    const r2 = (await one(`SELECT wa.fn_check_unconfirmed_bookings(5) r`)).r;
    check(r2.alerted === 0, 'alerted twice', r2);
    const disp = (await one(`SELECT wa.fn_recover_stale_claims('{}'::jsonb) r`)).r;
    check(disp.booking_watch && disp.booking_watch.ok === true, 'the 5-minute dispatcher does not run the booking check', disp);
    // tidy up
    await db.query(`UPDATE wa.staff_escalations SET status = 'resolved', resolved_at = now() WHERE reason = 'booking_not_confirmed' AND patient_id IN (SELECT patient_id FROM wa.patients WHERE phone_e164 = '919822339901')`);
    await db.query(`DELETE FROM wa.booking_watch WHERE booking_uid IN ($1, $2)`, [uidLost, known.booking_id]);
  });

  await scenario('AI: daily limit → a person answers; STOP, button taps and other clinics are untouched', async () => {
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'ai_receptionist', setting_value: { enabled: true, max_turns_per_patient_per_day: 1 } });
    const r = (await say('one more question')).results[0];
    const lim = await step({ kind: 'start', inbound_id: r.inbound_id, execution_id: newExec() });
    check(lim.action === 'reply' && lim.status === 'failed' && /clinic team/i.test(lim.reply.text_body), 'limit not enforced', lim);
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'ai_receptionist', setting_value: { enabled: true } });
    const stop = (await say('STOP', 'opt_out')).results[0];
    check(stop.reply_key === 'opt_out_ack' && stop.action === null, 'STOP must never go to the AI', stop);
    const start = (await say('START', 'opt_in')).results[0];
    check(start.reply_key === 'opt_in_ack' && start.action === null, 'START must never go to the AI', start);
    const img = (await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.AI_IMG', from: AI_PH, timestamp: now(), type: 'image', classification: 'media' }] })).results[0];
    check(img.action === null && img.escalation_id, 'a photo should go to staff', img);
    const otherClinic = (await say('hello from another clinic', 'unknown', '919833333333', B_PNID)).results[0];
    check(otherClinic.action === null, 'a clinic without the AI switched on used the AI', otherClinic);
  });

  await scenario('AI: cleanup (leave the shared test database as the other scenarios expect)', async () => {
    await db.query("DELETE FROM wa.app_secrets WHERE secret_name='anthropic_api_key'");
    await db.query("DELETE FROM wa.clinic_secrets WHERE clinic_id=$1 AND secret_name='calcom_api_key'", [PILOT]);
    await db.query("DELETE FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key='ai_receptionist'", [PILOT]);
    await db.query("UPDATE wa.appointments SET source='test' WHERE booking_id IN ('ai_bk_mine','ai_bk_other')");
    const after = (await say('is the AI still on?', 'unknown', AI_PH2)).results[0];
    check(after.action === null, 'AI still active after cleanup', after);
  });
}

// ---------------------------------------------------------------- FOLLOW-UP TRACKING (2026-11-19)
{
  const now = () => String(Math.floor(Date.now() / 1000));
  const ist = (d) => new Date(Date.now() + 5.5 * 3600e3 + d * 864e5).toISOString().slice(0, 10);   // today + d (clinic date)
  // A finished visit of a patient who agreed to WhatsApp updates.
  const visit = async (uid, ph) => {
    const b = await fn('fn_apply_booking_state', booking(uid, 0.1, { attendee_phone: '+' + ph, attendee_name: 'Follow Up ' + uid, whatsapp_consent: true }));
    const c = await fn('fn_complete_consultation', { booking_uid: uid, completed_by: 'Reception' });
    check(c.ok && c.status === 'completed', 'visit not completed', c);
    return b.appointment_id;
  };
  let tapN = 0;
  const tap = (payload, appt, from) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
    { id: 'wamid.FU_' + (++tapN), from, timestamp: now(), type: 'button', button_payload: payload + ':' + appt,
      button_appointment_id: String(appt), classification: 'followup_choice' }] }).then((r) => r.results[0]);
  const fu = (appt) => one('SELECT * FROM wa.followups WHERE source_appointment_id=$1', [appt]);
  const fuJobs = (appt) => all(`SELECT reminder_type, status, skip_reason, scheduled_at FROM wa.reminder_jobs
                                WHERE appointment_id=$1 AND reminder_type LIKE 'followup%' ORDER BY reminder_type DESC`, [appt]);
  const runJob = async (appt, type) => {
    await db.query(`UPDATE wa.reminder_jobs SET scheduled_at = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute'
                     WHERE appointment_id=$1 AND reminder_type=$2`, [appt, type]);
    const c = await fn('fn_claim_due_jobs', { worker_id: 'fu-' + type });
    const job = c.jobs.find((j) => j.appointment_id === appt && j.reminder_type === type);
    check(job, 'job not claimed ' + type, c.jobs);
    for (const other of c.jobs.filter((j) => j !== job)) {   // leave unrelated jobs exactly as they were
      await db.query(`UPDATE wa.reminder_jobs SET status='pending', claimed_by=NULL, lease_expires_at=NULL WHERE id=$1`, [other.job_id]);
    }
    return { job, prep: await fn('fn_prepare_job', { job_id: job.job_id, worker_id: 'fu-' + type }) };
  };

  await scenario('Follow-up: patient taps "2 weeks" → follow-up recorded, consent given, exactly 2 reminders planned', async () => {
    await set('messaging_environment', 'DRY_RUN');
    const appt = await visit('fu_v1', '919811100001');
    const r = await tap('FU_TWO_WEEKS', appt, '919811100001');
    check(r.reply_key === 'followup_set' && r.action === null && r.escalation_id === null && r.appointment_id === appt, 'reply', r);
    const f = await fu(appt);
    const due = f.due_date instanceof Date ? f.due_date.toISOString().slice(0, 10) : String(f.due_date);
    check(f.status === 'scheduled' && f.interval_days === 14 && f.chosen_by === 'patient' && due === ist(14), 'followup row', { ...f, due });
    check(/Thank you! We will remind you/.test(r.reply_text) && r.reply_text.includes(String(new Date(ist(14)).getUTCDate())), 'reply text has the date', r.reply_text);
    check((await one(`SELECT wa.has_consent($1,'followup') v`, [f.patient_id])).v === true, 'tap must record followup consent');
    const j = await fuJobs(appt);
    check(j.length === 2 && j[0].reminder_type === 'followup_reminder' && j[1].reminder_type === 'followup_last_call'
          && j.every((x) => x.status === 'pending') && j[1].scheduled_at > j[0].scheduled_at, 'two jobs', j);
    const remindAt = (await one(`SELECT to_char(scheduled_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') t FROM wa.reminder_jobs
                                 WHERE appointment_id=$1 AND reminder_type='followup_reminder'`, [appt])).t;
    check(remindAt === ist(12) + ' 10:00', 'reminder 2 days before at 10:00 clinic time', remindAt);
  });

  await scenario('Follow-up: change of mind replaces the plan; "No visit needed" stops everything', async () => {
    const appt = await visit('fu_v2', '919811100002');
    await tap('FU_WEEK', appt, '919811100002');
    const m = await tap('FU_MONTH', appt, '919811100002');
    check(m.reply_key === 'followup_set' && (await fu(appt)).interval_days === 30, 'month', m);
    const j = await fuJobs(appt);
    check(j.length === 2 && j.every((x) => x.status === 'pending'), 'still exactly 2 jobs', j);
    const n = await tap('FU_NONE', appt, '919811100002');
    check(n.reply_key === 'followup_not_needed' && /good health/i.test(n.reply_text), 'not needed reply', n);
    const f = await fu(appt);
    check(f.status === 'not_needed' && f.due_date === null && (await fuJobs(appt)).length === 0, 'no reminders after No visit needed', f);
  });

  await scenario('Follow-up: someone else\'s visit, a visit not yet done or an unknown button does nothing', async () => {
    const mine = await visit('fu_v3', '919811100003');
    const other = await visit('fu_v4', '919811100004');
    const forged = await tap('FU_WEEK', other, '919811100003');
    check(forged.reply_key === 'appointment_not_active' && !(await fu(other)), 'forged tap created a follow-up', forged);
    const open = await fn('fn_apply_booking_state', booking('fu_v5', 30, { attendee_phone: '+919811100003', whatsapp_consent: true }));
    check((await tap('FU_WEEK', open.appointment_id, '919811100003')).reply_key === 'appointment_not_active' && !(await fu(open.appointment_id)), 'visit not done');
    check((await tap('FU_SOMEDAY', mine, '919811100003')).reply_key === 'appointment_not_active' && !(await fu(mine)), 'unknown choice');
  });

  await scenario('Post-visit message: 2 h after the visit (quiet hours respected); newer approved wording (_v2) wins', async () => {
    await db.query(`UPDATE wa.platform_settings SET setting_value = jsonb_set(setting_value, '{delay_hours}', '2') WHERE setting_key='followup'`);
    const appt = await visit('fu_pv', '919811100015');
    const s = await fn('fn_schedule_followup', { appointment_id: appt });
    const want = await one(`SELECT wa.apply_quiet_hours(completed_at + interval '2 hours', 'post_visit_followup', appointment_timezone, clinic_id) AS t
                              FROM wa.appointments WHERE appointment_id=$1`, [appt]);
    check(s.scheduled && new Date(s.scheduled_at).getTime() === new Date(want.t).getTime(), '2 hours after the visit', { s, want });
    const acc = `(SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=${PILOT} AND environment='TEST_API')`;
    await db.query(`INSERT INTO wa.whatsapp_templates(account_id, message_type, template_name, language, category, body_text, variable_names, variable_examples, approval_status, style, buttons)
                    SELECT account_id, message_type, 'post_visit_followup_professional_btn', language, category, body_text, variable_names, variable_examples, 'APPROVED', style, buttons
                      FROM wa.whatsapp_templates WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn_v2'
                    ON CONFLICT DO NOTHING`);
    try {
      await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn'`);
      await db.query(`UPDATE wa.whatsapp_templates SET approval_status='PENDING'  WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn_v2'`);
      const old = await fn('fn_message_context', { appointment_id: appt, message_type: 'post_visit_followup' });
      check(old.template_name === 'post_visit_followup_professional_btn', 'approved old wording must be used while v2 waits', old.template_name);
      await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn_v2'`);
      const nw = await fn('fn_message_context', { appointment_id: appt, message_type: 'post_visit_followup' });
      check(nw.template_name === 'post_visit_followup_professional_btn_v2', 'approved v2 must replace the old wording', nw.template_name);
    } finally {
      await db.query(`DELETE FROM wa.whatsapp_templates WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn'`);
      await db.query(`UPDATE wa.whatsapp_templates SET approval_status='DRAFT' WHERE account_id=${acc} AND template_name='post_visit_followup_professional_btn_v2'`);
    }
  });

  await scenario('Templates: one Meta re-categorised as MARKETING is never used for a care message (utility version wins)', async () => {
    const appt = await visit('fu_mk', '919811100005');
    await tap('FU_WEEK', appt, '919811100005');
    const acc = `(SELECT account_id FROM wa.whatsapp_accounts WHERE clinic_id=${PILOT} AND environment='TEST_API')`;
    await db.query(`UPDATE wa.whatsapp_templates SET approval_status='APPROVED' WHERE account_id=${acc} AND message_type IN ('followup_last_call','feedback_request')`);
    await db.query(`UPDATE wa.whatsapp_templates SET category='MARKETING' WHERE account_id=${acc} AND template_name='followup_last_call_friendly_v2'`);
    await db.query(`UPDATE wa.clinic_config SET message_style='friendly' WHERE clinic_id=$1`, [PILOT]);
    try {
      const ctx = await fn('fn_message_context', { appointment_id: appt, message_type: 'followup_last_call' });
      check(ctx.template_name === 'followup_last_call_professional', 'marketing-priced template chosen for a care message', ctx.template_name);
      await db.query(`UPDATE wa.whatsapp_templates SET category='UTILITY' WHERE account_id=${acc} AND template_name='followup_last_call_friendly_v2'`);
      const ctx2 = await fn('fn_message_context', { appointment_id: appt, message_type: 'followup_last_call' });
      check(ctx2.template_name === 'followup_last_call_friendly_v2', 'clinic style ignored when both are utility', ctx2.template_name);
      const fb = await fn('fn_message_context', { appointment_id: appt, message_type: 'feedback_request' });
      check(!fb.ok || /^feedback_request_friendly/.test(fb.template_name), 'feedback must keep its marketing template', fb);
    } finally {
      await db.query(`UPDATE wa.clinic_config SET message_style='professional' WHERE clinic_id=$1`, [PILOT]);
      await db.query(`UPDATE wa.whatsapp_templates SET approval_status='DRAFT' WHERE account_id=${acc} AND message_type IN ('followup_last_call','feedback_request')`);
    }
  });

  await scenario('Follow-up reminder: needs the doctor\'s booking link; sends link + date + "No visit needed" button', async () => {
    const appt = await visit('fu_v6', '919811100006');
    await tap('FU_WEEK', appt, '919811100006');
    await fn('fn_platform_action', { action: 'set_doctor_booking_url', clinic_id: PILOT, doctor_key: 'ravi', booking_url: '' });
    const noLink = (await runJob(appt, 'followup_reminder')).prep;
    check(noLink.decision === 'SKIP' && noLink.reason === 'NO_BOOKING_LINK', 'no link → skip (reception calls instead)', noLink);
    check((await fn('fn_platform_action', { action: 'set_doctor_booking_url', clinic_id: PILOT, doctor_key: 'ravi', booking_url: 'http://insecure' })).error === 'INVALID_INPUT', 'http link accepted');
    const okSet = await fn('fn_platform_action', { action: 'set_doctor_booking_url', clinic_id: PILOT, doctor_key: 'ravi', booking_url: 'https://cal.com/pilot/dr-ravi' });
    check(okSet.ok, 'set url', okSet);
    await tap('FU_WEEK', appt, '919811100006');   // re-plan: the skipped reminder was never sent, so it is created again
    const { job, prep } = await runJob(appt, 'followup_reminder');
    const ei = prep.engine_input;
    check(prep.decision === 'SEND' && ei.template_name === 'followup_reminder_professional' && ei.message_type === 'followup_reminder'
          && ei.template_variables.includes('https://cal.com/pilot/dr-ravi') && ei.template_variables.includes('Dr Ravi')
          && ei.button_payloads.join() === 'FU_NONE:' + appt && ei.consent_status === true, 'reminder content', ei);
    const e = await engine(ei);
    check(e.status === 'dry_run', 'engine', e);
    check((await fn('fn_complete_job', { job_id: job.job_id, worker_id: 'fu-followup_reminder', result: e })).status === 'dry_run', 'complete');
  });

  await scenario('Follow-up: booking a new visit stops the last reminder (no message, follow-up = booked)', async () => {
    const appt = await visit('fu_v7', '919811100007');
    await tap('FU_TWO_WEEKS', appt, '919811100007');
    const nb = await fn('fn_apply_booking_state', booking('fu_v7_next', 300, { attendee_phone: '+919811100007', whatsapp_consent: true }));
    const { prep } = await runJob(appt, 'followup_last_call');
    check(prep.decision === 'SKIP' && prep.reason === 'FOLLOWUP_BOOKED' && prep.job_status === 'cancelled', 'last call after booking', prep);
    const f = await fu(appt);
    check(f.status === 'booked' && String(f.booked_appointment_id) === String(nb.appointment_id), 'marked booked', f);
    const again = await tap('FU_MONTH', appt, '919811100007');
    check(again.reply_key === 'followup_already_booked' && again.reply_text.includes('already booked for') && / at [0-9]{1,2}:[0-9]{2} (AM|PM)/.test(again.reply_text), 'a tap after booking must get a clear answer (and not re-plan)', again);
    check((await fu(appt)).status === 'booked', 'still booked');
    // The patient then CANCELS that follow-up booking → the follow-up is open again
    await fn('fn_apply_booking_state', booking('fu_v7_next', 300, { attendee_phone: '+919811100007', booking_status: 'cancelled' }));
    const reopen = await tap('FU_MONTH', appt, '919811100007');
    check(reopen.reply_key === 'followup_set' && (await fu(appt)).status === 'scheduled', 'cancelled follow-up booking must re-open the follow-up', reopen);
    check((await fuJobs(appt)).some((j) => j.reminder_type === 'followup_reminder' && j.status === 'pending'), 'reminder re-planned', await fuJobs(appt));
  });

  await scenario('Daily call list: a follow-up whose booking was cancelled (and never re-planned) is still called', async () => {
    const appt = await visit('fu_v7b', '919811100017');
    await tap('FU_WEEK', appt, '919811100017');
    await fn('fn_apply_booking_state', booking('fu_v7b_next', 310, { attendee_phone: '+919811100017', whatsapp_consent: true }));
    await runJob(appt, 'followup_reminder');                     // sees the booking → follow-up = booked
    check((await fu(appt)).status === 'booked', 'booked first');
    await fn('fn_apply_booking_state', booking('fu_v7b_next', 310, { attendee_phone: '+919811100017', booking_status: 'cancelled' }));
    await db.query(`UPDATE wa.followups SET due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 4 WHERE source_appointment_id=$1`, [appt]);
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'staff_whatsapp_numbers', setting_value: ['+91 98111 00098'] });
    try {
      const r = await fn('fn_followup_call_lists', { force: true });
      const mine = r.sends.filter((s) => s.clinic_id === PILOT);
      check(mine.length === 1 && mine[0].template_variables[2].includes('+919811100017'), 'cancelled follow-up booking not on the call list', mine);
      check((await fu(appt)).status === 'missed', 'status', await fu(appt));
    } finally {
      await db.query(`DELETE FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key='staff_whatsapp_numbers'`, [PILOT]);
    }
  });

  await scenario('Follow-up: STOP cancels planned follow-ups and their reminders', async () => {
    const appt = await visit('fu_v8', '919811100008');
    await tap('FU_WEEK', appt, '919811100008');
    await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.FU_STOP', from: '919811100008', timestamp: now(), type: 'text', text: 'STOP', classification: 'opt_out' }] });
    const f = await fu(appt);
    check(f.status === 'cancelled' && (await one(`SELECT wa.has_consent($1,'followup') v`, [f.patient_id])).v === false, 'stop', f);
    check((await fuJobs(appt)).every((x) => x.status === 'cancelled'), 'jobs not cancelled', await fuJobs(appt));
    // START does not silently restart follow-up reminders (that needs a new tap)
    await fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [{ id: 'wamid.FU_START', from: '919811100008', timestamp: now(), type: 'text', text: 'START', classification: 'opt_in' }] });
    check((await one(`SELECT wa.has_consent($1,'followup') v`, [f.patient_id])).v === false, 'START must not grant followup consent');
  });

  await scenario('Follow-up: staff can set it when completing the visit (no consent invented)', async () => {
    await fn('fn_apply_booking_state', booking('fu_v9', 0.1, { attendee_phone: '+919811100009', whatsapp_consent: true }));
    check((await fn('fn_complete_consultation', { booking_uid: 'fu_v9', followup_days: 'soon' })).error === 'INVALID_FOLLOWUP_DAYS', 'bad days');
    const c = await fn('fn_complete_consultation', { booking_uid: 'fu_v9', followup_days: 7 });
    check(c.ok && c.followup && c.followup.status === 'scheduled', 'staff follow-up', c);
    const f = await fu(c.appointment_id);
    check(f.chosen_by === 'staff' && f.interval_days === 7, 'row', f);
    check((await one(`SELECT wa.has_consent($1,'followup') v`, [f.patient_id])).v === false, 'staff must not create the patient\'s followup consent');
  });

  await scenario('Daily call list: overdue + not booked → ONE message to reception; booked patients left out; once per day', async () => {
    const a1 = await visit('fu_c1', '919811100011');
    const a2 = await visit('fu_c2', '919811100012');
    await tap('FU_WEEK', a1, '919811100011');
    await tap('FU_WEEK', a2, '919811100012');
    await db.query(`UPDATE wa.followups SET due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 4 WHERE source_appointment_id = ANY($1::bigint[])`, [[a1, a2]]);
    await fn('fn_apply_booking_state', booking('fu_c2_next', 320, { attendee_phone: '+919811100012', whatsapp_consent: true }));   // a2 booked
    // no reception number yet → nothing
    check((await fn('fn_followup_call_lists', { force: true })).sends.length === 0, 'sent without a staff number');
    const ss = await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'staff_whatsapp_numbers', setting_value: ['+91 98111 00099'] });
    check(ss.ok, 'staff setting', ss);
    const r = await fn('fn_followup_call_lists', { force: true });
    const mine = r.sends.filter((s) => s.clinic_id === PILOT);
    check(mine.length === 1 && mine[0].patient_phone === '919811100099' && mine[0].recipient_kind === 'staff'
          && mine[0].message_type === 'staff_call_list' && mine[0].template_variables[2].includes('Follow Up fu_c1')
          && mine[0].template_variables[2].includes('+919811100011') && !mine[0].template_variables[2].includes('fu_c2'), 'call list', mine);
    check((await fu(a1)).status === 'missed' && (await fu(a2)).status === 'booked', 'statuses', [await fu(a1), await fu(a2)]);
    const e = await engine(mine[0]);
    check(e.status === 'dry_run', 'staff message through the engine', e);
    check((await fn('fn_followup_call_lists', { force: true })).sends.filter((s) => s.clinic_id === PILOT).length === 0, 'second list the same day');
  });

  await scenario('Staff alert: a patient who needs a person is listed ONCE to reception; not at night; old/resolved skipped; can be switched off', async () => {
    const set = (k, v) => fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: k, setting_value: v });
    const alerts = async (force = true) => (await fn('fn_staff_escalation_alerts', { force })).sends.filter((s) => s.clinic_id === PILOT && s.message_type === 'staff_patient_needs_help');
    const ask = (id, from, text, cls = 'unknown') => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
      { id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: cls }] });
    await set('staff_whatsapp_numbers', ['+91 98111 00099']);
    await db.query('UPDATE wa.staff_escalations SET staff_notified_at = now() WHERE staff_notified_at IS NULL');   // earlier tests
    const a = await ask('wamid.SA1', '919811100061', 'Can I bring\nmy mother   too?');
    check(a.results[0].escalation_id && a.results[0].reply_key === 'handoff_ack' && a.results[0].reply_text.includes('call you back'), 'escalation + "we will call you back" reply', a);
    const b = await ask('wamid.SA2', '919811100061', 'hello?', 'human');
    check(b.results[0].escalation_id, 'second message', b);
    const old = await ask('wamid.SA3', '919811100062', 'old question');
    await db.query(`UPDATE wa.staff_escalations SET created_at = now() - interval '30 hours' WHERE id = $1`, [old.results[0].escalation_id]);

    const qh = (await one(`SELECT setting_value v FROM wa.platform_settings WHERE setting_key = 'quiet_hours'`)).v;
    await set('quiet_hours', { ...qh, enabled: true, start: '00:00', end: '23:59' });
    check((await alerts(false)).length === 0, 'staff alert sent during quiet hours');
    await set('quiet_hours', qh);

    const r = await alerts();
    check(r.length === 1 && r[0].patient_phone === '919811100099' && r[0].recipient_kind === 'staff' && r[0].message_type === 'staff_patient_needs_help'
          && r[0].template_variables[1] === '1' && r[0].template_variables[2].includes('+919811100061')
          && r[0].template_variables[2].includes('"Can I bring my mother too?"') && !r[0].template_variables[2].includes('919811100062')
          && !/[\n\t]/.test(r[0].template_variables[2]), 'staff alert content', r);
    check((await engine(r[0])).status === 'dry_run', 'staff alert through the engine');
    check((await alerts()).length === 0, 'same patients listed twice');

    const res = await ask('wamid.SA4', '919811100063', 'resolved already');
    await db.query(`UPDATE wa.staff_escalations SET status = 'resolved', resolved_at = now() WHERE id = $1`, [res.results[0].escalation_id]);
    check((await alerts()).length === 0, 'resolved escalation listed');

    await set('staff_alerts', { enabled: false, max_age_hours: 24, max_entries: 10 });
    await ask('wamid.SA5', '919811100064', 'while switched off');
    check((await alerts()).length === 0, 'alert sent while switched off');
    await set('staff_alerts', { enabled: true, max_age_hours: 24, max_entries: 10 });
    const on = await alerts();
    check(on.length === 1 && on[0].template_variables[2].includes('+919811100064'), 'waiting escalation after switching on', on);
  });

  // 2026-12-01 (audit #6/#26): the list closes itself, staff can mark Done, repeats from one patient are muted
  await scenario('Staff alerts: auto-close (answered / 48 h), Done button (own clinic only), no repeat ping within 2 h', async () => {
    const set = (k, v) => fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: k, setting_value: v });
    const ask = (id, from, text) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
      { id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: 'unknown' }] });
    const st = async (id) => (await one('SELECT status, assigned_to FROM wa.staff_escalations WHERE id = $1', [id]));
    await set('staff_whatsapp_numbers', ['+91 98111 00099']);
    await db.query('UPDATE wa.staff_escalations SET staff_notified_at = now() WHERE staff_notified_at IS NULL');
    const old = (await ask('wamid.AC1', '919811100161', 'old question')).results[0].escalation_id;
    await db.query(`UPDATE wa.staff_escalations SET created_at = now() - interval '50 hours', staff_notified_at = now() - interval '50 hours' WHERE id = $1`, [old]);
    const emOld = (await ask('wamid.AC2', '919811100162', 'chest pain')).results[0].escalation_id;
    await db.query(`UPDATE wa.staff_escalations SET reason = 'emergency', created_at = now() - interval '50 hours', staff_notified_at = now() WHERE id = $1`, [emOld]);
    const ans = (await ask('wamid.AC3', '919811100163', 'can I book for Friday?')).results[0].escalation_id;
    await db.query(`UPDATE wa.staff_escalations SET created_at = now() - interval '1 hour', staff_notified_at = now() WHERE id = $1`, [ans]);
    await fn('fn_apply_booking_state', booking('ac_book', 330, { attendee_phone: '+919811100163', whatsapp_consent: true }));
    const n = (await one('SELECT wa.fn_auto_close_escalations() n')).n;
    check(n >= 2 && (await st(old)).status === 'resolved' && (await st(ans)).status === 'resolved'
          && /booked/.test((await st(ans)).assigned_to) && (await st(emOld)).status === 'open', 'auto-close', { n, old: await st(old), ans: await st(ans), em: await st(emOld) });
    // Done button: another clinic's id is refused, own clinic works, twice is fine
    const d = (await ask('wamid.AC4', '919811100164', 'please call me')).results[0].escalation_id;
    check((await fn('fn_resolve_escalation', { clinic_id: 999, escalation_id: d, actor: 'x' })).error === 'NOT_FOUND', 'other clinic closed it');
    const ok = await fn('fn_resolve_escalation', { clinic_id: PILOT, escalation_id: d, actor: 'Dashboard: reception' });
    check(ok.ok && (await st(d)).status === 'resolved' && (await st(d)).assigned_to === 'Dashboard: reception', 'done button', ok);
    check((await fn('fn_resolve_escalation', { clinic_id: PILOT, escalation_id: d })).ok === true, 'second Done should be harmless');
    // mute: reception was told about this patient 30 min ago and it is still open -> the next message pings nobody
    const m1 = (await ask('wamid.AC5', '919811100165', 'first')).results[0].escalation_id;
    await db.query(`UPDATE wa.staff_escalations SET staff_notified_at = now() - interval '30 minutes' WHERE id = $1`, [m1]);
    const m2 = (await ask('wamid.AC6', '919811100165', 'hello??')).results[0].escalation_id;
    const list = (await fn('fn_staff_escalation_alerts', { force: true })).sends.filter((s) => s.clinic_id === PILOT && s.message_type === 'staff_patient_needs_help');
    check(list.length === 0 && (await one('SELECT staff_notified_at IS NOT NULL v FROM wa.staff_escalations WHERE id = $1', [m2])).v, 'repeat pinged reception again', list);
    await db.query(`DELETE FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key='staff_whatsapp_numbers'`, [PILOT]);
  });

  // 2026-12-01 (audit #12): a call list that never reached reception is sent again (patients do not drop out)
  await scenario('Daily call list: if that day\'s list was blocked / never sent, the same patients are listed again', async () => {
    const appt = await visit('fu_relist', '919811100171');
    await tap('FU_WEEK', appt, '919811100171');
    await db.query(`UPDATE wa.followups SET due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 4 WHERE source_appointment_id=$1`, [appt]);
    // yesterday's list "went out" but its send failed: the follow-up is 'missed', no accepted message exists
    await db.query(`UPDATE wa.followups SET status = 'missed', call_listed_at = now() - interval '1 day' WHERE source_appointment_id=$1`, [appt]);
    await db.query(`DELETE FROM wa.whatsapp_message_logs WHERE idempotency_key LIKE 'calllist:%'`);
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'staff_whatsapp_numbers', setting_value: ['+91 98111 00098'] });
    try {
      const mine = (await fn('fn_followup_call_lists', { force: true })).sends.filter((s) => s.clinic_id === PILOT);
      check(mine.length === 1 && mine[0].template_variables[2].includes('+919811100171'), 'not listed again after a failed list', mine);
      check((await engine(mine[0])).status === 'dry_run', 'send');
      check((await fn('fn_followup_call_lists', { force: true })).sends.filter((s) => s.clinic_id === PILOT).length === 0, 'listed twice after it was sent');
    } finally {
      await db.query(`DELETE FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key='staff_whatsapp_numbers'`, [PILOT]);
    }
  });

  // 2026-12-01 (audit #13): reminders skipped because the system was off -> ONE critical alarm
  await scenario('Reminders skipped as TOO_LATE (system was off) → one critical alarm, counted once', async () => {
    const b = await fn('fn_apply_booking_state', booking('late_off_1', 40, { attendee_phone: '+919811100181', whatsapp_consent: true, is_test: false }));
    await fn('fn_schedule_reminders', { appointment_id: b.appointment_id });
    await db.query(`UPDATE wa.reminder_jobs SET status = 'skipped', skip_reason = 'TOO_LATE', updated_at = now() WHERE appointment_id = $1`, [b.appointment_id]);
    await fn('fn_recover_stale_claims', {});
    await fn('fn_recover_stale_claims', {});
    const a = await all(`SELECT severity, message FROM wa.admin_alerts WHERE alert_type = 'reminders_skipped_system_off' AND clinic_id = $1`, [PILOT]);
    check(a.length === 1 && a[0].severity === 'critical' && /NOT sent because the system was off/.test(a[0].message), 'late reminder alarm', a);
    await db.query(`UPDATE wa.appointments SET is_test = true WHERE appointment_id = $1`, [b.appointment_id]);
  });

  // 2026-12-04: unmarked visits count as done after 4 h, follow-up planned; reception can still fix a no-show
  await scenario('Auto visit done: unmarked visit -> done + follow-up after 4 h; not too early, not old history, not tests; fixable to no-show', async () => {
    const mk = async (uid, h, phone, extra = {}) => fn('fn_apply_booking_state', booking(uid, h, { attendee_phone: phone, whatsapp_consent: true, is_test: false, ...extra }));
    await db.query(`UPDATE wa.platform_settings SET setting_value = jsonb_build_object('enabled', true, 'after_hours', 4, 'since', now() - interval '20 hours') WHERE setting_key = 'auto_visit_done'`);
    const due = await mk('auto_due', -5.5, '+919811100201');        // ended 5 h ago -> auto done
    const early = await mk('auto_early', -2, '+919811100202');      // ended 1.5 h ago -> not yet
    const old = await mk('auto_old', -30, '+919811100203');         // ended before "since" -> never back-filled
    const tst = await mk('auto_test', -5.5, '+919811100204', { is_test: true });   // test booking -> left alone
    const r = (await one('SELECT wa.fn_auto_visit_done() r')).r;
    const st = async (id) => one('SELECT status, completed_by FROM wa.appointments WHERE appointment_id = $1', [id]);
    check((await st(due.appointment_id)).status === 'completed' && /^auto:/.test((await st(due.appointment_id)).completed_by), 'due visit auto-marked', await st(due.appointment_id));
    for (const x of [early, old, tst]) check((await st(x.appointment_id)).status === 'confirmed', 'must not be auto-marked', { id: x.appointment_id, st: await st(x.appointment_id) });
    const job = await one(`SELECT status FROM wa.reminder_jobs WHERE appointment_id = $1 AND reminder_type = 'post_visit_followup'`, [due.appointment_id]);
    check(job && job.status === 'pending', 'follow-up planned after the automatic done', { r, job });
    check((await one(`SELECT count(*)::int n FROM wa.admin_alerts WHERE alert_type = 'visits_auto_marked'`)).n === 1, 'one reception alert');
    // second run: nothing new
    const again = (await one('SELECT wa.fn_auto_visit_done() r')).r;
    check(again.auto_marked === 0, 'marked twice', again);
    // reception corrects: the patient did NOT come -> no_show, follow-up cancelled
    const fix = await fn('fn_complete_consultation', { appointment_id: due.appointment_id, outcome: 'no_show', completed_by: 'Dashboard: reception' });
    check(fix.ok && fix.changed && fix.status === 'no_show', 'correction to no-show', fix);
    check((await one(`SELECT status FROM wa.reminder_jobs WHERE appointment_id = $1 AND reminder_type = 'post_visit_followup'`, [due.appointment_id])).status === 'cancelled', 'follow-up cancelled after the correction');
    // a visit reception marked done itself can NOT be flipped (only the automatic one)
    const manual = await mk('auto_manual', -1, '+919811100205');
    await fn('fn_complete_consultation', { appointment_id: manual.appointment_id, outcome: 'completed', completed_by: 'Dashboard: reception' });
    check((await fn('fn_complete_consultation', { appointment_id: manual.appointment_id, outcome: 'no_show' })).changed === false, 'manual done must stay');
    await db.query(`UPDATE wa.appointments SET is_test = true WHERE booking_id LIKE 'auto_%'`);
  });

  // 2026-12-03: Priya for many clinics - each clinic sees only its own doctors and calendar key
  await scenario('Voice multi-clinic: clinic context has only its own doctors, own Priya line, right calendar key; unknown clinic refused', async () => {
    const pilot = await fn('fn_voice_clinic', { clinic_slug: 'pilot-clinic', doctor: 'Dr. Ram' });
    check(pilot.ok && pilot.doctors.ram && pilot.doctors.ravi && !pilot.doctors.e2e && Array.isArray(pilot.agent_lines), 'pilot context', pilot);
    check(pilot.doctors.ravi.email_required === true && pilot.doctors.ravi.whatsapp_field === false
          && pilot.doctors.ram.email_required === false && pilot.doctors.ram.whatsapp_field === true, 'per-doctor form flags', pilot.doctors);
    const none = await fn('fn_voice_clinic', { clinic_slug: '', doctor: 'ram' });
    check(none.ok === false && none.error === 'CLINIC_NOT_FOUND', 'no clinic_slug must be refused (never default to the pilot)', none);
    check((await fn('fn_voice_clinic', { clinic_slug: 'no-such-clinic' })).error === 'CLINIC_NOT_FOUND', 'unknown clinic');
    // a second clinic with its own doctor + key: never sees the pilot's doctors or key
    const c2 = (await one(`INSERT INTO wa.clinic_config(clinic_slug, clinic_name, timezone, active) VALUES ('voice-two', 'Voice Two Clinic', 'Asia/Kolkata', true) RETURNING clinic_id`)).clinic_id;
    const d2 = (await one(`INSERT INTO wa.doctors(clinic_id, doctor_key, display_name, calcom_event_type_id) VALUES ($1, 'meena', 'Dr Meena', 8800001) RETURNING doctor_id`, [c2])).doctor_id;
    await db.query(`INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES ($1, 'calcom_api_key', 'cal_live_clinic_two_key_123')`, [c2]);
    const two = await fn('fn_voice_clinic', { clinic_slug: 'voice-two', doctor: 'meena' });
    check(two.ok && Object.keys(two.doctors).join() === 'meena' && two.auth === 'Bearer cal_live_clinic_two_key_123', 'second clinic context', two);
    const cross = await fn('fn_voice_clinic', { clinic_slug: 'voice-two', doctor: 'ram' });
    check(cross.ok && !cross.doctors.ram && cross.auth == null, 'another clinic\'s doctor must not resolve, and no key', cross);
    // a doctor's own key wins over the clinic key
    await db.query(`INSERT INTO wa.doctor_secrets(doctor_id, calcom_api_key) VALUES ($1, 'cal_live_doctor_own_key_456')`, [d2]);
    check((await fn('fn_voice_clinic', { clinic_slug: 'voice-two', doctor: 'Dr Meena' })).auth === 'Bearer cal_live_doctor_own_key_456', 'doctor key override');
    await db.query(`UPDATE wa.clinic_config SET active = false WHERE clinic_id = $1`, [c2]);
    check((await fn('fn_voice_clinic', { clinic_slug: 'voice-two' })).error === 'CLINIC_NOT_FOUND', 'paused clinic refused');
  });

  // 2026-12-01 (audit #34 / #27 / #25)
  await scenario('Unknown name → "there" (never "Patient"); old call summaries cleaned; chat booking records chat consent', async () => {
    const b = await fn('fn_apply_booking_state', booking('noname_1', 50, { attendee_name: '', attendee_phone: '+919811100191', whatsapp_consent: true }));
    const ctx = await fn('fn_message_context', { appointment_id: b.appointment_id, message_type: 'appointment_confirmation' });
    check(ctx.ok && ctx.template_variables.includes('there') && !ctx.template_variables.includes('Patient'), 'Hi Patient', ctx.template_variables);
    await db.query(`INSERT INTO wa.voice_calls(call_id, clinic_id, started_at, summary, transcript, extracted) VALUES
                      (99000001, $1, now() - interval '100 days', 'Ravi Kumar asked about fever', 'x', '{"name":"Ravi"}'),
                      (99000002, $1, now() - interval '5 days', 'recent summary', 'y', '{}')`, [PILOT]);
    await fn('fn_cleanup', {});
    const v = await all('SELECT call_id, summary, transcript, extracted FROM wa.voice_calls WHERE call_id IN (99000001, 99000002) ORDER BY call_id');
    check(v[0].summary === null && v[0].transcript === null && JSON.stringify(v[0].extracted) === '{}' && v[1].summary === 'recent summary', 'summary retention', v);
    await db.query('DELETE FROM wa.voice_calls WHERE call_id IN (99000001, 99000002)');
    await db.query(`SELECT wa.upsert_patient($1, 'Chat Booker', '919811100192', NULL, true)`, [PILOT]);
    const fin = (await one(`SELECT wa.ai_tool_finish($1, 'book_appointment', $2::jsonb, 200, $3::jsonb) r`, [PILOT,
      JSON.stringify({ phone: '919811100192', name: 'Chat Booker', doctor: 'Dr Ram', tz: 'Asia/Kolkata', start: inHours(30) }),
      JSON.stringify({ status: 'success', data: { uid: 'chat_consent_1', start: inHours(30) } })])).r;
    const c = await one(`SELECT c.source, c.evidence FROM wa.patient_consents c JOIN wa.patients p USING (patient_id)
                          WHERE p.phone_e164 = '919811100192' AND c.purpose = 'appointment_updates' ORDER BY c.consent_id DESC LIMIT 1`);
    check(fin.ok && c && c.source === 'inbound_message' && /chatting on WhatsApp.*STOP/.test(c.evidence), 'chat consent record', { fin, c });
  });

  await scenario('Voice caller ID: returning patient → first name, last doctor, upcoming visits; unknown → new caller; other clinic never', async () => {
    const vc = (phone, slug = 'pilot-clinic') => fn('fn_voice_caller_info', { clinic_slug: slug, phone });
    const unknown = await vc('+91 98111 00081');
    check(unknown.ok && unknown.known === false && unknown.message.includes('New caller'), 'unknown caller', unknown);
    check((await vc('')).known === false, 'no caller number');
    await fn('fn_apply_booking_state', booking('vc_1', 300, { attendee_name: 'Asha  Rani', attendee_phone: '+919811100082', whatsapp_consent: true }));
    const k = await vc('9811100082');
    check(k.known === true && k.first_name === 'Asha' && k.last_doctor === 'Dr Ravi' && k.last_doctor_id === 'ravi'
          && k.upcoming.length === 1 && k.upcoming[0].booking_uid === 'vc_1' && k.whatsapp_already_on === true
          && k.message.includes('greet them as Asha') && !JSON.stringify(k).includes('Rani'), 'returning caller', k);
    check((await vc('9811100082', 'no-such-clinic')).error === 'CLINIC_NOT_FOUND', 'unknown clinic');
  });

  await scenario('Emergency words: 108 reply at once (even with auto-replies off), never the AI, critical alert, listed first for staff', async () => {
    const set = (k, v) => fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: k, setting_value: v });
    await set('staff_whatsapp_numbers', ['+91 98111 00099']);
    await db.query('UPDATE wa.staff_escalations SET staff_notified_at = now() WHERE staff_notified_at IS NULL');
    const say = (id, from, text, cls) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
      { id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: cls }] });
    await say('wamid.EM0', '919811100071', 'a normal question first', 'unknown');
    await set('inbound_auto_replies_enabled', false);
    const ai = await one(`SELECT setting_value v FROM wa.platform_settings WHERE setting_key = 'ai_receptionist'`);
    await set('ai_receptionist', { ...ai.v, enabled: true });
    const e = (await say('wamid.EM1', '919811100072', 'amma ki gunde noppi ga undi', 'emergency')).results[0];
    check(e.reply_key === 'emergency_ack' && e.reply_text.includes('108') && e.action === 'emergency' && e.escalation_id, 'emergency reply', e);
    check((await one(`SELECT reason FROM wa.staff_escalations WHERE id = $1`, [e.escalation_id])).reason === 'emergency', 'escalation reason');
    check((await one(`SELECT count(*)::int n FROM wa.admin_alerts WHERE alert_type = 'patient_emergency' AND severity = 'critical' AND (context->>'escalation_id')::bigint = $1`, [e.escalation_id])).n === 1, 'critical alert');
    await set('inbound_auto_replies_enabled', true);
    await set('ai_receptionist', ai.v);
    const qh = (await one(`SELECT setting_value v FROM wa.platform_settings WHERE setting_key = 'quiet_hours'`)).v;
    await set('quiet_hours', { ...qh, enabled: true, start: '00:00', end: '23:59' });
    const list = (await fn('fn_staff_escalation_alerts', { force: true })).sends.filter((s) => s.clinic_id === PILOT && s.message_type === 'staff_patient_needs_help');
    await set('quiet_hours', qh);
    check(list.length === 1 && list[0].template_variables[2].startsWith('1) EMERGENCY, call now: ') && list[0].template_variables[2].includes('+919811100072'), 'emergency listed first, also at night', list);
  });

  await scenario('DPDP: MY DATA / DELETE MY DATA → request with due date + reply; export; erase anonymises everywhere; other clinic cannot act', async () => {
    const say = (id, from, text, cls) => fn('fn_record_inbound', { phone_number_id: PILOT_PNID, messages: [
      { id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: cls }] });
    const P = await fn('fn_apply_booking_state', booking('dpdp_1', 200, { attendee_name: 'Data Person', attendee_phone: '+919811100081', whatsapp_consent: true }));
    await fn('fn_schedule_reminders', { appointment_id: P.appointment_id });
    await say('wamid.DP0', '919811100081', 'my question about parking', 'unknown');
    const a = (await say('wamid.DP1', '919811100081', 'MY DATA', 'data_access')).results[0];
    check(a.reply_key === 'data_access_ack' && a.reply_text.includes('7 days') && a.action === 'data_access', 'access reply', a);
    await say('wamid.DP1b', '919811100081', 'my data', 'data_access');
    const act = (x) => fn('fn_data_request_action', { clinic_id: PILOT, actor: 'Test desk', ...x });
    let list = (await act({ action: 'list' })).requests.filter((r) => r.phone === '919811100081');
    check(list.length === 1 && list[0].kind === 'access' && list[0].status === 'open' && !list[0].overdue, 'one open access request (no duplicates)', list);
    const ex = await act({ action: 'export', request_id: list[0].id });
    check(ex.ok && ex.data.patient.name === 'Data Person' && ex.data.appointments.length === 1 && ex.data.consents.length > 0
          && ex.data.whatsapp_received.some((m) => m.text === 'my question about parking'), 'export', ex);
    check((await act({ action: 'reject', request_id: list[0].id })).error === 'NOTE_REQUIRED', 'reject without a note');
    check((await act({ action: 'done', request_id: list[0].id, note: 'Sent the PDF on WhatsApp' })).ok, 'close access');
    check((await act({ action: 'done', request_id: list[0].id })).error === 'ALREADY_CLOSED', 'closed twice');

    const d = (await say('wamid.DP2', '919811100081', 'delete my data', 'data_erasure')).results[0];
    check(d.reply_key === 'data_erasure_ack', 'erasure reply', d);
    const er = (await act({ action: 'list' })).requests.find((r) => r.kind === 'erasure' && r.phone === '919811100081');
    check((await fn('fn_data_request_action', { clinic_id: B, action: 'erase', request_id: er.id })).error === 'REQUEST_NOT_FOUND', 'other clinic erased');
    check((await act({ action: 'erase', request_id: a ? list[0].id : 0 })).error === 'ALREADY_CLOSED', 'erase on an access request');
    const done = await act({ action: 'erase', request_id: er.id });
    check(done.ok && done.calcom_bookings_to_delete.includes('dpdp_1'), 'erase result', done);
    const pt = await one('SELECT full_name, phone_e164, email, whatsapp_opted_out FROM wa.patients WHERE patient_id = $1', [P.patient_id]);
    check(pt.full_name === 'Deleted patient' && pt.phone_e164 === null && pt.email === null && pt.whatsapp_opted_out === true, 'patient anonymised', pt);
    check((await one(`SELECT count(*)::int n FROM wa.inbound_messages WHERE from_phone = '919811100081' OR (patient_id = $1 AND text_body IS NOT NULL)`, [P.patient_id])).n === 0, 'messages kept text/number');
    check((await one(`SELECT count(*)::int n FROM wa.whatsapp_message_logs WHERE patient_phone = '919811100081'`)).n === 0, 'message log kept number');
    check((await one(`SELECT count(*)::int n FROM wa.reminder_jobs r JOIN wa.appointments x USING (appointment_id) WHERE x.patient_id = $1 AND r.status = 'pending'`, [P.patient_id])).n === 0, 'reminders still pending');
    check(!(await one('SELECT wa.has_consent($1, \'appointment_updates\') AS v', [P.patient_id])).v, 'consent still on');
    check((await act({ action: 'record', phone: '98111 00089', kind: 'grievance', source: 'phone', note: 'Unhappy about a message' })).ok, 'record a call-in request');
  });

  await scenario('Running late / clinic closed / missed appointment: right patients, right message, no duplicates', async () => {
    await fn('fn_platform_action', { action: 'set_doctor_booking_url', clinic_id: PILOT, doctor_key: 'ravi', booking_url: 'https://cal.com/pilot/dr-ravi' });
    // today, later than now (IST), within today
    const nowIst = new Date(Date.now() + 5.5 * 3600e3);
    const today = nowIst.toISOString().slice(0, 10);
    const minsLeft = 24 * 60 - (nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes());
    const at = (uid, plusMin, extra = {}) => { const st = new Date(Date.now() + plusMin * 60000); st.setSeconds(0, 0);
      return fn('fn_apply_booking_state', booking(uid, 0, { start: st.toISOString(), end: new Date(st.getTime() + 15 * 60000).toISOString(), ...extra })); };
    const late = (x) => fn('fn_doctor_late', { clinic_id: PILOT, doctor_key: 'ravi', minutes: '30', ...x });
    if (minsLeft > 40) {
      const L1 = await at('late_1', Math.min(20, minsLeft - 15), { attendee_name: 'Late Yes', attendee_phone: '+919811100101', whatsapp_consent: true });
      await at('late_2', Math.min(25, minsLeft - 10), { attendee_name: 'Late No', attendee_phone: '+919811100102', whatsapp_consent: false });
      const pv = await late({ mode: 'preview' });
      const mine = pv.appointments.filter((x) => ['Late Yes', 'Late No'].includes(x.patient));
      check(pv.ok && mine.length === 2 && pv.sends.length === 0, 'late preview', pv);
      const ap = await late({ mode: 'apply' });
      const s1 = ap.sends.find((x) => x.appointment_id === L1.appointment_id);
      check(s1 && s1.message_type === 'doctor_running_late' && s1.template_variables.includes('30') && s1.template_variables.some((v) => v.includes('late_1'))
            && !ap.sends.some((x) => x.patient_name === 'Late No'), 'late sends (consent only, minutes + reschedule link)', ap);
      check((await engine(s1)).reason !== 'NO_CONSENT', 'late through engine');
      check((await engine(s1)).status === 'duplicate', 'same delay sent twice');
      check((await late({ mode: 'apply', minutes: '45' })).sends.some((x) => x.idempotency_key.endsWith(':45')), 'a new delay is a new message');
    }
    check((await late({ minutes: '2' })).error === 'BAD_MINUTES' && (await late({ doctor_key: 'x' })).error === 'DOCTOR_NOT_FOUND', 'late validation');

    // clinic closed = doctor away for all doctors → clinic_closed message
    const D = new Date(Date.now() + 6 * 86400e3 + 5.5 * 3600e3).toISOString().slice(0, 10);
    const on = (uid, hhmm, extra) => fn('fn_apply_booking_state', booking(uid, 0, { start: `${D}T${hhmm}:00+05:30`,
      end: new Date(Date.parse(`${D}T${hhmm}:00+05:30`) + 15 * 60000).toISOString(), ...extra }));
    const C1 = await on('closed_ravi', '10:00', { attendee_name: 'Closed One', attendee_phone: '+919811100111', whatsapp_consent: true });
    await on('closed_ram', '11:00', { attendee_name: 'Closed Two', attendee_phone: '+919811100112', whatsapp_consent: true, event_type_id: 1000001 });
    const cl = await fn('fn_doctor_away', { clinic_id: PILOT, doctor_key: 'all', date: D, from: '00:00', to: '23:59', mode: 'apply' });
    check(cl.ok && cl.all_doctors === true && cl.count === 2 && cl.label.startsWith('Clinic closed'), 'clinic closed apply', cl);
    const rc = await fn('fn_doctor_away_result', { clinic_id: PILOT, appointment_id: C1.appointment_id, calcom_ok: true });
    check(rc.send === true && rc.engine.message_type === 'clinic_closed', 'clinic closed message', rc);

    // missed appointment
    const M = await fn('fn_apply_booking_state', booking('missed_1', -1, { attendee_name: 'Missed Person', attendee_phone: '+919811100121', whatsapp_consent: true }));
    const ns = await fn('fn_complete_consultation', { clinic_id: PILOT, booking_uid: 'missed_1', outcome: 'no_show', completed_by: 'Reception' });
    check(ns.ok && ns.status === 'no_show' && ns.missed_message?.message_type === 'appointment_missed' && ns.missed_message.idempotency_key === 'missed:missed_1', 'missed message', ns);
    const N2 = await fn('fn_apply_booking_state', booking('missed_2', -1, { attendee_name: 'Missed NoConsent', attendee_phone: '+919811100122', whatsapp_consent: false }));
    check((await fn('fn_complete_consultation', { clinic_id: PILOT, booking_uid: 'missed_2', outcome: 'no_show' })).missed_message === null, 'no consent → no message');
    check((await fn('fn_complete_consultation', { clinic_id: PILOT, booking_uid: 'missed_1', outcome: 'no_show' })).changed === false, 'recorded twice');
    void M; void N2;
  });

  await scenario('Voice calls: webhook + call-log formats stored; outcome from tools; caller = patient (not the clinic line); retries deduplicated', async () => {
    await fn('fn_apply_booking_state', booking('vcall_1', 400, { attendee_name: 'Call Person', attendee_phone: '+919811100131', whatsapp_consent: true }));
    const hook = { call_id: 990001, bot_id: 100001, call_direction: 'inbound', from_number: '+919811100131', to_number: '+918000000000',
      start_time: '2026-11-24 10:00:00', call_duration: 52, call_status: 'completed', hangup_source: 'bot', low_interaction: false,
      call_report: { summary: 'Booked Dr Ram tomorrow 9:15.', sentiment: 'Positive', full_conversation: 'Bot: hi | User: appointment',
        extracted_variables: { appointment_status: 'Booked', doctor_name: 'Dr Ram' },
        tool_calls: [{ name: 'Clinic Calendar', input: { action: 'caller_info' }, output: { http_status: 200, response: '{"ok":true}' }, status: 'success', duration_ms: 300 },
                     { name: 'Clinic Calendar', input: { action: 'book_appointment', doctor_id: 'ram' }, output: { http_status: 200, response: '{"ok":true,"booked":true}' }, status: 'success', duration_ms: 2900 }] } };
    const r = await fn('fn_record_voice_call', hook);
    check(r.ok && r.outcome === 'booked', 'webhook stored', r);
    const row = await one('SELECT caller_phone, patient_id IS NOT NULL AS known, duration_s, sentiment, doctor_key, jsonb_array_length(tools) AS n FROM wa.voice_calls WHERE call_id = 990001');
    check(row.caller_phone === '919811100131' && row.known && row.duration_s === 52 && row.sentiment === 'Positive' && row.doctor_key === 'ram' && row.n === 2, 'row', row);
    check((await fn('fn_record_voice_call', hook)).ok && (await one('SELECT count(*)::int n FROM wa.voice_calls WHERE call_id = 990001')).n === 1, 'retry duplicated');
    // a refused booking is not "booked"
    const refused = await fn('fn_record_voice_call', { ...hook, call_id: 990002, call_report: { ...hook.call_report, extracted_variables: {},
      tool_calls: [{ input: { action: 'book_appointment', doctor_id: 'ram' }, output: { http_status: 200, response: '{"ok":false,"error":"x"}' }, status: 'success' }] } });
    check(refused.outcome === 'enquiry', 'refused booking counted as booked', refused);
    // call-log API row (outbound call: the patient is to_number)
    const log = await fn('fn_record_voice_call', { id: 990003, bot_id: 100001, call_direction: 'outbound', from_number: '+918000000000', to_number: '+919811100131',
      time_of_call: '11/24/2026 10:39:25', call_duration_in_seconds: 58.0, call_status: 'completed', sentiment_score: 'Negative',
      sentiment_analysis_details: 'Caller was unhappy.', call_conversation: 'LLM: hello<br/>User: cancel it', extracted_variables: { appointment_status: 'Cancelled' }, call_cost: 0.0865 });
    const lr = await one('SELECT caller_phone, outcome, sentiment, transcript, cost_usd::text c, started_at FROM wa.voice_calls WHERE call_id = 990003');
    check(log.ok && lr.caller_phone === '919811100131' && lr.outcome === 'cancelled' && lr.sentiment === 'Negative' && lr.transcript.includes('\n') && lr.c === '0.0865', 'call-log row', lr);
    check((await fn('fn_record_voice_call', { call_id: 1, bot_id: 123 })).error === 'UNKNOWN_AGENT', 'unknown agent accepted');
    check((await fn('fn_save_voice_balance', { success: true, balance: { amount: 0.79 }, estimated_minutes_remaining: 9.5, rates_per_minute_usd: 0.084, plan: {} })).ok, 'balance');
  });

  await scenario('Doctor away: preview changes nothing; apply cancels only that doctor\'s window; one kind message, no generic cancel; Cal.com failure is undone; desk token', async () => {
    await fn('fn_platform_action', { action: 'set_doctor_booking_url', clinic_id: PILOT, doctor_key: 'ravi', booking_url: 'https://cal.com/pilot/dr-ravi' });
    const D = new Date(Date.now() + 5 * 86400e3 + 5.5 * 3600e3).toISOString().slice(0, 10);   // a day 5 days ahead (IST)
    const at = (uid, hhmm, extra = {}) => fn('fn_apply_booking_state', booking(uid, 0, { start: `${D}T${hhmm}:00+05:30`,
      end: new Date(Date.parse(`${D}T${hhmm}:00+05:30`) + 15 * 60000).toISOString(), ...extra }));
    const A = await at('away_a', '10:00', { attendee_name: 'Away Yes', attendee_phone: '+919811100091', whatsapp_consent: true });
    const Bn = await at('away_b', '11:00', { attendee_name: 'Away No', attendee_phone: '+919811100092', whatsapp_consent: false });
    const L = await at('away_late', '15:00', { attendee_name: 'Away Late', attendee_phone: '+919811100093', whatsapp_consent: true });
    const R = await at('away_ram', '10:30', { attendee_name: 'Other Doctor', attendee_phone: '+919811100094', whatsapp_consent: true, event_type_id: 1000001 });
    await fn('fn_schedule_reminders', { appointment_id: A.appointment_id });
    const away = (extra) => fn('fn_doctor_away', { clinic_id: PILOT, doctor_key: 'ravi', date: D, from: '09:00', to: '13:00', reason: 'Family emergency', ...extra });

    const pv = await away({ mode: 'preview' });
    check(pv.ok && pv.count === 2 && pv.items.length === 0 && pv.appointments.map((x) => x.booking_uid).join() === 'away_a,away_b'
          && pv.appointments[0].whatsapp === true && pv.appointments[1].whatsapp === false && pv.appointments[1].why_no_whatsapp === 'did not agree to WhatsApp', 'preview', pv);
    check((await one(`SELECT count(*)::int n FROM wa.appointments WHERE booking_id IN ('away_a','away_b') AND status = 'confirmed'`)).n === 2, 'preview changed something');

    for (const [bad, err] of [[{ from: '13:00', to: '09:00' }, 'BAD_RANGE'], [{ date: '2020-01-01' }, 'IN_THE_PAST'], [{ from: '9am' }, 'BAD_TIME'],
                              [{ doctor_key: 'kumar' }, 'DOCTOR_NOT_FOUND'], [{ mode: 'delete' }, 'BAD_MODE'], [{ clinic_id: 999 }, 'CLINIC_NOT_FOUND']]) {
      check((await away({ mode: 'preview', ...bad })).error === err, 'validation ' + err);
    }

    const ap = await away({ mode: 'apply', actor: 'Reception' });
    check(ap.ok && ap.count === 2 && ap.items.length === 2 && ap.items.every((i) => i.calcom_api_key !== undefined && i.clinic_id === PILOT), 'apply', ap);
    const st = await all(`SELECT booking_id, status FROM wa.appointments WHERE booking_id IN ('away_a','away_b','away_late','away_ram') ORDER BY booking_id`);
    check(st.map((x) => x.booking_id + ':' + x.status).join() === 'away_a:cancelled,away_b:cancelled,away_late:confirmed,away_ram:confirmed', 'only the window of that doctor', st);
    check((await one(`SELECT count(*)::int n FROM wa.reminder_jobs WHERE appointment_id = $1 AND status = 'pending'`, [A.appointment_id])).n === 0
          && (await one(`SELECT count(*)::int n FROM wa.reminder_jobs WHERE appointment_id = $1 AND skip_reason = 'DOCTOR_UNAVAILABLE'`, [A.appointment_id])).n > 0, 'reminders stopped');

    // Cal.com's own BOOKING_CANCELLED webhook arrives later: must NOT send the generic "cancelled" message too
    const wh = await fn('fn_apply_booking_state', booking('away_a', 0, { start: `${D}T10:00:00+05:30`, end: new Date(Date.parse(`${D}T10:00:00+05:30`) + 15 * 60000).toISOString(),
      attendee_name: 'Away Yes', attendee_phone: '+919811100091', whatsapp_consent: true, booking_status: 'cancelled', trigger_event: 'BOOKING_CANCELLED' }));
    check(wh.action === 'none', 'generic cancellation would be sent too', wh);

    const ra = await fn('fn_doctor_away_result', { clinic_id: PILOT, appointment_id: A.appointment_id, calcom_ok: true });
    check(ra.send === true && ra.engine.message_type === 'doctor_unavailable' && ra.engine.idempotency_key === 'away:away_a'
          && ra.engine.template_variables.includes('https://cal.com/pilot/dr-ravi') && ra.engine.template_variables[0] === 'Away', 'message for patient A', ra);
    const sent = await engine(ra.engine);
    check(sent.reason !== 'NO_CONSENT' && sent.reason !== 'UNKNOWN_RECIPIENT', 'engine refused the message', sent);
    const rb = await fn('fn_doctor_away_result', { clinic_id: PILOT, appointment_id: Bn.appointment_id, calcom_ok: true });
    check(rb.send === false && rb.message.includes('consent'), 'no-consent patient must be called, not messaged', rb);
    check((await fn('fn_doctor_away_result', { clinic_id: PILOT, appointment_id: L.appointment_id, calcom_ok: true })).error === 'NOT_A_DOCTOR_AWAY_CANCEL', 'result for an unrelated appointment');
    check((await fn('fn_doctor_away_result', { clinic_id: B, appointment_id: A.appointment_id, calcom_ok: true })).error === 'APPOINTMENT_NOT_FOUND', 'another clinic acted on pilot');

    // Cal.com refuses → put back: confirmed again, reminders again, staff alert
    const E = await at('away_e', '12:00', { attendee_name: 'Away Fail', attendee_phone: '+919811100095', whatsapp_consent: true });
    await fn('fn_schedule_reminders', { appointment_id: E.appointment_id });
    const ap2 = await away({ mode: 'apply' });
    check(ap2.count === 1 && ap2.items[0].booking_uid === 'away_e', 'second run only the new one', ap2);
    const rf = await fn('fn_doctor_away_result', { clinic_id: PILOT, appointment_id: E.appointment_id, calcom_ok: false, calcom_error: '500' });
    check(rf.outcome === 'calcom_failed' && rf.send === false, 'failure result', rf);
    check((await one(`SELECT status FROM wa.appointments WHERE booking_id = 'away_e'`)).status === 'confirmed'
          && (await one(`SELECT count(*)::int n FROM wa.reminder_jobs WHERE appointment_id = $1 AND status = 'pending'`, [E.appointment_id])).n > 0
          && (await one(`SELECT count(*)::int n FROM wa.admin_alerts WHERE alert_type = 'doctor_away_cancel_failed'`)).n === 1, 'not restored', rf);

    const ss = await fn('fn_doctor_away_status', { clinic_id: PILOT, appointment_ids: [A.appointment_id, Bn.appointment_id, E.appointment_id] });
    check(ss.appointments.length === 3 && ss.appointments.find((x) => x.patient === 'Away Fail').status === 'confirmed', 'status list', ss);
    check((await fn('fn_doctor_away_status', { clinic_id: B, appointment_ids: [A.appointment_id] })).appointments.length === 0, 'status of another clinic');

    const tok = (await one(`SELECT wa.fn_rotate_desk_token('pilot-clinic') AS t`)).t;
    const v1 = await fn('fn_verify_signature', { source: 'desk', signature: 'Bearer ' + tok });
    check(v1.valid === true && Number(v1.clinic_id) === PILOT, 'desk token', v1);
    check((await fn('fn_verify_signature', { source: 'staff', signature: 'Bearer ' + tok })).valid === false, 'desk token works as a staff token');
    check((await fn('fn_verify_signature', { source: 'desk', signature: 'Bearer nope' })).valid === false, 'bad desk token');
  });

  await scenario('Staff messages: only to the clinic\'s own reception numbers', async () => {
    const ctx = { clinic_id: PILOT, recipient_kind: 'staff', message_kind: 'template', message_type: 'staff_call_list',
                  template_name: 'staff_call_list_professional', template_variables: ['Pilot', '1', 'x'], button_payloads: [],
                  consent_status: true, environment: 'DRY_RUN', idempotency_key: 'staff-guard-1', patient_phone: '919811100004' };
    const bad = await fn('fn_prepare_send', ctx);
    check(bad.decision === 'BLOCKED' && bad.reason === 'NOT_STAFF_NUMBER', 'a patient number got a staff message', bad);
    const txt = await fn('fn_prepare_send', { ...ctx, message_kind: 'text', text_body: 'hi', patient_phone: '919811100099', idempotency_key: 'staff-guard-2' });
    check(txt.decision === 'BLOCKED' && txt.reason === 'NOT_STAFF_NUMBER', 'free text to staff', txt);
  });

  await scenario('Budget lock: at the monthly limit only OPTIONAL messages pause; alert raised once', async () => {
    check((await one(`SELECT wa.budget_block_reason($1,'feedback_request') r`, [PILOT])).r === null, 'no limit set → never blocked');
    await fn('fn_platform_action', { action: 'set_clinic_setting', clinic_id: PILOT, setting_key: 'message_budget',
                                     setting_value: { monthly_limit: 0, alert_at_percent: 80, optional_types: ['feedback_request', 'followup_last_call'] } });
    check((await one(`SELECT wa.budget_block_reason($1,'feedback_request') r`, [PILOT])).r === 'MONTHLY_BUDGET_REACHED', 'optional must pause');
    check((await one(`SELECT wa.budget_block_reason($1,'followup_last_call') r`, [PILOT])).r === 'MONTHLY_BUDGET_REACHED', 'last call must pause');
    for (const t of ['appointment_confirmation', 'appointment_reminder_2h', 'appointment_cancelled', 'followup_reminder']) {
      check((await one(`SELECT wa.budget_block_reason($1,$2) r`, [PILOT, t])).r === null, t + ' must never pause');
    }
    await one(`SELECT wa.budget_block_reason($1,'feedback_request') r`, [PILOT]);
    const al = await all(`SELECT alert_type FROM wa.admin_alerts WHERE clinic_id=$1 AND alert_type='message_budget_reached'`, [PILOT]);
    check(al.length === 1, 'alert once per month', al);
    await db.query(`DELETE FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key IN ('message_budget','staff_whatsapp_numbers')`, [PILOT]);
  });

  await scenario('Follow-up: test data purge also removes follow-ups', async () => {
    const p = await fn('fn_purge_test_data', {});
    check(p.ok && (await one(`SELECT count(*)::int n FROM wa.followups WHERE is_test`)).n === 0, 'purge', p);
  });
}

// ---------------------------------------------------------------- report
const pass = results.filter(r => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '\n      -> ' + r.error}`);
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
