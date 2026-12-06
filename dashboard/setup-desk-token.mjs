// One-time: create the front-desk token the dashboard uses for "Doctor away" (WA-24) and save it in dashboard/.env.
//   node dashboard/setup-desk-token.mjs [clinic_slug]     (default pilot-clinic)
// Only its SHA-256 is stored in the database. Running it again replaces the token. Never printed.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const slug = process.argv[2] || 'pilot-clinic';
if (!/^[a-z0-9-]+$/.test(slug)) { console.error('bad clinic slug'); process.exit(1); }
const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c',
  `SELECT wa.fn_rotate_desk_token('${slug}')`], { encoding: 'utf8' });
const token = (r.stdout || '').trim();
if (r.status !== 0 || token.length < 20) { console.error('failed:', (r.stderr || '').trim()); process.exit(1); }
const envFile = new URL('./.env', import.meta.url);
const lines = (existsSync(envFile) ? readFileSync(envFile, 'utf8') : '').split(/\r?\n/).filter((l) => l && !l.startsWith('DESK_TOKEN=') && !l.startsWith('DESK_CLINIC='));
lines.push('DESK_TOKEN=' + token, 'DESK_CLINIC=' + slug);
if (!lines.some((l) => l.startsWith('N8N_URL='))) lines.push('N8N_URL=http://localhost:5678');
writeFileSync(envFile, lines.join('\n') + '\n');
console.log('desk token created for ' + slug + ' and saved in dashboard/.env');
