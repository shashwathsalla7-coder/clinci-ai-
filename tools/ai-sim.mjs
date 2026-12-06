// LIVE TOOL TEST for the WhatsApp AI receptionist, without an AI key.
// This script plays n8n's WA-40 against the REAL database and the REAL Cal.com, with a scripted "model":
//   availability → book → list → reschedule → cancel   (all on doctor <doctorKey> of the pilot clinic)
// No WhatsApp message is sent (replies are only printed). It creates ONE real Cal.com booking and cancels it again.
// Needs: Docker (wa-postgres) running, the pilot's Cal.com key stored, db/002b_ai_receptionist.sql loaded.
//   node tools/ai-sim.mjs [doctorKey=ram] [phone=919866174441]
import { spawnSync } from 'node:child_process';

const doctor = process.argv[2] || 'ram';
const phone = process.argv[3] || '919866174441';
const PNID = '9000000000000002';
const psql = (q) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8', maxBuffer: 64e6 });
  if (r.status !== 0) throw new Error('SQL failed: ' + r.stderr.trim().slice(0, 400));
  return r.stdout.trim();
};
const fn = (name, obj) => JSON.parse(psql(`SELECT wa.${name}($sim$${JSON.stringify(obj)}$sim$::jsonb)::text`));
const results = [];
const check = (c, name, extra) => { results.push([!!c, name]); console.log((c ? 'PASS  ' : 'FAIL  ') + name + (c ? '' : '\n      -> ' + JSON.stringify(extra ?? null).slice(0, 500))); };
const EXEC = 'sim-' + Date.now().toString(36);
let wam = 0;

// ---- setup: AI on for the pilot, a placeholder AI key if none is stored (it is never sent anywhere by this script)
const hadKey = psql("SELECT count(*) FROM wa.app_secrets WHERE secret_name='anthropic_api_key'") === '1';
if (!hadKey) psql("INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('anthropic_api_key', 'simulator-placeholder-not-a-key')");
const prevSetting = psql("SELECT COALESCE((SELECT setting_value::text FROM wa.automation_settings WHERE clinic_id=1 AND setting_key='ai_receptionist'), '')");
fn('fn_platform_action', { action: 'set_clinic_setting', actor: 'ai-sim', clinic_slug: 'pilot-clinic', setting_key: 'ai_receptionist', setting_value: { enabled: true } });

const cleanup = () => {
  if (prevSetting) psql(`UPDATE wa.automation_settings SET setting_value = $sim$${prevSetting}$sim$::jsonb WHERE clinic_id=1 AND setting_key='ai_receptionist'`);
  else psql("DELETE FROM wa.automation_settings WHERE clinic_id=1 AND setting_key='ai_receptionist'");
  if (!hadKey) psql("DELETE FROM wa.app_secrets WHERE secret_name='anthropic_api_key' AND secret_value='simulator-placeholder-not-a-key'");
};

// ---- the n8n part: run one patient message through fn_ai_step with a scripted model
async function turn(text, cls, script) {
  const rec = fn('fn_record_inbound', { phone_number_id: PNID, messages: [{ id: `wamid.SIM_${EXEC}_${++wam}`, from: phone, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: cls }] });
  const r0 = rec.results[0];
  if (r0.action !== 'ai_turn') return { routed: false, rec: r0 };
  let a = fn('fn_ai_step', { kind: 'start', inbound_id: r0.inbound_id, execution_id: EXEC });
  const toolResults = []; let i = 0;
  for (let guard = 0; guard < 12; guard++) {
    if (a.action === 'model') {
      const msgs = a.request.body.messages; const last = msgs[msgs.length - 1];
      if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') toolResults.push(JSON.parse(last.content[0].content));
      const next = script[i++](toolResults[toolResults.length - 1], a);
      const content = typeof next === 'string' ? [{ type: 'text', text: next }]
        : [{ type: 'tool_use', id: 'toolu_sim' + Date.now().toString(36) + i, name: next.tool, input: next.input }];
      a = fn('fn_ai_step', { execution_id: EXEC, kind: 'model', status: 200,
        body: { type: 'message', role: 'assistant', content, stop_reason: typeof next === 'string' ? 'end_turn' : 'tool_use', usage: { input_tokens: 0, output_tokens: 0 } } });
    } else if (a.action === 'http_get' || a.action === 'http_post') {
      const q = a.request;
      let status = 0, body = {};
      try {
        const res = await fetch(q.url, { method: q.method, headers: { Authorization: q.auth, 'cal-api-version': q.version, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: q.method === 'GET' ? undefined : JSON.stringify(q.body) });
        status = res.status; const t = await res.text(); try { body = JSON.parse(t); } catch { body = {}; }
      } catch (e) { status = 0; }
      a = fn('fn_ai_step', { execution_id: EXEC, kind: 'http', status, body });
      a._http = { status, uid: body?.data?.uid, raw: body };
      toolResults._last = { status, body };
    } else if (a.action === 'reply') {
      const reply = a.reply.text_body; const status = a.status;
      fn('fn_ai_step', { execution_id: EXEC, kind: 'sent', send_status: 'simulated' });
      return { routed: true, reply, status, toolResults, last: toolResults._last };
    } else return { routed: true, done: a, toolResults };
  }
  return { routed: true, error: 'guard', toolResults };
}
// emulate WA-01 (Cal.com webhook → our appointment row), so list / reschedule / cancel can find the booking
const applyBooking = (b, extra = {}) => {
  const r = fn('fn_apply_booking_state', { trigger_event: 'SIM', booking_uid: b.uid, event_type_id: b.eventTypeId, start: b.start, end: b.end,
    booking_status: b.status, attendee_name: 'AI Sim Test', attendee_phone: '+' + phone, whatsapp_consent: true, is_test: true, ...extra });
  psql(`UPDATE wa.appointments SET source='calcom' WHERE appointment_id=${r.appointment_id}`);
  return r;
};
const localDate = (n) => new Date(Date.now() + n * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);

try {
  // 1) availability (3..6 days from now)
  let slots;
  const t1 = await turn(`Is Dr ${doctor} free in the next few days?`, 'unknown', [
    () => ({ tool: 'get_available_slots', input: { doctor, from_date: localDate(3), to_date: localDate(6) } }),
    (res) => { slots = res; return 'SIM: here are some times.'; }]);
  check(t1.routed && t1.status === 'replied', 'message routed to the AI and answered', t1);
  const days = Object.keys(slots?.free_times || {});
  check(slots?.ok && days.length > 0 && /^\d{2}:\d{2}$/.test(slots.free_times[days[0]][0]), 'REAL Cal.com availability read (' + days.length + ' day(s) with free times)', slots);
  if (!days.length) throw new Error('no free slots to test booking with');
  const d1 = days[0], time1 = slots.free_times[d1][Math.min(2, slots.free_times[d1].length - 1)];
  const d2 = days[days.length - 1], list2 = slots.free_times[d2]; const time2 = list2[list2.length - 1] === time1 && d1 === d2 ? list2[0] : list2[list2.length - 1];

  // 2) book
  let booked;
  const t2 = await turn(`yes, book ${d1} ${time1}. My name is AI Sim Test`, 'confirm', [
    () => ({ tool: 'book_appointment', input: { doctor, date: d1, time: time1, patient_name: 'AI Sim Test' } }),
    (res) => { booked = res; return 'SIM: booked.'; }]);
  const bk = t2.last?.body?.data;
  check(booked?.ok && booked.done === 'booked' && booked.date === d1 && booked.time === time1 && bk?.uid, `REAL booking created in Cal.com (${d1} ${time1})`, { booked, http: t2.last?.status, err: t2.last?.body?.error });
  if (!bk?.uid) throw new Error('booking failed');
  const ap1 = applyBooking(bk);

  // 3) list → reschedule
  let listed, moved;
  const t3 = await turn('please move my appointment', 'reschedule_request', [
    () => ({ tool: 'list_my_appointments', input: {} }),
    (res) => { listed = res; return { tool: 'reschedule_appointment', input: { appointment_id: ap1.appointment_id, date: d2, time: time2 } }; },
    (res) => { moved = res; return 'SIM: moved.'; }]);
  check(listed?.appointments?.some((x) => x.appointment_id === ap1.appointment_id && x.date === d1 && x.time === time1), 'patient sees their own appointment', listed);
  const nb = t3.last?.body?.data;
  check(moved?.ok && moved.done === 'moved' && moved.date === d2 && moved.time === time2 && nb?.uid, `REAL reschedule in Cal.com (→ ${d2} ${time2})`, { moved, http: t3.last?.status, err: t3.last?.body?.error });
  let live = ap1, liveUid = bk.uid;
  if (nb?.uid && nb.uid !== bk.uid) { live = applyBooking(nb, { rescheduled_from_uid: bk.uid }); liveUid = nb.uid; }
  else if (nb?.uid) { live = applyBooking(nb); }

  // 4) cancel
  let cancelled;
  const t4 = await turn('cancel my appointment', 'cancel_request', [
    () => ({ tool: 'cancel_appointment', input: { appointment_id: live.appointment_id } }),
    (res) => { cancelled = res; return 'SIM: cancelled.'; }]);
  check(cancelled?.ok && cancelled.done === 'cancelled', 'REAL cancel in Cal.com', { cancelled, http: t4.last?.status, err: t4.last?.body?.error });
  if (cancelled?.ok) fn('fn_apply_booking_state', { trigger_event: 'SIM', booking_uid: liveUid, event_type_id: nb?.eventTypeId ?? bk.eventTypeId, start: (nb ?? bk).start, end: (nb ?? bk).end,
    booking_status: 'cancelled', attendee_phone: '+' + phone, is_test: true });

  // 5) someone else's appointment id must not work
  let forged;
  await turn('cancel appointment 1', 'cancel_request', [
    () => ({ tool: 'cancel_appointment', input: { appointment_id: live.appointment_id } }),
    (res) => { forged = res; return 'SIM: not possible.'; }]);
  check(forged && forged.ok === false && forged.error === 'APPOINTMENT_NOT_ACTIVE', 'an already cancelled appointment cannot be cancelled again', forged);
} catch (e) {
  check(false, 'simulator stopped: ' + e.message);
} finally {
  cleanup();
}
const pass = results.filter((r) => r[0]).length;
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
