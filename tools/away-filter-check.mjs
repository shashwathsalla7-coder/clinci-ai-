// Permanent check (2026-11-28): when the front desk marks a doctor "away", NO receptionist may offer or book a
// time inside those hours.  node tools/away-filter-check.mjs
// Makes one temporary "Dr Ram away 09:00-10:00" entry on the next weekday, checks the database helper, the WhatsApp
// AI's free-time list and Priya's calendar tool (offer + booking), then switches the temporary entry off again.
// Nothing is booked (the booking attempt is inside the away hours and must be refused).
import { voiceSecretHeader } from './voice-secret.mjs';
import { spawnSync } from 'node:child_process';

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook/multi-doctor-calendar';
const sql = (q) => { const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr.trim().slice(0, 300)); return r.stdout.trim(); };
const results = [];
const check = (ok, name, extra) => { results.push(ok); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || !extra ? '' : '\n      -> ' + JSON.stringify(extra).slice(0, 400))); };
const call = async (body) => { const r = await fetch(BASE, { method: 'POST', headers: { 'Content-Type': 'application/json', ...voiceSecretHeader() }, body: JSON.stringify({ from_number: '+919000000001', ...body }) });
  let j = await r.json(); if (Array.isArray(j)) j = j[0]; return j; };

// next Monday-Friday at least 2 days away (Dr Ram works Mon-Fri 9-5)
let day;
for (let i = 2; i < 10; i++) { const d = new Date(Date.now() + 5.5 * 3600e3 + i * 864e5); if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) { day = d.toISOString().slice(0, 10); break; } }
const id = sql(`INSERT INTO wa.audit_logs(clinic_id, actor, action, entity_type, entity_id, details)
  VALUES (1, 'away-filter-check', 'doctor_away', 'doctor', '2', '{"date":"${day}","from":"09:00:00","to":"10:00:00","reason":"automatic test"}'::jsonb) RETURNING id`).split('\n')[0];
console.log(`temporary entry ${id}: Dr Ram away ${day} 09:00-10:00\n`);
try {
  // 1. database helper
  const inside = sql(`SELECT wa.fn_in_away(1, 'ram', '${day}T09:30:00+05:30')`), edge = sql(`SELECT wa.fn_in_away(1, 'ram', '${day}T10:00:00+05:30')`),
        other = sql(`SELECT wa.fn_in_away(1, 'ravi', '${day}T09:30:00+05:30')`);
  check(inside === 't' && edge === 'f' && other === 'f', 'database knows 09:30 is away, 10:00 is free, Dr Ravi is not affected', { inside, edge, other });

  // 2. WhatsApp AI free-time list (calendar answer simulated, our filter is what is tested)
  const ft = JSON.parse(sql(`SELECT (wa.ai_tool_finish(1, 'get_available_slots', '{"doctor":"Dr Ram","doctor_id":"ram","from":"${day}","to":"${day}","tz":"Asia/Kolkata"}'::jsonb, 200,
    '{"status":"success","data":{"${day}":[{"start":"${day}T09:00:00+05:30"},{"start":"${day}T09:45:00+05:30"},{"start":"${day}T10:00:00+05:30"}]}}'::jsonb))->'free_times'`));
  check(JSON.stringify(ft) === JSON.stringify({ [day]: ['10:00'] }), 'WhatsApp AI drops 09:00 and 09:45, keeps 10:00', ft);

  // 3. Priya's calendar tool
  const av = await call({ action: 'check_availability', doctor_id: 'ram', start: `${day}T00:00:00+05:30`, end: `${day}T23:59:00+05:30` });
  const offered = (av.free_in_requested_time || []).flatMap((g) => g.times || []);
  check(av.ok && offered.length > 0 && !offered.some((t) => t < '10:00') && (av.offer_two || []).every((o) => !/T09:/.test(o.slot_start_time)),
    `Priya is offered no time before 10:00 (first offer: ${(av.offer_two || [])[0]?.label || '-'})`, { offered: offered.slice(0, 5), msg: av.message });
  check(/not available/i.test(av.message || ''), 'Priya is told the doctor is away', av.message);
  const bk = await call({ action: 'book_appointment', doctor_id: 'ram', slot_start_time: `${day}T09:15:00.000+05:30`, patient_name: 'Away Check', whatsapp_consent: 'no' });
  check(!bk.booked && /NOT booked/.test(bk.message || ''), 'a booking at 09:15 is refused and real times are offered', { booked: bk.booked, msg: (bk.message || '').slice(0, 200) });
} catch (e) {
  check(false, 'check stopped: ' + e.message);
} finally {
  sql(`UPDATE wa.audit_logs SET action = 'test_doctor_away_removed' WHERE id = ${id} AND actor = 'away-filter-check'`);
  console.log('\ntemporary entry switched off');
}
const pass = results.filter(Boolean).length;
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
