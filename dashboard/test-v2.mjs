// Dashboard v2 API + role tests (owner / reception / doctor / viewer). Own server on port 4396, throwaway users removed after.
//   node dashboard/test-v2.mjs
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { loadUsers, saveUsers, setPassword } from './auth.mjs';

const before = loadUsers();
const pw = randomBytes(12).toString('base64url');
let u = { ...before };
u = setPassword(u, 'zz-owner', pw, 'owner', 'ram');           // owner who is also Dr Ram
u = setPassword(u, 'zz-rec', pw, 'reception');
u = setPassword(u, 'zz-doc', pw, 'doctor', 'ravi');
u = setPassword(u, 'zz-view', pw, 'viewer');
saveUsers(u);
const srv = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))],
  { env: { ...process.env, DASHBOARD_PORT_OVERRIDE: '4396' }, stdio: 'ignore' });
const B = 'http://127.0.0.1:4396', H = { Origin: B, 'Content-Type': 'application/json' };
const results = [];
const t = async (n, f) => { try { results.push([1, n, await f()]); } catch (e) { results.push([0, n, e.message]); } };
const must = (c, m, x) => { if (!c) throw new Error(m + (x !== undefined ? ' :: ' + JSON.stringify(x).slice(0, 300) : '')); };
const as = async (name) => { const r = await fetch(B + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: name, password: pw }) });
  const ck = (r.headers.get('set-cookie') || '').match(/sid=[^;]+/)?.[0];
  return { get: async (p) => { const x = await fetch(B + p, { headers: { Cookie: ck } }); return { s: x.status, j: await x.json() }; },
           post: async (p, b) => { const x = await fetch(B + p, { method: 'POST', headers: { ...H, Cookie: ck }, body: JSON.stringify(b) }); return { s: x.status, j: await x.json() }; } }; };
try {
  for (let i = 0; i < 30; i++) { try { await fetch(B + '/'); break; } catch { await new Promise((r) => setTimeout(r, 300)); } }
  const O = await as('zz-owner'), R = await as('zz-rec'), D = await as('zz-doc'), V = await as('zz-view');
  await t('owner: every view answers', async () => {
    for (const p of ['/api/v2/today', '/api/v2/calendar?days=7', '/api/v2/calls?days=30', '/api/v2/messages?days=7', '/api/v2/events?days=30', '/api/v2/business?days=30', '/api/v2/team'])
      must((await O.get(p)).s === 200, p);
    const b = (await O.get('/api/v2/business?days=30')).j;
    must(typeof b.revenue === 'number' && 'roi_x' in b, 'business fields', b);
    return `revenue ₹${b.revenue}, AI value ₹${b.ai_value}, cost ₹${b.cost}`;
  });
  await t('reception: no money (business 403, no call cost)', async () => {
    must((await R.get('/api/v2/business')).s === 403, 'business');
    must(!('cost_usd' in (await R.get('/api/v2/calls?days=30')).j.stats), 'cost shown');
    must((await R.get('/api/v2/team')).s === 403, 'team');
  });
  await t('doctor: only own doctor everywhere; cannot act for another doctor', async () => {
    const td = (await D.get('/api/v2/today')).j;
    must(td.doctors.every((d) => d.doctor_key === 'ravi') && td.appointments.every((a) => a.doctor_key === 'ravi'), 'today scope', td.doctors);
    const cal = (await D.get('/api/v2/calendar?doctor=ram&days=14')).j;
    // 2026-11-25: a doctor may look at the COMPLETE calendar (any doctor, with patients); own doctor by default; no money
    must(cal.doctor === 'ram' && cal.appointments.every((a) => a.doctor_key === 'ram') && !cal.capacity?.known, 'doctor can view another doctor calendar, no minutes', cal.doctor);
    const own = (await D.get('/api/v2/calendar?days=14')).j;
    must(own.doctor === 'ravi', 'own doctor by default', own.doctor);
    must((await D.get('/api/v2/messages')).s === 403, 'messages');
    const late = await D.post('/api/doctor-late', { doctor_key: 'ram', minutes: '30', mode: 'preview' });
    must(late.s === 200 && late.j.doctor === 'Dr Ravi', 'late for another doctor', late.j);
  });
  await t('viewer: can look, cannot read transcripts or act', async () => {
    must((await V.get('/api/v2/today')).s === 200, 'today');
    const calls = (await V.get('/api/v2/calls?days=365')).j.list;
    if (calls.length) must((await V.get('/api/v2/calls/' + calls[0].call_id)).s === 404, 'transcript');
    must((await V.post('/api/doctor-late', { doctor_key: 'ram', minutes: '30', mode: 'preview' })).s === 403, 'late');
  });
  await t('owner team: add + remove a reception login; cannot remove self', async () => {
    must((await O.post('/api/v2/team', { action: 'save', username: 'zz-new', password: pw, role: 'reception' })).j.ok, 'add');
    must((await O.post('/api/v2/team', { action: 'save', username: 'zz-bad', password: pw, role: 'doctor', doctor_key: 'kumar' })).s === 400, 'unknown doctor');
    must((await O.post('/api/v2/team', { action: 'remove', username: 'zz-owner' })).s === 400, 'removed self');
    must((await O.post('/api/v2/team', { action: 'remove', username: 'zz-new' })).j.ok, 'remove');
  });
  await t('walk-in: free times for a doctor; bad phone / missing WhatsApp answer refused', async () => {
    const d = new Date(Date.now() + 9 * 86400e3 + 5.5 * 3600e3).toISOString().slice(0, 10);
    const s = await R.get('/api/v2/slots?doctor=ram&date=' + d);
    must(s.s === 200, 'slots', s.j);
    must((await R.post('/api/v2/walkin', { doctor_key: 'ram', slot: 'x', name: 'A', phone: '123', whatsapp: 'yes' })).s === 400, 'bad phone');
    must((await R.post('/api/v2/walkin', { doctor_key: 'ram', slot: 'x', name: 'A', phone: '9000012345' })).s === 400, 'no consent answer');
    return s.j.slots.length + ' free times on ' + d;
  });
} finally { srv.kill(); saveUsers(before); }
for (const [ok, n, x] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '\n      -> ' + x : ''}`);
console.log(`\n${results.filter((r) => r[0]).length}/${results.length} passed`);
