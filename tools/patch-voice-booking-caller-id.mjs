// Third change to "Multi-Doctor Calendar — Ravi & Ram": OmniDimension sends the caller's number as
// `from_number` on every call, so it is used when the agent did not fill patient_phone. Also accepts the
// parameter name with stray spaces (" whatsapp_consent") so a typo in the OmniDimension setup still works.
// Usage: node tools/patch-voice-booking-caller-id.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
let wf = JSON.parse(readFileSync(inFile, 'utf8'));
if (Array.isArray(wf)) wf = wf[0];
if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
const v = wf.nodes.find((n) => n.name === 'Validate & Route');
let code = v.parameters.jsCode;
if (!code.includes('MISSING_PHONE')) throw new Error('earlier patches missing');
if (code.includes('from_number')) throw new Error('already patched');

const a = 'const rawPhone = String(p.patient_phone ?? p.phone ?? p.phone_number ?? p.caller_phone ?? p.mobile ?? "").trim();';
if (!code.includes(a)) throw new Error('phone anchor missing');
code = code.replace(a, `// Parameter names typed with stray spaces in the voice-agent setup (e.g. " whatsapp_consent") still count.
for (const k of Object.keys(p)) { const t = k.trim(); if (t !== k && (p[t] === undefined || p[t] === "")) p[t] = p[k]; }
const firstFilled = (...xs) => xs.map((x) => String(x ?? "").trim()).find((x) => x !== "") ?? "";
// OmniDimension sends the caller's number as from_number on every call: used when the agent did not ask.
const rawPhone = firstFilled(p.patient_phone, p.phone, p.phone_number, p.caller_phone, p.mobile, p.from_number);`);
v.parameters.jsCode = code;
writeFileSync(outFile, JSON.stringify(wf, null, 2));
console.log('patched', wf.name);
