// Online clinic onboarding (2026-11-27): invite links, saved forms, one-click setup.
// Files live in dashboard/onboarding-data/ (never in the database the dashboard reads):
//   invites.json            [{ id, label, token_sha256, created_at, expires_at, submission_id }]
//   submissions/<id>.json   { id, invite_id, label, status: submitted|applied|failed, form, submitted_at, applied_at, result }
// The invite token itself is shown once to the owner and stored only as a hash.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(here, 'onboarding-data'), SUBS = path.join(DIR, 'submissions'), INV = path.join(DIR, 'invites.json');
mkdirSync(SUBS, { recursive: true });
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const loadInvites = () => (existsSync(INV) ? JSON.parse(readFileSync(INV, 'utf8')) : []);
const saveInvites = (a) => writeFileSync(INV, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 });
const subFile = (id) => path.join(SUBS, String(id).replace(/[^a-z0-9-]/gi, '') + '.json');
const loadSub = (id) => (existsSync(subFile(id)) ? JSON.parse(readFileSync(subFile(id), 'utf8')) : null);
const saveSub = (s) => writeFileSync(subFile(s.id), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });

export function createInvite(label) {
  const token = randomBytes(18).toString('base64url');
  const inv = { id: randomBytes(6).toString('hex'), label: String(label || 'New clinic').slice(0, 80), token_sha256: sha(token),
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 14 * 864e5).toISOString(), submission_id: null };
  const all = loadInvites(); all.push(inv); saveInvites(all);
  return { ...inv, token };
}
export function findInvite(token) {
  if (!token || String(token).length < 16) return null;
  const inv = loadInvites().find((x) => x.token_sha256 === sha(token));
  if (!inv || Date.parse(inv.expires_at) < Date.now()) return null;
  const sub = inv.submission_id ? loadSub(inv.submission_id) : null;
  return { inv, sub };
}
// A clinic may send its form again (corrections) until it has been set up.
export function saveSubmission(token, form) {
  const found = findInvite(token);
  if (!found) return { ok: false, error: 'This link is not valid or has expired. Ask for a new link.' };
  if (found.sub?.status === 'applied') return { ok: false, error: 'Your clinic is already set up. Please contact us for changes.' };
  if (!form || typeof form !== 'object' || !String(form.clinic?.name || '').trim()) return { ok: false, error: 'Please fill in at least the clinic name.' };
  const id = found.sub?.id || randomBytes(6).toString('hex');
  const sub = { id, invite_id: found.inv.id, label: found.inv.label, status: 'submitted', form, submitted_at: new Date().toISOString(),
    applied_at: null, result: null, versions: (found.sub?.versions || 0) + 1 };
  saveSub(sub);
  if (!found.inv.submission_id) { const all = loadInvites(); const i = all.find((x) => x.id === found.inv.id); i.submission_id = id; saveInvites(all); }
  return { ok: true, id };
}
export function listOnboarding() {
  const subs = existsSync(SUBS) ? readdirSync(SUBS).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(path.join(SUBS, f), 'utf8'))) : [];
  return loadInvites().map((inv) => {
    const s = subs.find((x) => x.id === inv.submission_id);
    return { invite_id: inv.id, label: inv.label, created_at: inv.created_at, expires_at: inv.expires_at,
      submission: s ? { id: s.id, clinic: s.form?.clinic?.name || '', status: s.status, submitted_at: s.submitted_at, applied_at: s.applied_at, versions: s.versions } : null };
  }).reverse();
}
export const getSubmission = (id) => loadSub(id);
// One click: run the setup script on this form (existing, audited platform actions only).
export function applySubmission(id, actor) {
  const s = loadSub(id); if (!s) return { ok: false, error: 'not found' };
  const tmp = subFile(id);
  const r = spawnSync(process.execPath, [path.join(here, '..', 'tools', 'onboard-apply.mjs'), tmp], { encoding: 'utf8', timeout: 90000 });
  let out; try { out = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { out = { ok: false, errors: [(r.stderr || r.stdout || 'The setup did not answer.').slice(0, 400)] }; }
  s.status = out.ok ? 'applied' : 'failed'; s.applied_at = new Date().toISOString(); s.applied_by = actor; s.result = out;
  saveSub(s);
  return { ok: !!out.ok, result: out };
}
