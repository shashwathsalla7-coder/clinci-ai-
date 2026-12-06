// Fifth change to "Multi-Doctor Calendar — Ravi & Ram": the WhatsApp question must be ANSWERED before booking.
//  * book_appointment without a yes/no answer → ok:false MISSING_WHATSAPP_ANSWER, with the exact question for
//    the agent to ask (forces the agent to ask; a real call skipped it).
//  * A missing answer is never sent to Cal.com as "false" any more (that revoked an earlier opt-in).
//    whatsapp_consent goes to Cal.com only as an explicit true / false.
// Usage: node tools/patch-voice-booking-consent-question.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
let wf = JSON.parse(readFileSync(inFile, 'utf8'));
if (Array.isArray(wf)) wf = wf[0];
if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
const node = (name) => { const n = wf.nodes.find((x) => x.name === name); if (!n) throw new Error('node missing: ' + name); return n; };
const v = node('Validate & Route');
let code = v.parameters.jsCode;
if (code.includes('MISSING_WHATSAPP_ANSWER')) throw new Error('already patched');

const a = 'const whatsappConsent = ["true", "yes", "y", "1", "ok", "haan", "avunu", "sure"].includes(consentRaw);';
if (!code.includes(a)) throw new Error('consent anchor missing');
code = code.replace(a, `const YES = ["true", "yes", "y", "1", "ok", "okay", "haan", "ha", "avunu", "sare", "sure", "pampandi"];
const NO = ["false", "no", "n", "0", "vaddu", "nahi", "nako", "ledu"];
const whatsappConsent = YES.includes(consentRaw);
const whatsappAnswered = whatsappConsent || NO.includes(consentRaw);`);

const b = '// 10. Return normalized data to downstream nodes';
code = code.replace(b, `// 9d. The WhatsApp question must be answered before booking (the clinic needs the caller's permission)
if (action === "book_appointment" && !whatsappAnswered) {
  return [{
    json: {
      ok: false,
      error: "MISSING_WHATSAPP_ANSWER",
      message: "Not booked yet. Before booking, ask the caller: 'Can we send your appointment details and reminders on WhatsApp?' Then call book_appointment again with whatsapp_consent true (yes) or false (no)."
    }
  }];
}

` + b);
code = code.replace('    whatsapp_consent_bool: whatsappConsent && patientPhone !== ""',
  '    whatsapp_consent_bool: whatsappConsent && patientPhone !== "",\n    whatsapp_answered: whatsappAnswered');
if (!code.includes('whatsapp_answered: whatsappAnswered')) throw new Error('return anchor missing');
v.parameters.jsCode = code;

// Dr Ram's booking: send whatsapp_consent only when the caller actually answered
const ram = node('Book — Dr Ram');
const oldPart = 'whatsapp_consent: $json.whatsapp_consent_bool === true';
if (!ram.parameters.jsonBody.includes(oldPart)) throw new Error('Dr Ram body not as reviewed');
ram.parameters.jsonBody = ram.parameters.jsonBody.replace(oldPart, '...($json.whatsapp_answered ? { whatsapp_consent: $json.whatsapp_consent_bool === true } : {})');
writeFileSync(outFile, JSON.stringify(wf, null, 2));
console.log('patched', wf.name);
