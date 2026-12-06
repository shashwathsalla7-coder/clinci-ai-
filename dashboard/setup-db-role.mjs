// One-time: give the read-only role wa_dashboard a random password and save it in dashboard/.env (never printed).
//   node dashboard/setup-db-role.mjs
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
const envFile = new URL('./.env', import.meta.url);
if (existsSync(envFile) && readFileSync(envFile, 'utf8').includes('PGPASSWORD=')) { console.log('.env already exists, nothing to do'); process.exit(0); }
const pw = randomBytes(24).toString('base64url');
const r = spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-v', 'ON_ERROR_STOP=1', '-q'],
  { input: `ALTER ROLE wa_dashboard PASSWORD '${pw}';\n`, encoding: 'utf8' });
if (r.status !== 0) { console.error('failed:', r.stderr); process.exit(1); }
writeFileSync(envFile, `PGHOST=127.0.0.1\nPGPORT=5433\nPGDATABASE=whatsapp_automation\nPGUSER=wa_dashboard\nPGPASSWORD=${pw}\nDASHBOARD_PORT=4300\n`);
console.log('password set, dashboard/.env written');
