// Doctor away = no free times (2026-11-27) in "Multi-Doctor Calendar — Ravi & Ram" (UuPkGejHy0cBkOqs).
//   node tools/patch-voice-away-filter.mjs <exported workflow.json> <out.json>
// Before: when the front desk marked a doctor away, Priya mentioned it but the calendar still OFFERED and BOOKED
// times inside the away hours (the calendar service itself does not know about the dashboard's away entries).
// Now:
//  - "Doctor News" (wa.fn_voice_doctor_status) also returns away_windows (every upcoming away / clinic-closed window).
//  - "Keep Request": a booking inside an away window is turned into an availability check for that day, so nothing
//    is booked and Priya gets real times to offer instead.
//  - "Explain Result": free times inside away windows are removed before anything is offered.
// Idempotent.
import { readFileSync, writeFileSync } from 'node:fs';

const [, , inFile, outFile] = process.argv;
let w = JSON.parse(readFileSync(inFile, 'utf8')); if (Array.isArray(w)) w = w[0];
const node = (name) => w.nodes.find((n) => n.name === name) || (() => { throw new Error('missing node ' + name); })();

node('Keep Request').parameters.jsCode = `// AWAY_FILTER (2026-11-27): the news step only reads; a booking inside the doctor's away hours becomes an
// availability check for that day (nothing is booked, Priya gets real times to offer).
const req = { ...$('Validate & Route').first().json };
let news = null;
try { const r = $('Doctor News').first().json.result; news = (typeof r === 'string' ? JSON.parse(r) : r) || null; } catch (e) { news = null; }
const wins = (news && Array.isArray(news.away_windows)) ? news.away_windows : [];
if (req.action === 'book_appointment' && req.slot_start_time && wins.length) {
  const t = new Date(req.slot_start_time).getTime();
  if (wins.some((x) => t >= new Date(x.start).getTime() && t < new Date(x.end).getTime())) {
    const day = String(req.slot_start_time).slice(0, 10);
    req.away_blocked_slot = req.slot_start_time;
    req.action = 'check_availability';
    req.start = day + 'T00:00:00+05:30';
    req.end = day + 'T23:59:00+05:30';
    req.query_end = req.end;
  }
}
return [{ json: req }];`;

const ex = node('Explain Result');
let code = ex.parameters.jsCode;
if (!code.includes('AWAY_FILTER')) {
  code = code.replace("const req = $('Validate & Route').first().json;",
    "const req = $('Keep Request').first().json;   // AWAY_FILTER: may be a blocked booking turned into an availability check");
  code = code.replace("  all.sort((a, b) => new Date(a) - new Date(b));",
`  all.sort((a, b) => new Date(a) - new Date(b));
  // AWAY_FILTER (2026-11-27): never offer a time inside the doctor's away hours
  const awayW = (news && Array.isArray(news.away_windows)) ? news.away_windows.map((x) => [new Date(x.start).getTime(), new Date(x.end).getTime()]) : [];
  if (awayW.length) { const keep = all.filter((s) => { const t = new Date(s).getTime(); return !awayW.some(([a, b]) => t >= a && t < b); }); all.length = 0; all.push(...keep); }`);
  code = code.replace("  if (offer.length) message = 'Offer the caller just these two: '",
`  if (req.away_blocked_slot) message = 'NOT booked: the doctor is not available at the time asked (the clinic marked them away). ' + message;
  if (offer.length) message = 'Offer the caller just these two: '`);
  code = code.replace("  if (offer.length) message = 'Offer the caller just these two: ' + offer.map((o) => o.label).join(' or ') + '. If neither suits, offer others from the list. ' + message;",
`  if (offer.length) message = 'Offer the caller just these two: ' + offer.map((o) => o.label).join(' or ') + '. If neither suits, offer others from the list. ' + message;
  if (req.away_blocked_slot) message = 'NOT booked: the doctor is not available at the time asked (the clinic marked them away). ' + message;`);
  // the first replace above for the away message was only an anchor guard; keep a single copy
  code = code.replace("  if (req.away_blocked_slot) message = 'NOT booked: the doctor is not available at the time asked (the clinic marked them away). ' + message;\n  if (offer.length)", "  if (offer.length)");
  if (!code.includes('awayW') || !code.includes("$('Keep Request')") || (code.match(/away_blocked_slot/g) || []).length !== 1) throw new Error('Explain Result did not patch cleanly');
  ex.parameters.jsCode = code;
}
writeFileSync(outFile, JSON.stringify(w, null, 2));
console.log('patched:', outFile);
