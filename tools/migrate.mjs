// Database migrations in one ordered list (2026-12-01, bug audit #16).
//   node tools/migrate.mjs            show which files are applied
//   node tools/migrate.mjs --apply    apply the missing ones, in order, and record them
// Uses wa.schema_migrations. Every file is written to be safe to run again (CREATE OR REPLACE / IF NOT EXISTS).
// A fresh server database gets the same list through docker/dev/docker-compose.yml (docker-entrypoint-initdb.d).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ORDER = ['001_schema', '002_functions', '002b_ai_receptionist', '003_seed', '004_security',
  '005_fix_template_emoji', '006_dashboard_role', '007_doctor_status', '008_appointment_name', '009_owner_alert_template', '010_owner_alerts', '011_p2_fixes', '012_voice_multiclinic', '013_auto_visit_done'];
const DB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db');
const dx = (args, input) => spawnSync('docker', ['exec', '-i', 'wa-postgres', ...args], { encoding: 'utf8', input });
const psql = (q) => { const r = dx(['psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q]); if (r.status) throw new Error(r.stderr.trim().slice(0, 300)); return r.stdout.trim(); };

const done = new Set(psql('SELECT version FROM wa.schema_migrations').split('\n').filter(Boolean));
const missing = ORDER.filter((v) => !done.has(v));
for (const v of ORDER) console.log((done.has(v) ? 'applied  ' : 'MISSING  ') + v);
if (!process.argv.includes('--apply')) { console.log(missing.length ? `\n${missing.length} missing. Run with --apply.` : '\nAll applied.'); process.exit(0); }

for (const v of missing) {
  // copy into the container and run there (never pipe .sql through PowerShell: it breaks UTF-8, see RUNBOOK)
  const cp = spawnSync('docker', ['cp', path.join(DB, v + '.sql'), 'wa-postgres:/tmp/migrate.sql'], { encoding: 'utf8' });
  if (cp.status) throw new Error('copy failed: ' + cp.stderr);
  const r = dx(['psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '/tmp/migrate.sql']);
  if (r.status) { console.log(`FAILED ${v}: ${r.stderr.trim().slice(0, 300)}`); process.exit(1); }
  psql(`INSERT INTO wa.schema_migrations(version) VALUES ('${v}') ON CONFLICT DO NOTHING`);
  console.log('applied  ' + v);
}
console.log('done');
