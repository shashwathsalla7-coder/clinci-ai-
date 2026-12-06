// Sixth change to "Multi-Doctor Calendar — Ravi & Ram": the voice agent pre-filled whatsapp_consent "false"
// on every call (even availability checks) without asking, so "false" looked like an answer.
// Now only the caller's own words count: "yes" / "no" (plus Telugu / Hindi yes-no words).
// true / false / 1 / 0 are refused with MISSING_WHATSAPP_ANSWER, which tells the agent to ask the caller.
// Usage: node tools/patch-voice-booking-consent-words.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
let wf = JSON.parse(readFileSync(inFile, 'utf8'));
if (Array.isArray(wf)) wf = wf[0];
if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
const v = wf.nodes.find((n) => n.name === 'Validate & Route');
let code = v.parameters.jsCode;
if (code.includes('CALLER_WORDS_ONLY')) throw new Error('already patched');
const rep = (a, b) => { if (!code.includes(a)) throw new Error('anchor missing: ' + a.slice(0, 60)); code = code.replace(a, b); };
rep('const YES = ["true", "yes", "y", "1", "ok", "okay", "haan", "ha", "avunu", "sare", "sure", "pampandi"];',
    '// CALLER_WORDS_ONLY: true/false/1/0 are what an agent fills in by default, so they do not count as an answer.\nconst YES = ["yes", "y", "ok", "okay", "haan", "ha", "han", "avunu", "aunu", "sare", "sure", "pampandi", "pampu"];');
rep('const NO = ["false", "no", "n", "0", "vaddu", "nahi", "nako", "ledu"];',
    'const NO = ["no", "n", "vaddu", "nahi", "nako", "ledu", "nope"];');
rep(`message: "Not booked yet. Before booking, ask the caller: 'Can we send your appointment details and reminders on WhatsApp?' Then call book_appointment again with whatsapp_consent true (yes) or false (no)."`,
    `message: "Not booked yet. You have not asked the WhatsApp question yet. Ask the caller now: 'Can we send your appointment details and reminders on WhatsApp?' Then call book_appointment again with whatsapp_consent set to the caller's answer as the word yes or no (not true/false)."`);
v.parameters.jsCode = code;
writeFileSync(outFile, JSON.stringify(wf, null, 2));
console.log('patched', wf.name);
