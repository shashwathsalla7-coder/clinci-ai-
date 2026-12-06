// Operator command for WA-09 Clinic WhatsApp Setup (runs on this PC; the admin token is read from the DB, never printed).
//   node tools/whatsapp-setup.mjs <clinic_slug> <check|connect|submit_templates|fix_template|sync_status> [TEST_API|LIVE] [template,template,...]
// Examples:
//   node tools/whatsapp-setup.mjs pilot-clinic check
//   node tools/whatsapp-setup.mjs new-clinic connect
//   node tools/whatsapp-setup.mjs new-clinic submit_templates
//   node tools/whatsapp-setup.mjs new-clinic fix_template TEST_API appointment_cancelled_friendly
import { spawnSync } from 'node:child_process';

const [slug, action, environment = 'TEST_API', only] = process.argv.slice(2);
if (!slug || !action) { console.error('usage: node tools/whatsapp-setup.mjs <clinic_slug> <action> [TEST_API|LIVE] [templates]'); process.exit(1); }
const token = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c',
  "SELECT secret_value FROM wa.app_secrets WHERE secret_name='platform_admin_token'"], { encoding: 'utf8' }).stdout.trim();
// --wrong-token sends a wrong token on purpose (to check that WA-09 refuses it)
const res = await fetch((process.env.N8N_BASE_URL || 'http://localhost:5678') + '/webhook/wa/platform/whatsapp-setup', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (process.argv.includes('--wrong-token') ? 'wrong' : token) },
  body: JSON.stringify({ clinic_slug: slug, action, environment, only: only && !only.startsWith('--') ? only.split(',') : undefined }),
});
const text = await res.text();
let j; try { j = JSON.parse(text); } catch { j = { raw: text.slice(0, 300) }; }
console.log('HTTP', res.status, '| ok:', j.ok, j.error ? '| error: ' + j.error : '');
for (const line of (j.report || [])) console.log('  ' + line);
if (j.hint) console.log('  hint:', j.hint);
