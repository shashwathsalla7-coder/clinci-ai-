// Open a locked backup (only when you need to restore).
//   node "%USERPROFILE%\clinic-backups\tools\unlock-backup.mjs" <file.enc> [output file]
// Writes the normal file next to it (wa-db-....sql.gz or n8n-....sqlite). Delete that unlocked copy when finished.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { loadKey, decryptBuffer } from './backup-crypto.mjs';

const [src, out = src && src.replace(/\.enc$/, '')] = process.argv.slice(2);
if (!src || !src.endsWith('.enc')) { console.error('usage: node unlock-backup.mjs <file.enc> [output]'); process.exit(1); }
if (existsSync(out)) { console.error('output already exists, not overwriting: ' + out); process.exit(1); }
try {
  writeFileSync(out, decryptBuffer(readFileSync(src), loadKey()));
  console.log('unlocked: ' + out + '  (delete it when you are done)');
} catch (e) { console.error('could not unlock: ' + e.message); process.exit(1); }
