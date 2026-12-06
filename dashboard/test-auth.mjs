// Login tests for the dashboard. Starts its own server on port 4399 with two throwaway users, removes them after.
//   node dashboard/test-auth.mjs
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { loadUsers, saveUsers, setPassword } from './auth.mjs';

const before = loadUsers();
const pw = { rec: randomBytes(12).toString('base64url'), view: randomBytes(12).toString('base64url') };
saveUsers(setPassword(setPassword({ ...before }, 'zz-test-reception', pw.rec, 'reception'), 'zz-test-viewer', pw.view, 'viewer'));
const srv = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))],
  { env: { ...process.env, DASHBOARD_PORT_OVERRIDE: '4399' }, stdio: 'ignore' });
const B = 'http://127.0.0.1:4399', O = { Origin: B, 'Content-Type': 'application/json' };
const results = [];
const t = async (n, f) => { try { await f(); results.push([1, n]); } catch (e) { results.push([0, n, e.message]); } };
const must = (c, m) => { if (!c) throw new Error(m); };
const loginAs = (u, p, extra = {}) => fetch(B + '/api/login', { method: 'POST', headers: { ...O, ...extra }, body: JSON.stringify({ username: u, password: p }) });
const sid = (r) => (r.headers.get('set-cookie') || '').match(/sid=[^;]+/)?.[0];
try {
  for (let i = 0; i < 30; i++) { try { await fetch(B + '/'); break; } catch { await new Promise((r) => setTimeout(r, 300)); } }
  await t('page loads without login, data does not', async () => {
    must((await fetch(B + '/')).status === 200, 'page');
    must((await fetch(B + '/api/data?clinic=1')).status === 401, 'data without login');
    must((await fetch(B + '/api/desk')).status === 401, 'desk without login');
  });
  await t('wrong password refused; login from another website refused', async () => {
    must((await loginAs('zz-test-reception', 'wrong-password-123')).status === 401, 'wrong pw');
    must((await loginAs('zz-test-reception', pw.rec, { Origin: 'https://evil.example' })).status === 403, 'other origin');
  });
  let rec;
  await t('reception logs in, sees data, cookie is HttpOnly + SameSite=Strict', async () => {
    const r = await loginAs('zz-test-reception', pw.rec);
    must(r.status === 200, 'login ' + r.status);
    const c = r.headers.get('set-cookie'); must(/HttpOnly/.test(c) && /SameSite=Strict/.test(c), 'cookie flags');
    rec = sid(r);
    must((await fetch(B + '/api/data?clinic=1&days=7', { headers: { Cookie: rec } })).status === 200, 'data');
    must((await (await fetch(B + '/api/desk', { headers: { Cookie: rec } })).json()).enabled === true, 'reception may use doctor away');
  });
  await t('viewer can look but not use Doctor away', async () => {
    const v = sid(await loginAs('zz-test-viewer', pw.view));
    must((await fetch(B + '/api/data?clinic=1', { headers: { Cookie: v } })).status === 200, 'viewer data');
    must((await (await fetch(B + '/api/desk', { headers: { Cookie: v } })).json()).enabled === false, 'viewer desk');
    const r = await fetch(B + '/api/doctor-away', { method: 'POST', headers: { ...O, Cookie: v }, body: JSON.stringify({ doctor_key: 'ram', date: '2026-12-03', from: '09:00', to: '10:00', mode: 'preview' }) });
    must(r.status === 403, 'viewer doctor away ' + r.status);
  });
  await t('made-up session cookie refused; sign out ends the session', async () => {
    must((await fetch(B + '/api/data?clinic=1', { headers: { Cookie: 'sid=' + randomBytes(32).toString('base64url') } })).status === 401, 'fake sid');
    await fetch(B + '/api/logout', { method: 'POST', headers: { Cookie: rec } });
    must((await fetch(B + '/api/data?clinic=1', { headers: { Cookie: rec } })).status === 401, 'after logout');
  });
  await t('5 wrong passwords lock the user for 15 minutes (even the right password)', async () => {
    for (let i = 0; i < 5; i++) await loginAs('zz-test-viewer', 'wrong-password-' + i);
    const r = await loginAs('zz-test-viewer', pw.view);
    must(r.status === 401 && /Too many/.test((await r.json()).error), 'not locked');
  });
} finally {
  srv.kill();
  saveUsers(before);
}
for (const [ok, n, e] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${e ? '\n      -> ' + e : ''}`);
console.log(`\n${results.filter((r) => r[0]).length}/${results.length} passed`);
