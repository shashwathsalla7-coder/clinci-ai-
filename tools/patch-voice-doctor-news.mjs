// Doctor news for the phone receptionist (2026-11-25) in "Multi-Doctor Calendar — Ravi & Ram" (UuPkGejHy0cBkOqs).
//   node tools/patch-voice-doctor-news.mjs <exported workflow.json> <out.json>
// What the front desk does on the dashboard reaches Priya:
//  - Running late / Doctor away / Clinic closed are read from the database (wa.fn_voice_doctor_status) before every
//    availability check and booking; the answer's "message" then starts with that news, so Priya tells the caller.
//  - At the start of a call (caller_info) a caller with an appointment TODAY hears that their doctor is late or away
//    (wa.fn_voice_caller_info_live).
//  - Walk-ins, cancellations and moves need nothing: availability is read live from the calendar.
// If the database cannot be reached, the call carries on exactly as before (the news step never stops a call).
// Idempotent.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const [, , inFile, outFile] = process.argv;
let w = JSON.parse(readFileSync(inFile, 'utf8')); if (Array.isArray(w)) w = w[0];
const node = (name) => w.nodes.find((n) => n.name === name) || (() => { throw new Error('missing node ' + name); })();

// 1. caller info with today's news for this caller
const lc = node('Look Up Caller');
lc.parameters.query = 'SELECT wa.fn_voice_caller_info_live($1::jsonb) AS result;';

// 2. "Doctor News" (database) + "Keep Request" between "Caller Info?" (no) and the router
if (!w.nodes.some((n) => n.name === 'Doctor News')) {
  const route = node('Route — Action and Doctor');
  const [x, y] = route.position;
  w.nodes.push({
    id: randomUUID(), name: 'Doctor News', type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: [x - 40, y + 200],
    credentials: lc.credentials, alwaysOutputData: true, onError: 'continueRegularOutput',
    parameters: { operation: 'executeQuery', query: 'SELECT wa.fn_voice_doctor_status($1::jsonb) AS result;',
      options: { queryReplacement: "={{ [ JSON.stringify({ clinic_slug: $json.clinic_slug, doctor_id: $json.doctor_id, start: $json.start || $json.slot_start_time || '' }) ] }}" } },
  }, {
    id: randomUUID(), name: 'Keep Request', type: 'n8n-nodes-base.code', typeVersion: 2, position: [x + 120, y + 200],
    parameters: { jsCode: "// The news step only reads; the request goes on unchanged.\nreturn [{ json: $('Validate & Route').first().json }];" },
  });
  const ci = w.connections['Caller Info?'].main;
  ci[1] = [{ node: 'Doctor News', type: 'main', index: 0 }];
  w.connections['Doctor News'] = { main: [[{ node: 'Keep Request', type: 'main', index: 0 }]] };
  w.connections['Keep Request'] = { main: [[{ node: 'Route — Action and Doctor', type: 'main', index: 0 }]] };
}

// 3. Explain Result: put the news first in every availability / booking answer
const er = node('Explain Result');
let js = er.parameters.jsCode;
if (!js.includes('DOCTOR_NEWS')) {
  js = js.replace("const req = $('Validate & Route').first().json;", `const req = $('Validate & Route').first().json;
// DOCTOR_NEWS (2026-11-25): running late / away / closed, set by the front desk on the dashboard
let news = null;
try { const r = $('Doctor News').first().json.result; news = (typeof r === 'string' ? JSON.parse(r) : r) || null; } catch (e) { news = null; }
const newsText = news && news.text ? String(news.text) : '';
const withNews = (out) => {
  if (!newsText || !out || !out.json) return out;
  out.json.doctor_news = newsText;
  if (news.late_minutes) out.json.doctor_late_minutes = news.late_minutes;
  out.json.message = 'Doctor news from the clinic, tell the caller first: ' + newsText
    + (news.late_minutes ? ' The doctor is still seeing patients, so booking is fine; just mention the delay.' : '') + ' ' + (out.json.message || '');
  return out;
};`);
  // wrap the two answers that matter
  js = js.replace("  return { json: { ok: true, action: 'check_availability',", "  return withNews({ json: { ok: true, action: 'check_availability',");
  js = js.replace("free_in_requested_time: asked, next_free_times: next, message, data: res.data ?? {}, status: res.status ?? 'success' } };",
                  "free_in_requested_time: asked, next_free_times: next, message, data: res.data ?? {}, status: res.status ?? 'success' } });");
  js = js.replace("  return { json: { ok: true, action: 'book_appointment', booked: true,", "  return withNews({ json: { ok: true, action: 'book_appointment', booked: true,");
  js = js.replace("    data: res.data ?? {}, status: res.status ?? 'success' } };\n}\nreturn { json: { ...res, ok: true } };",
                  "    data: res.data ?? {}, status: res.status ?? 'success' } });\n}\nreturn { json: { ...res, ok: true } };");
  for (const m of ['DOCTOR_NEWS', "return withNews({ json: { ok: true, action: 'check_availability'", "return withNews({ json: { ok: true, action: 'book_appointment'", "status: res.status ?? 'success' } });\n}\nreturn"])
    if (!js.includes(m)) throw new Error('Explain Result not patched: ' + m.slice(0, 50));
  er.parameters.jsCode = js;
}
writeFileSync(outFile, JSON.stringify([w], null, 1));
console.log('patched:', w.name);
