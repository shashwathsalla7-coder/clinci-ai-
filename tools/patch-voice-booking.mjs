// Adds the caller's phone number + WhatsApp permission to the user's OWN voice booking workflow
// "Multi-Doctor Calendar — Ravi & Ram" (called by the OmniDimension voice agent's Custom API).
// Only two things change; everything else in the workflow is kept as it is:
//   1. "Validate & Route" also reads patient_phone (+ aliases) and whatsapp_consent, and passes them on.
//   2. "Book — Dr Ravi" / "Book — Dr Ram" send attendee.phoneNumber (when given) and, for Dr Ram
//      (whose Cal.com form has the field), bookingFieldsResponses.whatsapp_consent.
// Phone stays OPTIONAL in this workflow, so the agent keeps working before OmniDimension sends it.
// Usage: node tools/patch-voice-booking.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
let wf = JSON.parse(readFileSync(inFile, 'utf8'));
if (Array.isArray(wf)) wf = wf[0];
if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
const node = (name) => { const n = wf.nodes.find((x) => x.name === name); if (!n) throw new Error('node missing: ' + name); return n; };

// ---- 1. Validate & Route
const v = node('Validate & Route');
let code = v.parameters.jsCode;
if (code.includes('PHONE + WHATSAPP PERMISSION')) throw new Error('already patched');
const ret = '// 10. Return normalized data to downstream nodes';
if (!code.includes(ret)) throw new Error('anchor missing in Validate & Route');
code = code.replace(ret, `// 9b. PHONE + WHATSAPP PERMISSION (added 2026-11-14 for the clinic WhatsApp automation)
// The caller's number lets the clinic system send the WhatsApp confirmation + reminders.
// Optional: a booking without it still works, it just gets no WhatsApp messages.
const rawPhone = String(p.patient_phone ?? p.phone ?? p.phone_number ?? p.caller_phone ?? p.mobile ?? "").trim();
let phoneDigits = rawPhone.replace(/[^0-9]/g, "");
if (phoneDigits.length === 11 && phoneDigits.startsWith("0")) phoneDigits = phoneDigits.slice(1);
const patientPhone =
  phoneDigits.length === 10 ? "+91" + phoneDigits :
  phoneDigits.length >= 11 && phoneDigits.length <= 15 ? "+" + phoneDigits : "";
const consentRaw = String(p.whatsapp_consent ?? p.whatsapp ?? p.consent ?? "").trim().toLowerCase();
const whatsappConsent = ["true", "yes", "y", "1", "ok", "haan", "avunu", "sure"].includes(consentRaw);

` + ret);
const lastReturn = '    timeZone: p.timeZone || "Asia/Kolkata"\n  }\n}];';
if (!code.includes(lastReturn)) throw new Error('return anchor missing');
code = code.replace(lastReturn, '    timeZone: p.timeZone || "Asia/Kolkata",\n    patient_phone_e164: patientPhone,\n    whatsapp_consent_bool: whatsappConsent && patientPhone !== ""\n  }\n}];');
v.parameters.jsCode = code;

// ---- 2. Book nodes
const oldBody = '={{ { start: $json.slot_start_time, eventTypeId: $json.eventTypeId, attendee: { name: $json.patient_name, email: $json.patient_email, timeZone: $json.timeZone } } }}';
const attendee = '{ name: $json.patient_name, email: $json.patient_email, timeZone: $json.timeZone, ...($json.patient_phone_e164 ? { phoneNumber: $json.patient_phone_e164 } : {}) }';
for (const [name, withConsent] of [['Book — Dr Ravi', false], ['Book — Dr Ram', true]]) {
  const b = node(name);
  if (b.parameters.jsonBody !== oldBody) throw new Error(name + ': body is not what was reviewed, not touching it');
  b.parameters.jsonBody = '={{ { start: $json.slot_start_time, eventTypeId: $json.eventTypeId, attendee: ' + attendee
    + (withConsent ? ', ...($json.patient_phone_e164 ? { bookingFieldsResponses: { attendeePhoneNumber: $json.patient_phone_e164, whatsapp_consent: $json.whatsapp_consent_bool === true } } : {})' : '')
    + ', metadata: { source: "voice_agent" } } }}';
}
writeFileSync(outFile, JSON.stringify(wf, null, 2));
console.log('patched', wf.name);
