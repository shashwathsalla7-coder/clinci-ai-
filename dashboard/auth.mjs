// Dashboard login (2026-11-24). Users live in dashboard/users.json (never in the database the dashboard reads):
//   { "<username>": { "role": "owner" | "reception" | "viewer", "salt": "...", "hash": "..." } }
// Passwords: scrypt (N=16384) with a random salt. Sessions: random 32-byte id in an HttpOnly, SameSite=Strict cookie,
// kept in memory (a restart logs everyone out), 12 hours. 5 wrong passwords → 15 minutes locked (per user and per address).
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const FILE = new URL('./users.json', import.meta.url);
// doctor: sees only their own calendar/calls, can say they are late or away. An owner can also be a doctor (doctor_key).
export const ROLES = ['owner', 'reception', 'doctor', 'viewer'];
const SESSION_MS = 12 * 3600e3, LOCK_MS = 15 * 60e3, MAX_FAILS = 5;

export const loadUsers = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {});
export const saveUsers = (u) => writeFileSync(FILE, JSON.stringify(u, null, 2) + '\n', { mode: 0o600 });
const hashOf = (password, salt) => scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');

export function setPassword(users, username, password, role, doctorKey = null) {
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw new Error('username: 3-32 characters, a-z 0-9 . _ -');
  if (String(password).length < 10) throw new Error('password: at least 10 characters');
  if (!ROLES.includes(role)) throw new Error('role must be one of ' + ROLES.join(', '));
  const salt = randomBytes(16).toString('hex');
  if (role === 'doctor' && !doctorKey) throw new Error('a doctor login needs the doctor (e.g. ram)');
  users[username] = { role, salt, hash: hashOf(password, salt), doctor_key: doctorKey || null, created_at: new Date().toISOString() };
  return users;
}

const sessions = new Map();   // id → { user, role, expires }
const fails = new Map();      // key → { n, until }
const locked = (k) => { const f = fails.get(k); return f && f.until > Date.now(); };
const fail = (k) => { const f = fails.get(k) || { n: 0, until: 0 }; f.n += 1; if (f.n >= MAX_FAILS) { f.until = Date.now() + LOCK_MS; f.n = 0; } fails.set(k, f); };

export function login(username, password, ip) {
  const u = String(username || '').toLowerCase().trim();
  if (locked('u:' + u) || locked('ip:' + ip)) return { ok: false, error: 'Too many wrong tries. Wait 15 minutes.' };
  const rec = loadUsers()[u];
  // same work whether or not the user exists (no way to guess usernames by timing)
  const calc = Buffer.from(hashOf(password, rec?.salt || 'no-such-user-salt'), 'hex');
  const good = rec && timingSafeEqual(calc, Buffer.from(rec.hash, 'hex'));
  if (!good) { fail('u:' + u); fail('ip:' + ip); return { ok: false, error: 'Wrong username or password.' }; }
  fails.delete('u:' + u);
  const id = randomBytes(32).toString('base64url');
  sessions.set(id, { user: u, role: rec.role, doctor_key: rec.doctor_key || null, expires: Date.now() + SESSION_MS });
  return { ok: true, id, user: u, role: rec.role, doctor_key: rec.doctor_key || null };
}

export function session(req) {
  const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]{20,})/.exec(req.headers.cookie || '');
  const s = m && sessions.get(m[1]);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(m[1]); return null; }
  return { ...s, id: m[1] };
}
export const logout = (req) => { const s = session(req); if (s) sessions.delete(s.id); };
export const cookie = (id, maxAgeSec) => `sid=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
export const SESSION_SECONDS = SESSION_MS / 1000;

// Owner's team page: list (no secrets), add, remove, link a doctor.
export const listUsers = () => Object.entries(loadUsers()).map(([name, u]) => ({ name, role: u.role, doctor_key: u.doctor_key || null, created_at: u.created_at }));
export function dropSessionsOf(username) { for (const [id, s] of sessions) if (s.user === username) sessions.delete(id); }
