// Save the OmniDimension API key into the database (wa.app_secrets 'omnidim_api_key') WITHOUT printing it.
//   1. In OmniDimension: Settings → API keys → create a key, copy it.
//   2. Paste it alone into a text file, e.g. Desktop\omnidim-key.txt, and save.
//   3. node tools/save-omnidim-key.mjs "%USERPROFILE%\Desktop\omnidim-key.txt"
//   4. Delete the text file.
// Then WA-27 reads calls + minutes left every 30 minutes, and verifies each new call with OmniDimension.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

const file = process.argv[2] || path.join(homedir(), 'Desktop', 'omnidim-key.txt');
let key;
try { key = readFileSync(file, 'utf8').trim(); } catch { console.error('Could not read ' + file); process.exit(1); }
if (!/^[A-Za-z0-9._\-]{20,200}$/.test(key)) { console.error('That file does not look like an API key (one line, letters and numbers).'); process.exit(1); }
// check it works before saving
const r = await fetch('https://omnidim.io/api/v1/account/balance', { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } }).catch(() => null);
if (!r || !r.ok) { console.error('OmniDimension did not accept this key (status ' + (r ? r.status : 'no answer') + '). Nothing saved.'); process.exit(1); }
const sql = "INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('omnidim_api_key', :'k') ON CONFLICT (secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value, updated_at = now();";
const p = spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-v', 'ON_ERROR_STOP=1', '-q', '-v', 'k=' + key],
  { input: sql + '\n', encoding: 'utf8' });
if (p.status !== 0) { console.error('Saving failed:', (p.stderr || '').replace(key, '***').trim()); process.exit(1); }
console.log('OmniDimension API key checked and saved. You can delete ' + file + ' now.');
