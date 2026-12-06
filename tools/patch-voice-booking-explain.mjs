// Fourth change to "Multi-Doctor Calendar — Ravi & Ram": clear answers for the voice agent.
//  * Availability looks 7 days ahead (when the asked window has no free time, the next free times are offered).
//  * New Code node "Explain Result" between the four Cal.com calls and "Respond to Webhook": every answer gets
//    ok + a plain-English `message` the agent can read out, free times in clinic time ("10:30"), and
//    Cal.com's real reason when a booking is refused (instead of a bare "Error in workflow").
//  * Book nodes no longer stop the workflow on a Cal.com error (onError: continue), so the reason reaches the agent.
// The raw Cal.com `data` is still included, so nothing the agent relied on disappears.
// Usage: node tools/patch-voice-booking-explain.mjs <exported.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';

export const EXPLAIN_JS = String.raw`// Turns Cal.com's raw answer into something a voice agent can't misread.
const req = $('Validate & Route').first().json;
const res = $json || {};
const tz = req.timeZone || 'Asia/Kolkata';
const fmtDay = (iso) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso));
const fmtTime = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
const localDate = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

// Cal.com refused or did not answer
if (res.error || (res.status && res.status !== 'success')) {
  const e = res.error || {};
  // Cal.com's own sentence is often wrapped: '400 - {"error":{"message":"..."}}' -> keep only the sentence
  let raw = String(e.description || e.message || res.message || 'The booking calendar did not answer.');
  const flat = raw.split(String.fromCharCode(92)).join('');          // drop JSON escaping backslashes
  const inner = flat.match(/"error":\s*\{[^}]*?"message":\s*"([^"]+)"/);
  if (inner) raw = inner[1];
  const reason = raw.replace(/^[0-9]{3}\s*-\s*/, '').slice(0, 300);
  return { json: { ok: false, action: req.action, doctor_id: req.doctor_id, doctor_name: req.doctor_name, error: 'CALENDAR_ERROR', reason,
    message: (req.action === 'book_appointment' ? 'The appointment was NOT booked. ' : 'Could not read the free times. ') + 'Reason: ' + reason } };
}

if (req.action === 'check_availability') {
  const from = new Date(req.start).getTime(), to = new Date(req.end).getTime();
  const all = [];
  for (const [, list] of Object.entries((res.data && typeof res.data === 'object') ? res.data : {})) {
    for (const s of (Array.isArray(list) ? list : [])) if (s && s.start) all.push(s.start);
  }
  all.sort((a, b) => new Date(a) - new Date(b));
  const inWindow = all.filter((s) => { const t = new Date(s).getTime(); return t >= from && t < to; });
  const group = (list, maxDays, maxPerDay) => {
    const out = [];
    for (const s of list) {
      const d = localDate(s); let g = out.find((x) => x.date === d);
      if (!g) { if (out.length >= maxDays) break; g = { date: d, day: fmtDay(s), times: [], slot_start_times: [] }; out.push(g); }
      if (g.times.length < maxPerDay) { g.times.push(fmtTime(s)); g.slot_start_times.push(s); }
    }
    return out;
  };
  const asked = group(inWindow, 7, 40);
  const next = inWindow.length ? [] : group(all.filter((s) => new Date(s).getTime() >= to), 3, 6);
  let message;
  if (asked.length) {
    message = req.doctor_name + ' is free at these times: ' + asked.map((g) => g.day + ': ' + g.times.join(', ')).join('; ')
      + '. Offer a few of them. To book, send the matching value from slot_start_times as slot_start_time.';
  } else if (next.length) {
    message = 'The answer arrived: ' + req.doctor_name + ' has NO free time in the time asked for (the clinic may be closed then, for example on Sunday). '
      + 'The next free times are: ' + next.map((g) => g.day + ': ' + g.times.join(', ')).join('; ') + '. Offer these instead.';
  } else {
    message = 'The answer arrived: ' + req.doctor_name + ' has no free time in the next 7 days. Offer to take a message for the clinic.';
  }
  return { json: { ok: true, action: 'check_availability', doctor_id: req.doctor_id, doctor_name: req.doctor_name, time_zone: tz,
    free_in_requested_time: asked, next_free_times: next, message, data: res.data ?? {}, status: res.status ?? 'success' } };
}

if (req.action === 'book_appointment') {
  const b = res.data || {};
  const start = b.start || req.slot_start_time;
  return { json: { ok: true, action: 'book_appointment', booked: true, doctor_id: req.doctor_id, doctor_name: req.doctor_name,
    booking_uid: b.uid || null, day: start ? fmtDay(start) : null, time: start ? fmtTime(start) : null,
    whatsapp_confirmation: req.whatsapp_consent_bool ? 'will be sent to ' + req.patient_phone_e164 : 'not requested',
    message: 'Booked: ' + req.doctor_name + ' on ' + (start ? fmtDay(start) + ' at ' + fmtTime(start) : 'the chosen time') + '. Tell the caller it is confirmed'
      + (req.whatsapp_consent_bool ? ' and that the details will come on WhatsApp.' : '.'),
    data: res.data ?? {}, status: res.status ?? 'success' } };
}
return { json: { ...res, ok: true } };
`;

const [inFile, outFile] = process.argv.slice(2);
if (inFile) {
  let wf = JSON.parse(readFileSync(inFile, 'utf8'));
  if (Array.isArray(wf)) wf = wf[0];
  if (wf.id !== 'UuPkGejHy0cBkOqs') throw new Error('unexpected workflow ' + wf.id);
  if (wf.nodes.some((n) => n.name === 'Explain Result')) throw new Error('already patched');
  const node = (name) => { const n = wf.nodes.find((x) => x.name === name); if (!n) throw new Error('node missing: ' + name); return n; };

  // 1. look 7 days ahead for availability (the asked window is still what "free_in_requested_time" means)
  const v = node('Validate & Route');
  const ret = '    patient_phone_e164: patientPhone,';
  if (!v.parameters.jsCode.includes(ret)) throw new Error('return anchor missing');
  v.parameters.jsCode = v.parameters.jsCode.replace(ret,
    "    query_end: action === \"check_availability\" ? new Date(Math.max(new Date(p.end).getTime(), new Date(p.start).getTime() + 7 * 864e5)).toISOString() : undefined,\n" + ret);
  for (const name of ['Availability — Dr Ravi', 'Availability — Dr Ram']) {
    const q = node(name).parameters.queryParameters.parameters.find((x) => x.name === 'end');
    if (q.value !== '={{ $json.end }}') throw new Error(name + ': end param not as reviewed');
    q.value = '={{ $json.query_end || $json.end }}';
  }
  // 2. booking errors reach the agent instead of stopping the workflow
  for (const name of ['Book — Dr Ravi', 'Book — Dr Ram', 'Availability — Dr Ravi', 'Availability — Dr Ram']) node(name).onError = 'continueRegularOutput';
  // 3. Explain Result between the Cal.com calls and Respond to Webhook
  const resp = node('Respond to Webhook');
  wf.nodes.push({ id: 'explain-result-0001', name: 'Explain Result', type: 'n8n-nodes-base.code', typeVersion: 2,
    position: [resp.position[0] - 220, resp.position[1] + 180], parameters: { mode: 'runOnceForEachItem', jsCode: EXPLAIN_JS } });
  for (const name of ['Availability — Dr Ravi', 'Availability — Dr Ram', 'Book — Dr Ravi', 'Book — Dr Ram']) {
    const c = wf.connections[name]; if (!c || c.main[0][0].node !== 'Respond to Webhook') throw new Error(name + ': connection not as reviewed');
    c.main[0] = [{ node: 'Explain Result', type: 'main', index: 0 }];
  }
  wf.connections['Explain Result'] = { main: [[{ node: 'Respond to Webhook', type: 'main', index: 0 }]] };
  writeFileSync(outFile, JSON.stringify(wf, null, 2));
  console.log('patched', wf.name);
}
