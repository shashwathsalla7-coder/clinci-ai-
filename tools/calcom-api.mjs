// Generic Cal.com v2 call with the pilot clinic's stored key (never printed). For checking API shapes.
//   node tools/calcom-api.mjs GET "/v2/slots?eventTypeId=1&start=2026-11-16&end=2026-11-17&timeZone=Asia/Kolkata" 2024-09-04
//   node tools/calcom-api.mjs POST /v2/bookings 2024-08-13 body.json
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const [method = 'GET', path, version = '2024-08-13', bodyFile] = process.argv.slice(2);
const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c',
  "SELECT s.secret_value FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='pilot-clinic' AND s.secret_name='calcom_api_key'"], { encoding: 'utf8' });
const key = r.stdout.trim();
const res = await fetch('https://api.cal.com' + path, { method, headers: { Authorization: 'Bearer ' + key, 'cal-api-version': version, 'Content-Type': 'application/json' },
  body: bodyFile ? readFileSync(bodyFile, 'utf8') : undefined });
const text = await res.text();
console.log(res.status, text.slice(0, Number(process.env.MAX || 900)));
