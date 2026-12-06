// Backup lock (2026-11-28): AES-256-GCM with a random key kept OUTSIDE the backups folder.
// Key file: %USERPROFILE%\clinic-backup-key\backup.key (32 random bytes). It is never printed.
// WITHOUT THIS KEY THE BACKUPS CANNOT BE OPENED: keep a copy on a pendrive / private drive.
// File format: "CLINICBK1" (9 bytes) + iv (12) + tag (16) + encrypted data.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const KEY_FILE = path.join(homedir(), 'clinic-backup-key', 'backup.key');
const MAGIC = Buffer.from('CLINICBK1');

export function loadKey({ create = false, backupsDir } = {}) {
  if (existsSync(KEY_FILE)) {
    const k = readFileSync(KEY_FILE);
    if (k.length !== 32) throw new Error('backup key file is damaged (wrong size)');
    return k;
  }
  if (!create) throw new Error('backup key not found at ' + KEY_FILE);
  // Never make a new key while locked backups exist: they would become unreadable.
  if (backupsDir && readdirSync(backupsDir).some((f) => f.endsWith('.enc')))
    throw new Error('backup key missing but locked backups exist: put the key file back at ' + KEY_FILE);
  mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  const k = randomBytes(32);
  writeFileSync(KEY_FILE, k, { flag: 'wx' });
  return k;
}

export function encryptFile(src, dst, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(readFileSync(src)), c.final()]);
  writeFileSync(dst, Buffer.concat([MAGIC, iv, c.getAuthTag(), body]));
}

export function decryptBuffer(buf, key) {
  if (!buf.subarray(0, 9).equals(MAGIC)) throw new Error('not a locked clinic backup');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(9, 21));
  d.setAuthTag(buf.subarray(21, 37));
  return Buffer.concat([d.update(buf.subarray(37)), d.final()]);   // throws if the key is wrong or the file was changed
}
