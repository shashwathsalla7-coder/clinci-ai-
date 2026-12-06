// Audit #29 (2026-12-01): Priya's calendar tools get the same 60-day limit as the WhatsApp assistant.
//   node tools/patch-voice-60days.mjs <export dir> <out dir>   (expects UuPkGejHy0cBkOqs.json + 8SsRnNn2TW7kXhXr.json)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const [, , inDir, outDir] = process.argv;
mkdirSync(outDir, { recursive: true });
const HELPER = `
// MAX_DAYS_AHEAD (2026-12-01, audit #29): same limit as the WhatsApp assistant
const MAX_DAYS_AHEAD = 60;
const istDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const lastBookableDay = istDay(new Date(Date.now() + MAX_DAYS_AHEAD * 864e5));
const lastBookableWords = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(Date.now() + MAX_DAYS_AHEAD * 864e5));
const tooFarMsg = 'Not booked: the clinic takes bookings only ' + MAX_DAYS_AHEAD + ' days ahead. The last date that can be booked is ' + lastBookableWords + '. Say sorry, and offer that date or an earlier one, or ask the caller to call again closer to the time.';
`;
// 1) Multi-Doctor Calendar: booking / availability
{
  const f = path.join(inDir, 'UuPkGejHy0cBkOqs.json'); const w = JSON.parse(readFileSync(f, 'utf8'));
  const n = w.nodes.find((x) => x.name === 'Validate & Route'); let c = n.parameters.jsCode;
  if (c.includes('MAX_DAYS_AHEAD')) throw new Error('calendar already patched');
  const anchor = '// 9b. PHONE + WHATSAPP PERMISSION';
  if (!c.includes(anchor)) throw new Error('anchor 9b missing');
  c = c.replace(anchor, HELPER + `if (action === "book_appointment" && istDay(new Date(String(p.slot_start_time))) > lastBookableDay) {
  return [{ json: { ok: false, error: "TOO_FAR_AHEAD", latest_date: lastBookableDay, message: tooFarMsg } }];
}
if (action === "check_availability") {
  if (istDay(new Date(String(p.start))) > lastBookableDay) {
    return [{ json: { ok: false, error: "TOO_FAR_AHEAD", latest_date: lastBookableDay, message: tooFarMsg.replace('Not booked: t', 'T') } }];
  }
  if (istDay(new Date(String(p.end))) > lastBookableDay) p.end = lastBookableDay + "T23:59:00+05:30";
}

` + anchor);
  const qe = 'query_end: action === "check_availability" ? new Date(Math.max(new Date(p.end).getTime(), new Date(p.start).getTime() + 7 * 864e5)).toISOString() : undefined,';
  if (!c.includes(qe)) throw new Error('query_end missing');
  c = c.replace(qe, 'query_end: action === "check_availability" ? new Date(Math.min(Math.max(new Date(p.end).getTime(), new Date(p.start).getTime() + 7 * 864e5), new Date(lastBookableDay + "T23:59:00+05:30").getTime())).toISOString() : undefined,');
  n.parameters.jsCode = c; writeFileSync(path.join(outDir, 'UuPkGejHy0cBkOqs.json'), JSON.stringify(w, null, 2));
}
// 2) Cancel / reschedule: the new time of a reschedule
{
  const f = path.join(inDir, '8SsRnNn2TW7kXhXr.json'); const w = JSON.parse(readFileSync(f, 'utf8'));
  const n = w.nodes.find((x) => x.name === 'Validate Input'); let c = n.parameters.jsCode;
  if (c.includes('MAX_DAYS_AHEAD')) throw new Error('cancel already patched');
  const a = "      newStart = dt.toISOString();";
  if (!c.includes(a)) throw new Error('newStart anchor missing');
  c = c.replace(a, a + "\n      if (istDay(dt) > lastBookableDay) errors.push(tooFarMsg.replace('Not booked', 'Not moved'));");
  c = HELPER + c;
  n.parameters.jsCode = c; writeFileSync(path.join(outDir, '8SsRnNn2TW7kXhXr.json'), JSON.stringify(w, null, 2));
}
console.log('patched 2 workflows');
