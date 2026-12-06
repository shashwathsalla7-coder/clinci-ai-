// Permanent check (2026-11-28): the nightly privacy clean-up really empties old patient text.
//   node tools/privacy-cleanup-check.mjs
// Inside ONE transaction that is always rolled back (nothing is changed): makes one AI chat turn, one patient message
// and one call transcript look 400 days old, runs wa.fn_cleanup(), checks they were emptied and that a fresh one was not.
import { spawnSync } from 'node:child_process';

const sql = `
BEGIN;
CREATE TEMP TABLE pick AS
  SELECT (SELECT id FROM wa.ai_turns ORDER BY id DESC LIMIT 1) AS ai_old,
         (SELECT id FROM wa.ai_turns ORDER BY id DESC OFFSET 1 LIMIT 1) AS ai_new,
         (SELECT id FROM wa.inbound_messages WHERE text_body IS NOT NULL ORDER BY id DESC LIMIT 1) AS msg_old,
         (SELECT call_id FROM wa.voice_calls WHERE transcript IS NOT NULL ORDER BY started_at DESC LIMIT 1) AS call_old;
UPDATE wa.ai_turns SET started_at = now() - interval '400 days' WHERE id = (SELECT ai_old FROM pick);
UPDATE wa.ai_turns SET started_at = now() - interval '1 day' WHERE id = (SELECT ai_new FROM pick);
UPDATE wa.inbound_messages SET received_at = now() - interval '400 days' WHERE id = (SELECT msg_old FROM pick);
UPDATE wa.voice_calls SET started_at = now() - interval '400 days' WHERE call_id = (SELECT call_old FROM pick);
SELECT 'RESULT ' || wa.fn_cleanup('{}'::jsonb)::text;
SELECT 'CHECK ' || json_build_object(
  'ai_old_emptied', (SELECT user_content = '[deleted after retention period]' AND reply_text IS NULL AND messages = '[]'::jsonb FROM wa.ai_turns WHERE id = (SELECT ai_old FROM pick)),
  'ai_new_kept',    (SELECT user_content <> '[deleted after retention period]' FROM wa.ai_turns WHERE id = (SELECT ai_new FROM pick)),
  'msg_emptied',    (SELECT text_body IS NULL FROM wa.inbound_messages WHERE id = (SELECT msg_old FROM pick)),
  'call_emptied',   (SELECT transcript IS NULL FROM wa.voice_calls WHERE call_id = (SELECT call_old FROM pick)),
  'have_rows',      (SELECT ai_old IS NOT NULL AND ai_new IS NOT NULL AND msg_old IS NOT NULL AND call_old IS NOT NULL FROM pick))::text;
ROLLBACK;`;
const r = spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-q', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' });
if (r.status !== 0) { console.log('FAIL  clean-up check stopped: ' + r.stderr.trim().slice(0, 300)); process.exit(1); }
const line = (p) => (r.stdout.split('\n').find((l) => l.startsWith(p)) || '').slice(p.length);
console.log('clean-up said: ' + line('RESULT '));
const c = JSON.parse(line('CHECK ') || '{}');
const names = { have_rows: 'test rows found', ai_old_emptied: 'old WhatsApp AI chat emptied', ai_new_kept: 'recent AI chat kept',
  msg_emptied: 'old patient message text emptied', call_emptied: 'old call transcript emptied' };
let pass = 0;
for (const [k, n] of Object.entries(names)) { console.log((c[k] ? 'PASS  ' : 'FAIL  ') + n); if (c[k]) pass++; }
console.log(`\n${pass}/${Object.keys(names).length} passed (everything rolled back, no data changed)`);
process.exit(pass === Object.keys(names).length ? 0 : 1);
