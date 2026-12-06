// Who sees what (2026-11-25), against the RUNNING dashboard on 127.0.0.1:4300.
//   node dashboard/test-roles.mjs
// Makes three temporary logins (owner, reception, doctor Ram), checks the rules, then removes them.
// Rules: only the owner sees money (revenue, cost, minutes, balance). Reception sees everything else.
// A doctor (not owner) sees no money, sees the COMPLETE calendar with patients, and may mark only
// THEMSELVES away or late.
import { randomBytes } from 'node:crypto';
import { loadUsers, saveUsers, setPassword } from './auth.mjs';

const BASE = 'http://127.0.0.1:4300', H = { 'Content-Type': 'application/json', Origin: BASE };
const made = { 'zz-role-owner': ['owner', null], 'zz-role-rec': ['reception', null], 'zz-role-doc': ['doctor', 'ram'] };
const pw = {};
let u = loadUsers();
for (const [n, [r, d]] of Object.entries(made)) { pw[n] = randomBytes(12).toString('base64url'); setPassword(u, n, pw[n], r, d); }
saveUsers(u);
const results = [];
const check = (ok, name, extra = '') => results.push([!!ok, name, extra]);
const login = async (n) => { const r = await fetch(BASE + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: n, password: pw[n] }) }); return (r.headers.get('set-cookie') || '').split(';')[0]; };
const get = async (sid, p) => { const r = await fetch(BASE + p, { headers: { Cookie: sid } }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
const post = async (sid, p, b) => { const r = await fetch(BASE + p, { method: 'POST', headers: { ...H, Cookie: sid }, body: JSON.stringify(b) }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
const money = (o) => /cost_usd|"revenue"|voice_cost|whatsapp_cost|roi_x|minutes_left|"seconds"/.test(JSON.stringify(o));
const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

try {
  const owner = await login('zz-role-owner'), rec = await login('zz-role-rec'), doc = await login('zz-role-doc');
  // owner
  check((await get(owner, '/api/v2/business?days=30')).status === 200, 'owner opens Business');
  const oc = await get(owner, '/api/v2/calls?days=90');
  check('seconds' in (oc.j.stats || {}), 'owner sees minutes used on Calls');
  // reception
  check((await get(rec, '/api/v2/business?days=30')).status === 403, 'reception cannot open Business (money)');
  const rc = await get(rec, '/api/v2/calls?days=90');
  check(rc.status === 200 && !money(rc.j), 'reception Calls: no cost, no minutes, no balance', money(rc.j) ? 'money found' : '');
  const rcal = await get(rec, `/api/v2/calendar?days=7&start=${day}&doctor=all`);
  check(rcal.status === 200 && !money(rcal.j), 'reception Calendar: no minutes / balance panel data');
  const id = rc.j.list?.[0]?.call_id;
  if (id) { const d = await get(rec, '/api/v2/calls/' + id); check(d.status === 200 && !money(d.j), 'reception call window: no cost'); }
  check((await post(rec, '/api/branding', { name: 'x' })).status === 403, 'reception cannot change the clinic look');
  // doctor (not owner)
  check((await get(doc, '/api/v2/business?days=30')).status === 403, 'doctor cannot open Business (money)');
  const dcal = await get(doc, `/api/v2/calendar?days=30&start=2026-11-01&doctor=all`);
  // the calendar is not narrowed to the doctor's own key (works whether or not there are bookings this month)
  check(dcal.status === 200 && dcal.j.doctor === null, 'doctor sees the COMPLETE calendar (all doctors, not only their own)', String(dcal.j.doctor));
  check((dcal.j.appointments || []).every((a) => 'patient' in a), 'doctor calendar includes patient names');
  check(!money(dcal.j), 'doctor Calendar: no minutes / balance');
  const dravi = await get(doc, `/api/v2/calendar?days=30&start=2026-11-01&doctor=ravi`);
  check((dravi.j.appointments || []).every((a) => a.doctor_key === 'ravi'), 'doctor can pick another doctor\'s calendar');
  const dc = await get(doc, '/api/v2/calls?days=90');
  check(dc.status === 200 && !money(dc.j), 'doctor Calls: no cost, no minutes');
  const t = await get(doc, '/api/v2/today');
  check((t.j.all_doctors || []).length >= 2, 'doctor gets every doctor for the calendar menu');
  const away = await post(doc, '/api/doctor-away', { doctor_key: 'ravi', date: day, from: '23:00', to: '23:30', mode: 'preview' });
  check(away.status === 200 && /Ram/i.test(away.j.label || ''), 'doctor "I have to leave" works, and only for THEMSELVES (asked for Ravi, got Ram)', away.j.label || away.j.error || '');
  const late = await post(doc, '/api/doctor-late', { doctor_key: 'ravi', minutes: '15', mode: 'preview' });
  check(late.status === 200 && late.j.ok !== false, 'doctor "Running late" works (preview)', late.j.message || late.j.error || '');
  check((await post(doc, '/api/branding', { name: 'x' })).status === 403, 'doctor cannot change the clinic look');
} finally {
  u = loadUsers(); for (const n of Object.keys(made)) delete u[n]; saveUsers(u);
}
for (const [ok, n, x] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  (' + x + ')' : ''}`);
console.log(`\n${results.filter((r) => r[0]).length}/${results.length} passed`);
