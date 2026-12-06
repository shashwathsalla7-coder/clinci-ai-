// Live test of the dashboard actions through n8n (WA-24 preview, WA-25 data requests). Needs n8n + Docker running.
// Starts its own dashboard on port 4398 with a throwaway owner user, removes it afterwards. Changes nothing real:
// Doctor away only previews; the data request it records is for a fake number and is rejected again.
//   node dashboard/test-actions.mjs
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { loadUsers, saveUsers, setPassword } from './auth.mjs';

const before = loadUsers();
const pw = randomBytes(12).toString('base64url');
saveUsers(setPassword({ ...before }, 'zz-test-owner', pw, 'owner'));
const srv = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))],
  { env: { ...process.env, DASHBOARD_PORT_OVERRIDE: '4398' }, stdio: 'ignore' });
const B = 'http://127.0.0.1:4398', H = { Origin: B, 'Content-Type': 'application/json' };
const results = [];
const t = async (n, f) => { try { results.push([1, n, await f()]); } catch (e) { results.push([0, n, e.message]); } };
const must = (c, m, x) => { if (!c) throw new Error(m + (x ? ' :: ' + JSON.stringify(x).slice(0, 300) : '')); };
try {
  for (let i = 0; i < 30; i++) { try { await fetch(B + '/'); break; } catch { await new Promise((r) => setTimeout(r, 300)); } }
  const lr = await fetch(B + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'zz-test-owner', password: pw }) });
  const C = { ...H, Cookie: (lr.headers.get('set-cookie') || '').match(/sid=[^;]+/)?.[0] };
  const post = async (p, body) => { const r = await fetch(B + p, { method: 'POST', headers: C, body: JSON.stringify(body) }); return { s: r.status, j: await r.json() }; };
  await t('Doctor away preview through dashboard → n8n (changes nothing)', async () => {
    const r = await post('/api/doctor-away', { doctor_key: 'ram', date: '2026-12-03', from: '09:00', to: '10:00', mode: 'preview' });
    must(r.s === 200 && r.j.ok && r.j.mode === 'preview' && !('calcom_api_key' in r.j), 'preview', r);
    return r.j.label + ': ' + r.j.count + ' patient(s)';
  });
  const phone = '98000' + String(Date.now()).slice(-5);
  let id;
  await t('Data request: record (by phone) → listed with due date', async () => {
    const r = await post('/api/data-request', { action: 'record', phone, kind: 'access', source: 'phone', note: 'dashboard live test' });
    must(r.s === 200 && r.j.ok, 'record', r);
    const l = await post('/api/data-request', { action: 'list' });
    const row = l.j.requests.find((x) => x.phone === '91' + phone);
    must(row && row.status === 'open' && row.due_at, 'listed', l.j);
    id = row.id; return r.j.message;
  });
  await t('Data request: reject needs a note; then closes', async () => {
    must((await post('/api/data-request', { action: 'reject', request_id: id })).j.error === 'NOTE_REQUIRED', 'note');
    const r = await post('/api/data-request', { action: 'reject', request_id: id, note: 'Live test: not a real patient' });
    must(r.j.ok, 'reject', r);
  });
  await t('Running late preview through dashboard → n8n WA-26 (sends nothing, no payloads shown)', async () => {
    const r = await post('/api/doctor-late', { doctor_key: 'ram', minutes: '30', mode: 'preview' });
    must(r.s === 200 && r.j.ok && r.j.mode === 'preview' && !('sends' in r.j), 'late preview', r);
    must((await post('/api/doctor-late', { doctor_key: 'ram', minutes: '1', mode: 'preview' })).j.error === 'BAD_MINUTES', 'minutes check');
    return r.j.doctor + ': ' + r.j.message;
  });
  await t('Clinic closed preview (all doctors) through WA-24', async () => {
    const r = await post('/api/doctor-away', { doctor_key: 'all', date: '2026-12-03', from: '09:00', to: '18:00', mode: 'preview' });
    must(r.s === 200 && r.j.ok && r.j.all_doctors === true, 'closed preview', r);
    return r.j.label;
  });
  await t('Visit done / No-show reaches WA-30 with the desk token (unknown booking → refused, nothing changed)', async () => {
    const r = await post('/api/visit', { booking_uid: 'no-such-booking-xyz', outcome: 'no_show' });
    must(r.s === 400 && r.j.error === 'APPOINTMENT_NOT_FOUND', 'visit', r);
    must((await post('/api/visit', { booking_uid: 'x', outcome: 'maybe' })).s === 400, 'bad outcome');
  });
  await t('Data request: wrong origin refused', async () => {
    const r = await fetch(B + '/api/data-request', { method: 'POST', headers: { ...C, Origin: 'https://evil.example' }, body: JSON.stringify({ action: 'list' }) });
    must(r.status === 403, 'origin ' + r.status);
  });
} finally { srv.kill(); saveUsers(before); }
for (const [ok, n, x] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '\n      -> ' + x : ''}`);
console.log(`\n${results.filter((r) => r[0]).length}/${results.length} passed`);
