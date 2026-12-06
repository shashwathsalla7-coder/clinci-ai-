// Audit #18 (2026-12-01): Priya's cancel / move workflow finds and changes bookings ONLY with the caller's own phone
// number. An email is never accepted (anyone who knows a patient's email could cancel or move that patient's booking).
//   node tools/patch-voice-cancel-phone-only.mjs <exported workflow.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [inp, out] = process.argv.slice(2);
let w = JSON.parse(readFileSync(inp, 'utf8')); w = Array.isArray(w) ? w[0] : w;
const n = w.nodes.find((x) => x.name === 'Validate Input');
const lines = n.parameters.jsCode.split('\n');
const i = lines.findIndex((l) => l.startsWith('if (!validEmail && !patient_phone10)'));
const j = lines.findIndex((l) => l.startsWith("const identity = validEmail ? 'email' : 'phone';"));
if (lines.some((l) => l.includes('AUDIT #18'))) { console.log('already patched'); writeFileSync(out, JSON.stringify(w, null, 2)); process.exit(0); }
if (i < 0 || j !== i + 1) throw new Error('lines not found (' + i + ', ' + j + ')');
lines.splice(i, 2,
  "// AUDIT #18 (2026-12-01): bookings are found and changed ONLY with the caller's own phone number. An email is never accepted.",
  "if (!patient_phone10) errors.push(\"The caller's phone number is not available. Do not ask for an email: say the clinic team will call them back to help with this booking.\");",
  "const identity = 'phone';");
n.parameters.jsCode = lines.join('\n');
const hook = w.nodes.find((x) => x.type === 'n8n-nodes-base.webhook');
console.log('patched; lock still on:', hook.parameters.authentication === 'headerAuth');
writeFileSync(out, JSON.stringify(w, null, 2));
