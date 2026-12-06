// Save ONE doctor's own calendar (Cal.com) key, for a doctor whose booking type lives in a DIFFERENT calendar
// account than the clinic's key (db/012, wa.doctor_secrets). The key is never printed.
//   1. In that doctor's Cal.com account: Settings -> Developer -> API keys -> create a key, copy it.
//   2. Paste it alone into C:\Users\<you>\doctor-calendar-key.txt (NOT the OneDrive Desktop) and save.
//   3. node tools/save-doctor-calcom-key.mjs pilot-clinic ravi
//   4. The script checks the key can see that doctor's booking type, saves it, and deletes the text file.
// Not needed when the doctor's booking type is in the clinic's own calendar account (then the clinic key is used).
import { readFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

const [, , slug, doctorKey, fileArg] = process.argv;
if (!slug || !doctorKey) { console.error('Use: node tools/save-doctor-calcom-key.mjs <clinic-slug> <doctor-key>   e.g. pilot-clinic ravi'); process.exit(1); }
// default: C:\Users\<you>\doctor-calendar-key.txt (NOT the OneDrive Desktop: OneDrive would upload the key)
const file = fileArg || path.join(homedir(), 'doctor-calendar-key.txt');
let key;
try { key = readFileSync(file, 'utf8').trim(); } catch { console.error('Could not read ' + file); process.exit(1); }
if (!/^cal_[A-Za-z0-9_]{16,200}$/.test(key)) { console.error('That file does not look like a Cal.com key (one line starting with cal_).'); process.exit(1); }

const psql = (sql, vars = {}) => spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation',
  '-At', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`])], { input: sql + '\n', encoding: 'utf8' });
const d = psql(`SELECT d.doctor_id || '|' || d.calcom_event_type_id FROM wa.doctors d JOIN wa.clinic_config c USING (clinic_id)
                 WHERE c.clinic_slug = :'s' AND d.doctor_key = :'d' AND d.active;`, { s: slug, d: doctorKey });
const [doctorId, eventTypeId] = (d.stdout || '').trim().split('|');
if (!doctorId) { console.error(`No active doctor "${doctorKey}" in clinic "${slug}".`); process.exit(1); }

// the key must be able to read THIS doctor's booking type (proves it is the right account)
const r = await fetch(`https://api.cal.com/v2/event-types/${eventTypeId}`, {
  headers: { Authorization: 'Bearer ' + key, 'cal-api-version': '2024-06-14', Accept: 'application/json' } }).catch(() => null);
if (!r || !r.ok) { console.error(`This key cannot see ${doctorKey}'s booking type (status ${r ? r.status : 'no answer'}). Nothing saved.`); process.exit(1); }

const p = psql(`INSERT INTO wa.doctor_secrets(doctor_id, calcom_api_key) VALUES (:'id', :'k')
                ON CONFLICT (doctor_id) DO UPDATE SET calcom_api_key = EXCLUDED.calcom_api_key, updated_at = now();`, { id: doctorId, k: key });
if (p.status !== 0) { console.error('Saving failed:', (p.stderr || '').split(key).join('***').trim()); process.exit(1); }
try { unlinkSync(file); } catch { /* already gone */ }
console.log(`Calendar key for ${doctorKey} (${slug}) checked and saved. The text file was deleted.`);
