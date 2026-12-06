// Second change to the user's voice booking workflow "Multi-Doctor Calendar — Ravi & Ram":
// email stays required (as before) AND the caller's phone number becomes REQUIRED for book_appointment.
// Availability checks are unchanged. Input: the current export (already has the phone/consent patch).
// Usage: node tools/patch-voice-booking-require-phone.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
let wf = JSON.parse(readFileSync(inFile, 'utf8'));
if (Array.isArray(wf)) wf = wf[0];
if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
const v = wf.nodes.find((n) => n.name === 'Validate & Route');
let code = v.parameters.jsCode;
if (!code.includes('PHONE + WHATSAPP PERMISSION')) throw new Error('first patch missing: run tools/patch-voice-booking.mjs first');
if (code.includes('MISSING_PHONE')) throw new Error('already patched');
const ret = '// 10. Return normalized data to downstream nodes';
if (!code.includes(ret)) throw new Error('anchor missing');
code = code.replace(ret, `// 9c. Phone number is REQUIRED for booking (email stays required too)
if (action === "book_appointment" && !patientPhone) {
  return [{
    json: {
      ok: false,
      error: rawPhone ? "INVALID_PHONE" : "MISSING_PHONE",
      message: rawPhone
        ? "The phone number looks wrong. Ask the caller for their 10-digit mobile number."
        : "Booking requires patient_phone. Ask the caller for their mobile number."
    }
  }];
}

` + ret);
code = code.replace('// Optional: a booking without it still works, it just gets no WhatsApp messages.',
  '// Required for booking (see 9c); whatsapp_consent decides whether WhatsApp messages are sent.');
v.parameters.jsCode = code;
writeFileSync(outFile, JSON.stringify(wf, null, 2));
console.log('patched', wf.name);
