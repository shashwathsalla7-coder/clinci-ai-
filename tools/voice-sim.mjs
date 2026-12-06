// Simulated receptionist calls (2026-11-24): sends exactly the tool requests the OmniDimension agent sends,
// to the LOCAL n8n voice workflows, and checks every answer. No phone call, no OmniDimension cost.
//   node tools/voice-sim.mjs            all scenarios, availability + refusals only (no Cal.com booking)
//   node tools/voice-sim.mjs --book     also makes ONE real test booking (fake number, WhatsApp "no"),
//                                       checks double-booking is refused, then cancels it again
// Phone numbers are never printed in full.
import { voiceSecretHeader } from './voice-secret.mjs';
import { spawnSync } from 'node:child_process';

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook';
// VOICE_MULTI=1 (2026-12-03): test the all-clinic workflows WA-41 / WA-42 instead (every request carries clinic_slug)
const MULTI = process.env.VOICE_MULTI === '1';
const CLINIC_SLUG = process.env.VOICE_CLINIC || 'pilot-clinic';
const CAL = BASE + (MULTI ? '/wa/voice/calendar' : '/multi-doctor-calendar');
const CXL = BASE + (MULTI ? '/wa/voice/booking-change' : '/clinic-cancel-reschedule-v2');
const AGENT = '+918000000000';
const BOOK = process.argv.includes('--book');
const sql = (q) => spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' }).stdout.trim();
const KNOWN = sql("SELECT phone_e164 FROM wa.patients WHERE patient_id=58");   // the operator's own test number
const FAKE = '+9190000' + String(Date.now()).slice(-5);                         // a new caller nobody knows

// dates in clinic time
const ist = (d) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
const day = (n) => ist(new Date(Date.now() + n * 86400e3));
const dow = (s) => new Date(s + 'T12:00:00Z').getUTCDay();
const nextDow = (want, from = 1) => { for (let i = from; i < 15; i++) if (dow(day(i)) === want) return day(i); };
const whole = (d) => ({ start: d + 'T00:00:00+05:30', end: d + 'T23:59:00+05:30' });
const TOMORROW = day(1), SUNDAY = nextDow(0), YESTERDAY = day(-1);
const BOOK_DAY = nextDow(4, 2);                                                  // a Thursday at least 2 days away

const results = []; const times = [];
async function call(url, body) {
  const t0 = Date.now();
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...voiceSecretHeader() }, body: JSON.stringify(MULTI ? { clinic_slug: CLINIC_SLUG, ...body } : body) });
  const ms = Date.now() - t0; times.push(ms);
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  if (Array.isArray(json)) json = json[0];
  return { status: r.status, ms, j: json || {} };
}
async function t(name, fn) {
  try { const note = await fn(); results.push([true, name, note]); }
  catch (e) { results.push([false, name, e.message]); }
}
const must = (c, msg, j) => { if (!c) throw new Error(msg + (j ? ' :: ' + JSON.stringify(j).slice(0, 400) : '')); };
const said = (j) => String(j.message || '').slice(0, 110);

// ---------- Call 1-3: who is calling?
await t('Call 1  returning patient rings in → name + last doctor known', async () => {
  const { j, ms } = await call(CAL, { action: 'caller_info', from_number: KNOWN, to_number: AGENT });
  must(j.known === true && j.first_name, 'not recognised', j);
  return `first_name ok, last doctor ${j.last_doctor || '-'}, ${ms} ms`;
});
await t('Call 2  brand-new caller → "ask only their name"', async () => {
  const { j, ms } = await call(CAL, { action: 'caller_info', from_number: FAKE, to_number: AGENT });
  must(j.known === false, 'unknown caller was "known"', j);
  return `${said(j)} (${ms} ms)`;
});
await t('Call 3  clinic calls the patient (outbound) → patient is to_number, not the clinic line', async () => {
  const { j } = await call(CAL, { action: 'lookup_caller', from_number: AGENT, to_number: KNOWN });
  must(j.known === true, 'outbound caller not recognised', j);
});

// ---------- Call 4-9: availability
for (const [n, doc, d, label] of [[4, 'ram', TOMORROW, 'Dr Ram tomorrow'], [5, 'ravi', TOMORROW, 'Dr Ravi tomorrow'], [6, 'Dr. Ram', BOOK_DAY, 'Dr Ram Thursday (doctor said as "Dr. Ram")']]) {
  await t(`Call ${n}  ${label} → exactly two times offered`, async () => {
    const { j, ms } = await call(CAL, { action: 'check_availability', doctor_id: doc, ...whole(d), from_number: KNOWN });
    must(j.ok === true, 'not ok', j);
    const two = j.offer_two || [];
    if (!two.length) return `no free time; message: ${said(j)}`;
    must(two.length <= 2 && two.every((o) => o.slot_start_time), 'offer_two wrong', j);
    return `${two.map((o) => o.label).join(' / ')} (${ms} ms)`;
  });
}
await t('Call 7  Sunday (clinic closed) → no time invented, next free times given', async () => {
  const { j } = await call(CAL, { action: 'check_availability', doctor_id: 'ram', ...whole(SUNDAY), from_number: KNOWN });
  must(j.ok === true && !(j.free_in_requested_time || []).length, 'Sunday had free times?', j);
  must((j.next_free_times || []).length > 0, 'no next free times', j);
  return said(j);
});
await t('Call 8  yesterday (past date) → no past slots offered', async () => {
  const { j } = await call(CAL, { action: 'check_availability', doctor_id: 'ram', ...whole(YESTERDAY), from_number: KNOWN });
  must(!(j.free_in_requested_time || []).length, 'past slots offered', j);
  return said(j);
});
await t('Call 9  doctor who does not work here ("Dr Kumar") → refused', async () => {
  const { j } = await call(CAL, { action: 'check_availability', doctor_id: 'kumar', ...whole(TOMORROW), from_number: KNOWN });
  must(j.ok === false, 'unknown doctor accepted', j);
  return said(j);
});

// ---------- Call 10-14: booking safety rules (all must be REFUSED, nothing booked)
const slotRes = await call(CAL, { action: 'check_availability', doctor_id: 'ram', ...whole(BOOK_DAY), from_number: FAKE });
const SLOT = slotRes.j.offer_two?.[0]?.slot_start_time;
const base = { action: 'book_appointment', doctor_id: 'ram', slot_start_time: SLOT, patient_name: 'Voice Sim Test', from_number: FAKE, to_number: AGENT };
await t('Call 10 agent fills consent itself (true) → refused', async () => {
  const { j } = await call(CAL, { ...base, whatsapp_consent: true });
  must(j.ok === false, 'auto consent accepted!', j); return said(j);
});
await t('Call 11 consent not asked → refused, told to ask the WhatsApp question', async () => {
  const { j } = await call(CAL, { ...base });
  must(j.ok === false, 'booked without consent!', j); return said(j);
});
await t('Call 12 Dr Ravi without email → refused (Ravi still needs email)', async () => {
  const r = await call(CAL, { action: 'check_availability', doctor_id: 'ravi', ...whole(BOOK_DAY), from_number: FAKE });
  const s = r.j.offer_two?.[0]?.slot_start_time;
  const { j } = await call(CAL, { ...base, doctor_id: 'ravi', slot_start_time: s, whatsapp_consent: 'no' });
  must(j.ok === false, 'Ravi booked without email', j); return said(j);
});
await t('Call 13 no name → refused', async () => {
  const { j } = await call(CAL, { ...base, patient_name: '', whatsapp_consent: 'no' });
  must(j.ok === false, 'booked without a name', j); return said(j);
});
await t('Call 14 made-up time (3 AM) → refused', async () => {
  const { j } = await call(CAL, { ...base, slot_start_time: BOOK_DAY + 'T03:00:00+05:30', whatsapp_consent: 'no' });
  must(j.ok === false, '3 AM booked!', j); return said(j);
});

// ---------- Call 15-18: cancel / reschedule line
await t('Call 15 cancel without confirmation → refused', async () => {
  const { j } = await call(CXL, { action: 'cancel_appointment', doctor_id: 'ram', patient_email: 'nobody@example.com', booking_uid: 'abcdefghijk' });
  must(j.ok === false, 'cancel without confirmed', j); return said(j);
});
await t('Call 16 cancel someone else\'s / fake booking → refused, nothing changed', async () => {
  const { j } = await call(CXL, { action: 'cancel_appointment', doctor_id: 'ram', patient_email: 'nobody@example.com', booking_uid: 'abcdefghijk', confirmed: 'true' });
  must(j.ok === false, 'fake booking cancelled?', j); return said(j);
});
// 2026-12-01 (audit #18): an email alone never finds or changes a booking any more (only the caller's own number)
await t('Call 17 find booking by EMAIL only → refused, no bookings shown, "do not ask for an email"', async () => {
  const { j } = await call(CXL, { action: 'find_booking', doctor_id: 'ram', patient_email: 'nobody@example.com' });
  must(j.ok === false && !j.bookings && /Do not ask for an email/.test(j.message || ''), 'unexpected', j); return said(j);
});
const MINE0 = sql("SELECT booking_id FROM wa.appointments WHERE patient_id=58 AND status='confirmed' AND appointment_start > now() LIMIT 1");
await t('Call 18 returning patient wants to cancel by PHONE (no email, Dr Ram voice booking)', async () => {
  const { j } = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: KNOWN, to_number: AGENT });
  if (j.ok === true && j.booking_count === 0 && !MINE0) return 'SKIPPED: the operator has no upcoming Dr Ram booking (the same check runs in Call 23 with --book)';
  must(j.ok === true && j.booking_count >= 1, 'cannot find the caller\'s booking without an email', j);
  return `${j.booking_count} found`;
});
const MINE = sql("SELECT booking_id FROM wa.appointments WHERE patient_id=58 AND status='confirmed' AND appointment_start > now() ORDER BY appointment_start LIMIT 1");
await t('Call 19 a STRANGER asks to cancel your booking (right booking id, wrong phone) → refused', async () => {
  if (!MINE) return 'SKIPPED here: no upcoming operator booking (runs as Call 22b with --book)';
  const { j } = await call(CXL, { action: 'cancel_appointment', doctor_id: 'ram', booking_uid: MINE, confirmed: 'true', from_number: FAKE, to_number: AGENT });
  must(j.ok === false, 'STRANGER COULD CANCEL!', j); return said(j);
});
await t('Call 20 new caller asks "do I have an appointment?" → none', async () => {
  const { j } = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: FAKE, to_number: AGENT });
  must(j.ok === true && j.booking_count === 0, 'unexpected', j); return said(j);
});

// ---------- Call 21-26: one real booking, double-booking, move + cancel by phone (only with --book)
if (BOOK) {
  let uid = '';
  await t('Call 21 real booking: new caller, Dr Ram, WhatsApp "no" → booked', async () => {
    const { j, ms } = await call(CAL, { ...base, whatsapp_consent: 'no' });
    must(j.ok === true, 'booking failed', j);
    uid = j.booking_uid || j.uid || j.booking?.uid || '';
    return `${said(j)} (${ms} ms)`;
  });
  await t('Call 22 second caller wants the SAME time → refused (no double booking)', async () => {
    const { j } = await call(CAL, { ...base, from_number: '+9190000' + String(Date.now() + 7).slice(-5), patient_name: 'Voice Sim Two', whatsapp_consent: 'no' });
    must(j.ok === false, 'double booked!', j); return said(j);
  });
  await t('Call 22b a STRANGER tries to cancel that booking (right booking id, wrong phone) → refused', async () => {
    const f = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: FAKE, to_number: AGENT });
    const id = f.j.bookings?.[0]?.booking_uid; must(id, 'test booking not found', f.j);
    const { j } = await call(CXL, { action: 'cancel_appointment', doctor_id: 'ram', booking_uid: id, confirmed: 'true', from_number: '+9190000' + String(Date.now() + 9).slice(-5), to_number: AGENT });
    must(j.ok === false, 'STRANGER COULD CANCEL!', j); return said(j);
  });
  await t('Call 23 same caller rings back: "move my appointment" → found by phone', async () => {
    const { j } = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: FAKE, to_number: AGENT });
    must(j.ok === true && j.booking_count === 1, 'own booking not found by phone', j);
    uid = uid || j.bookings[0].booking_uid; return said(j);
  });
  await t('Call 24 ...moves it to the second offered time by phone', async () => {
    const s2 = slotRes.j.offer_two?.[1]?.slot_start_time;
    const { j } = await call(CXL, { action: 'reschedule_appointment', doctor_id: 'ram', booking_uid: uid, confirmed: 'true', new_start: s2, from_number: FAKE, to_number: AGENT });
    must(j.ok === true, 'reschedule failed', j);
    uid = j.booking_uid || j.new_booking_uid || j.booking?.uid || j.data?.uid || uid; return said(j);
  });
  await t('Call 25 ...then cancels it by phone', async () => {
    const f = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: FAKE, to_number: AGENT });
    must(f.j.booking_count === 1, 'moved booking not found', f.j);
    const { j } = await call(CXL, { action: 'cancel_appointment', doctor_id: 'ram', booking_uid: f.j.bookings[0].booking_uid, confirmed: 'true', from_number: FAKE, to_number: AGENT });
    must(j.ok === true, 'cancel failed', j); return said(j);
  });
  await t('Call 26 ...rings again: nothing left', async () => {
    const { j } = await call(CXL, { action: 'find_booking', doctor_id: 'ram', from_number: FAKE, to_number: AGENT });
    must(j.booking_count === 0, 'still has a booking', j);
  });
}

const ok = results.filter((r) => r[0]).length;
for (const [p, n, note] of results) console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${note ? '\n      -> ' + note : ''}`);
times.sort((a, b) => a - b);
console.log(`\n${ok}/${results.length} passed.  Tool answer time: median ${times[Math.floor(times.length / 2)]} ms, slowest ${times.at(-1)} ms, ${times.length} requests.`);
