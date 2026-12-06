// Sharp dashboard screenshots for reels (2026-11-30). Privacy mode is ALWAYS on (names → initials, numbers masked).
//   node tools/reel-capture.mjs <out-folder> [call_id ...]
// Makes a temporary "reception" login with a random password, takes the screenshots with a hidden Edge window
// (2x resolution), then deletes the login again. Nothing is clicked except opening pages and calls.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadUsers, saveUsers, setPassword } from '../dashboard/auth.mjs';

const [out, ...calls] = process.argv.slice(2);
if (!out) { console.log('usage: node tools/reel-capture.mjs <out-folder> [call_id ...]'); process.exit(1); }
mkdirSync(out, { recursive: true });
const BASE = 'http://127.0.0.1:4300';
const USER = 'zz-reel-capture', PW = randomBytes(18).toString('base64url');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

saveUsers(setPassword({ ...loadUsers() }, USER, PW, 'reception'));
const profile = path.join(tmpdir(), 'reel-capture-' + Date.now());
let edge;
try {
  const lr = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ username: USER, password: PW }) });
  const sid = /sid=([^;]+)/.exec(lr.headers.get('set-cookie') || '')?.[1];
  if (!sid) throw new Error('login failed: HTTP ' + lr.status);

  edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + profile, '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  let ver; for (let i = 0; i < 40 && !ver; i++) { await sleep(250); ver = await fetch('http://127.0.0.1:9333/json/version').then((r) => r.json()).catch(() => null); }
  const tgt = await fetch('http://127.0.0.1:9333/json/new?about:blank', { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(tgt.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } });
  const cdp = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, (d) => d.error ? rej(new Error(method + ': ' + d.error.message)) : res(d.result)); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expr) => (await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  const shot = async (file, clip) => { const r = await cdp('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 2 } } : {}) }); writeFileSync(path.join(out, file), Buffer.from(r.data, 'base64')); console.log('saved ' + file); };

  await cdp('Page.enable'); await cdp('Network.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 2, mobile: false });
  await cdp('Network.setCookie', { name: 'sid', value: sid, domain: '127.0.0.1', path: '/', httpOnly: true });
  await cdp('Page.navigate', { url: BASE + '/' }); await sleep(1500);
  await js(`localStorage.setItem('privacy','1'); localStorage.setItem('view','today'); localStorage.setItem('theme','light'); true`);
  await cdp('Page.navigate', { url: BASE + '/' }); await sleep(3000);
  if (!(await js(`!!document.querySelector('.nav')`))) throw new Error('dashboard did not open (login?)');
  await shot('today.png');
  await js(`document.querySelector('button[data-view="calls"]').click(); true`); await sleep(2500);
  await shot('calls-list.png');
  // the table of calls (rows), scrolled into view
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 3000, deviceScaleFactor: 2, mobile: false }); await sleep(1200);
  const tb = await js(`(() => { const r = document.querySelector('tr[data-call]'); if (!r) return null; const t = r.closest('table'); const b = t.getBoundingClientRect(); const y = Math.max(0, b.y - 90); return { x: Math.max(0, b.x - 24), y, width: b.width + 48, height: Math.min(b.height + 110, 1400) }; })()`);
  if (tb) await shot('calls-table.png', tb);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 2, mobile: false }); await sleep(800);
  for (const c of calls) {
    const ok = await js(`(() => { const r = document.querySelector('[data-call="${c}"]'); if (!r) return false; r.click(); return true; })()`);
    if (!ok) { console.log('call ' + c + ' not in the list'); continue; }
    await sleep(2500);
    await shot(`call-${c}.png`);
    const box = await js(`(() => { const ch = document.querySelector('.chat'); if (!ch) return null; let d = ch; while (d.parentElement && d.getBoundingClientRect().width < 300) d = d.parentElement;
      d = ch.closest('dialog,[role=dialog],.drawer,.sheet,aside') || d; d.scrollTop = 0; const b = d.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
    if (box) await shot(`call-${c}-panel.png`, box);
    // the transcript part ("What was said"), scrolled into view
    const tbox = await js(`(() => { const ch = document.querySelector('.chat'); ch.scrollIntoView({block:'start'}); const b = ch.getBoundingClientRect(); return { x: b.x, y: Math.max(0,b.y-40), width: b.width, height: Math.min(b.height+40, innerHeight - Math.max(0,b.y-40)) }; })()`);
    await sleep(400); await shot(`call-${c}-transcript.png`, tbox);
    await js(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); (document.querySelector('dialog[open]')||{}).close?.(); true`); await sleep(800);
  }
  ws.close();
} finally {
  const u = loadUsers(); delete u[USER]; saveUsers(u);   // the temporary login is always removed
  console.log('temporary login removed');
  if (edge) edge.kill();
  await sleep(800); try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
