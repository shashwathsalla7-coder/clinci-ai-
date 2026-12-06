// Cancel / reschedule by PHONE (2026-11-24) for "Standalone Clinic Cancellation & Rescheduling" (8SsRnNn2TW7kXhXr).
//   node tools/patch-voice-cancel-phone.mjs <exported workflow.json> <out.json> [--lock]
// Why: Dr Ram voice bookings have no email any more, so "find_booking needs patient_email" locked those patients out.
// Now: if a valid email is given it is used as before; otherwise the CALLER'S OWN NUMBER (sent automatically by
// OmniDimension as from_number; to_number on outbound calls) identifies the patient. The booking's attendee phone
// must match that number (last 10 digits) before anything is shown, cancelled or moved.
// Also: Cal.com errors for a wrong booking id become one plain sentence for the agent.
// Idempotent.
import { readFileSync, writeFileSync } from 'node:fs';

const [, , inFile, outFile, flag] = process.argv;
let w = JSON.parse(readFileSync(inFile, 'utf8')); if (Array.isArray(w)) w = w[0];
const node = (name) => w.nodes.find((n) => n.name === name) || (() => { throw new Error('missing node ' + name); })();
const AGENT_LINES = ['918000000000'];

// ---- Validate Input: accept email OR caller phone
const vi = node('Validate Input');
let js = vi.parameters.jsCode;
if (!js.includes('PHONE_ID')) {
  js = js.replace("const bookingUid =", `// PHONE_ID (2026-11-24): the caller's own number identifies them when there is no email.
const AGENT_LINES = ${JSON.stringify(AGENT_LINES)};
const last10 = (x) => String(x ?? '').replace(/[^0-9]/g, '').slice(-10);
const isAgentLine = (x) => { const d = String(x ?? '').replace(/[^0-9]/g, ''); return d !== '' && AGENT_LINES.some((a) => d === a || d === a.slice(2)); };
const callerLine = isAgentLine(raw.from_number) ? (isAgentLine(raw.to_number) ? '' : raw.to_number) : raw.from_number;
const patient_phone10 = /^[6-9][0-9]{9}$/.test(last10(callerLine)) ? last10(callerLine) : '';
const bookingUid =`);
  js = js.replace("if (!validEmail) errors.push('A valid patient_email is required.');",
    "if (!validEmail && !patient_phone10) errors.push('The caller\\'s phone number is not available, so ask for the email used for the booking and send it as patient_email.');\nconst identity = validEmail ? 'email' : 'phone';");
  js = js.replace('patient_email, bookingUid, confirmed,', 'patient_email, patient_phone10, identity, bookingUid, confirmed,');
  for (const m of ['PHONE_ID', "const identity = validEmail", 'patient_phone10, identity, bookingUid']) if (!js.includes(m)) throw new Error('Validate Input not patched: ' + m);
  vi.parameters.jsCode = js;
}

// ---- Find nodes: only filter by email when there is one
for (const [doc, ev] of [['Ravi', '7242057'], ['Ram', '1000001']]) {
  const f = node('Find Upcoming Bookings — Dr ' + doc);
  if (!String(f.parameters.url).startsWith('=')) {
    f.parameters.url = `={{ 'https://api.cal.com/v2/bookings?status=upcoming&limit=100&eventTypeId=${ev}' + ($json.identity === 'email' ? '&attendeeEmail=' + encodeURIComponent($json.patient_email) : '') }}`;
    f.parameters.sendQuery = false;
    delete f.parameters.queryParameters;
  }
}

// shared matcher used by both code nodes
const MATCH = `// MATCH_OWNER (2026-11-24): email when given, otherwise the caller's number (last 10 digits)
const digits10 = (x) => String(x ?? '').replace(/[^0-9]/g, '').slice(-10);
const ownsBooking = (b, req) => {
  const att = Array.isArray(b.attendees) ? b.attendees : [];
  if (req.identity === 'email') return att.some(a => String(a.email || a.displayEmail || '').trim().toLowerCase() === req.patient_email.toLowerCase());
  const phones = att.map(a => a.phoneNumber).concat([b.bookingFieldsResponses?.attendeePhoneNumber, b.responses?.attendeePhoneNumber]);
  return !!req.patient_phone10 && phones.some(p => digits10(p) === req.patient_phone10);
};
`;

// ---- Format Booking Results
const fb = node('Format Booking Results');
if (!fb.parameters.jsCode.includes('MATCH_OWNER')) {
  let s = MATCH + fb.parameters.jsCode;
  s = s.replace("Array.isArray(b.attendees) && b.attendees.some(a => String(a.email || a.displayEmail || '').trim().toLowerCase() === wantedEmail)", 'ownsBooking(b, req)');
  s = s.replace("message:bookings.length ? 'Read the matching appointment dates/times to the patient. Ask them to choose one before proceeding.' : 'No upcoming appointment matched this email and doctor.'",
    "message:bookings.length ? 'Read the matching appointment day and time to the caller in one short sentence and ask which one if there are several. Use the booking_uid of the one they choose.' : (req.identity === 'phone' ? 'No upcoming appointment with this doctor for the number the caller is calling from. Ask if they booked with another doctor or another number; if another number, ask for the email they used.' : 'No upcoming appointment matched this email and doctor.')");
  if (!s.includes('ownsBooking(b, req)')) throw new Error('Format Booking Results not patched');
  fb.parameters.jsCode = s;
}

// ---- Verify Booking Owner & Doctor
const vb = node('Verify Booking Owner & Doctor');
if (!vb.parameters.jsCode.includes('MATCH_OWNER')) {
  let s = MATCH + vb.parameters.jsCode;
  s = s.replace("if (res?.error || res?.status !== 'success' || !res?.data || typeof res.data !== 'object' || Array.isArray(res.data)) return bad(res?.message || res?.error?.message || 'Cal.com could not retrieve this booking. No change was made.', 502);",
    "if (res?.error || res?.status !== 'success' || !res?.data || typeof res.data !== 'object' || Array.isArray(res.data)) return bad('No appointment was found with that booking id. No change was made. Use find_booking first and copy its booking_uid.', 404);");
  s = s.replace("if (!attendees.some(a => String(a.email || a.displayEmail || '').trim().toLowerCase() === req.patient_email.toLowerCase())) return bad('The booking email does not match patient_email. No change was made.');",
    "if (!ownsBooking(b, req)) return bad(req.identity === 'phone' ? 'This appointment was not booked with the number the caller is calling from. No change was made.' : 'The booking email does not match patient_email. No change was made.');");
  for (const m of ['ownsBooking(b, req)', 'No appointment was found with that booking id']) if (!s.includes(m)) throw new Error('Verify not patched: ' + m);
  vb.parameters.jsCode = s;
}

const hook = w.nodes.find((n) => n.type.endsWith('.webhook'));
if (flag === '--lock') { hook.parameters.authentication = 'headerAuth'; hook.credentials = { httpHeaderAuth: { id: 'VoiceHookSecret1', name: 'Voice webhook secret' } }; }
else { hook.parameters.authentication = 'none'; delete hook.credentials; }
if (JSON.stringify(w).includes('cal_live_')) throw new Error('a Cal.com key is inside the workflow');
w.active = false;
writeFileSync(outFile, JSON.stringify(w, null, 2));
console.log('written', outFile, flag === '--lock' ? '(locked)' : '(open)');
