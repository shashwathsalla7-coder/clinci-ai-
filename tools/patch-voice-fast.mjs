// Under-1-minute voice booking (2026-11-23) for "Multi-Doctor Calendar — Ravi & Ram" (UuPkGejHy0cBkOqs).
//   node tools/patch-voice-fast.mjs <exported workflow.json> <out.json> [--lock]
// 1. New action caller_info (aliases lookup_caller, caller_lookup, get_caller, find_caller, patient_lookup):
//    caller ID → wa.fn_voice_caller_info → returning patient's first name, last doctor, upcoming visits.
// 2. Email: optional for Dr Ram (his Cal.com form has email optional + phone required); still required for Dr Ravi
//    until his form is changed. A given email is still checked.
// 3. Availability answer leads with TWO suggested times ("offer these two") so the agent does not read a long list.
// --lock: webhook requires the X-Voice-Secret header (credential "Voice webhook secret").
// Idempotent: running it twice gives the same result.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const [, , inFile, outFile, flag] = process.argv;
let w = JSON.parse(readFileSync(inFile, 'utf8')); if (Array.isArray(w)) w = w[0];
const node = (name) => w.nodes.find((n) => n.name === name) || (() => { throw new Error('missing node ' + name); })();
const EMAIL_OPTIONAL = ['ram'];

// ---- 1+2: Validate & Route
const vr = node('Validate & Route');
let js = vr.parameters.jsCode;
if (!js.includes('CALLER_INFO')) {
  js = js.replace('let action = "";', `let action = "";
// CALLER_INFO (2026-11-23): who is calling? Answered from the clinic database, no doctor needed.
const callerAliases = ["caller_info", "lookup_caller", "caller_lookup", "get_caller", "find_caller", "patient_lookup", "get_caller_info"];
if (callerAliases.includes(rawAction)) {
  for (const k of Object.keys(p)) { const t = k.trim(); if (t !== k && (p[t] === undefined || p[t] === "")) p[t] = p[k]; }
  const ph = [p.from_number, p.caller_phone, p.patient_phone, p.phone, p.phone_number, p.mobile].map((x) => String(x ?? "").trim()).find((x) => x) || "";
  return [{ json: { ok: true, action: "caller_info", caller_phone: ph, clinic_slug: "pilot-clinic" } }];
}`);
  // email: optional for doctors whose Cal.com form does not require it
  js = js.replace(`  if (!slotStartTime || !patientName || !patientEmail) {
    return [{
      json: {
        ok: false,
        error: "MISSING_BOOKING_DETAILS",
        message:
          "Booking requires slot_start_time, patient_name, and patient_email."
      }
    }];
  }`, `  const emailRequired = !${JSON.stringify(EMAIL_OPTIONAL)}.includes(doctorId);   // EMAIL_OPTIONAL
  if (!slotStartTime || !patientName || (emailRequired && !patientEmail)) {
    return [{
      json: {
        ok: false,
        error: "MISSING_BOOKING_DETAILS",
        message: emailRequired
          ? "Booking requires slot_start_time, patient_name, and patient_email."
          : "Booking requires slot_start_time and patient_name (email is not needed for this doctor)."
      }
    }];
  }`);
  js = js.replace(`  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(patientEmail)) {`, `  if (patientEmail && !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(patientEmail)) {`);
  for (const must of ['CALLER_INFO', 'EMAIL_OPTIONAL', 'if (patientEmail && !/']) if (!js.includes(must)) throw new Error('patch did not apply: ' + must);
  vr.parameters.jsCode = js;
}

// Dr Ram booking body: send email only when given
const ram = node('Book — Dr Ram');
ram.parameters.jsonBody = ram.parameters.jsonBody.replace('email: $json.patient_email, ', '...($json.patient_email ? { email: $json.patient_email } : {}), ');
if (!ram.parameters.jsonBody.includes('$json.patient_email ? { email')) throw new Error('Dr Ram body not patched');

// ---- caller_info branch: Validate & Route → Caller Info? → (yes) Look Up Caller → Explain Caller → Respond
if (!w.nodes.some((n) => n.name === 'Caller Info?')) {
  const pgCred = { postgres: { id: 'a5ewCFSaKx5iFavw', name: 'WA Postgres (whatsapp_automation).' } };
  const [x, y] = vr.position;
  w.nodes.push(
    { id: randomUUID(), name: 'Caller Info?', type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [x + 220, y],
      parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: randomUUID(), leftValue: "={{ $json.action === 'caller_info' }}", rightValue: '',
                       operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} } },
    { id: randomUUID(), name: 'Look Up Caller', type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: [x + 440, y - 260], credentials: pgCred,
      parameters: { operation: 'executeQuery', query: 'SELECT wa.fn_voice_caller_info($1::jsonb) AS result;',
        options: { queryReplacement: '={{ [ JSON.stringify({ clinic_slug: $json.clinic_slug, phone: $json.caller_phone }) ] }}' } } },
    { id: randomUUID(), name: 'Explain Caller', type: 'n8n-nodes-base.code', typeVersion: 2, position: [x + 660, y - 260],
      parameters: { mode: 'runOnceForAllItems', jsCode: "const r = $input.first().json.result || {};\nreturn [{ json: { action: 'caller_info', ...r } }];" } });
  const c = w.connections;
  const toSwitch = c['Validate & Route'].main[0];
  c['Validate & Route'].main[0] = [{ node: 'Caller Info?', type: 'main', index: 0 }];
  c['Caller Info?'] = { main: [[{ node: 'Look Up Caller', type: 'main', index: 0 }], toSwitch] };
  c['Look Up Caller'] = { main: [[{ node: 'Explain Caller', type: 'main', index: 0 }]] };
  c['Explain Caller'] = { main: [[{ node: 'Respond to Webhook', type: 'main', index: 0 }]] };
}

// ---- 3: offer two times
const ex = node('Explain Result');
if (!ex.parameters.jsCode.includes('OFFER_TWO')) {
  ex.parameters.jsCode = ex.parameters.jsCode.replace(
    `  return { json: { ok: true, action: 'check_availability', doctor_id: req.doctor_id, doctor_name: req.doctor_name, time_zone: tz,
    free_in_requested_time: asked, next_free_times: next, message,`,
    `  // OFFER_TWO (2026-11-23): lead with just two times so the call stays short.
  const pool = (asked.length ? asked : next).flatMap((g) => g.slot_start_times.map((s, i) => ({ s, label: g.day + ' at ' + g.times[i] })));
  const offer = pool.slice(0, 2);
  if (offer.length) message = 'Offer the caller just these two: ' + offer.map((o) => o.label).join(' or ') + '. If neither suits, offer others from the list. ' + message;
  return { json: { ok: true, action: 'check_availability', doctor_id: req.doctor_id, doctor_name: req.doctor_name, time_zone: tz,
    offer_two: offer.map((o) => ({ label: o.label, slot_start_time: o.s })),
    free_in_requested_time: asked, next_free_times: next, message,`);
  if (!ex.parameters.jsCode.includes('OFFER_TWO')) throw new Error('Explain Result not patched');
}

// ---- 4: the patient's number on OUTBOUND calls (2026-11-23). OmniDimension sends from_number + to_number; on a call
// the agent places (test "call me", reminders), from_number is the AGENT's own line and the patient is to_number.
const AGENT_LINES = ['918000000000'];
{
  const v = node('Validate & Route');
  if (!v.parameters.jsCode.includes('AGENT_LINES')) {
    const helper = `// AGENT_LINES: the clinic's own voice-agent numbers. On an outbound call the patient is to_number.
const AGENT_LINES = ${JSON.stringify(AGENT_LINES)};
const digitsOf = (x) => String(x ?? "").replace(/[^0-9]/g, "");
const isAgentLine = (x) => { const d = digitsOf(x); return d !== "" && AGENT_LINES.some((a) => d === a || d === a.slice(2)); };
const patientLine = (r) => isAgentLine(r.from_number) ? (isAgentLine(r.to_number) ? "" : String(r.to_number ?? "")) : String(r.from_number ?? "");
`;
    let s = v.parameters.jsCode.replace('let action = "";', helper + 'let action = "";');
    s = s.replace('const ph = [p.from_number, p.caller_phone, p.patient_phone, p.phone, p.phone_number, p.mobile]',
                  'const ph = [patientLine(p), p.caller_phone, p.patient_phone, p.phone, p.phone_number, p.mobile]');
    s = s.replace('const rawPhone = firstFilled(p.patient_phone, p.phone, p.phone_number, p.caller_phone, p.mobile, p.from_number);',
                  'const rawPhone = firstFilled(p.patient_phone, p.phone, p.phone_number, p.caller_phone, p.mobile, patientLine(p));\n' +
                  '// a number the agent typed that is really the clinic line does not count\n' +
                  'const rawPhoneOk = isAgentLine(rawPhone) ? patientLine(p) : rawPhone;');
    s = s.replace('let phoneDigits = rawPhone.replace(/[^0-9]/g, "");', 'let phoneDigits = rawPhoneOk.replace(/[^0-9]/g, "");');
    for (const must of ['patientLine(p), p.caller_phone', 'rawPhoneOk.replace', 'const AGENT_LINES']) if (!s.includes(must)) throw new Error('outbound patch did not apply: ' + must);
    v.parameters.jsCode = s;
  }
}

// ---- optional lock
const hook = w.nodes.find((n) => n.type.endsWith('.webhook'));
if (flag === '--lock') { hook.parameters.authentication = 'headerAuth'; hook.credentials = { httpHeaderAuth: { id: 'VoiceHookSecret1', name: 'Voice webhook secret' } }; }

if (JSON.stringify(w).includes('cal_live_')) throw new Error('a Cal.com key is inside the workflow');
w.active = false;
writeFileSync(outFile, JSON.stringify(w, null, 2));
console.log('written', outFile, flag === '--lock' ? '(locked)' : '(open)');
