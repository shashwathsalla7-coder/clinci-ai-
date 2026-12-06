// Writes db/005_fix_template_emoji.sql: restores the correct UTF-8 body text (emojis) for every
// style template in wa.template_catalog and wa.whatsapp_templates from tools/template-defs.mjs.
// Root cause: the seed was once piped into psql from Windows PowerShell, which re-encoded the
// UTF-8 emojis as Windows-1252 ("✅" became "âœ…"). Load this file INSIDE the container
// (docker cp + psql -f) so the bytes are never re-encoded.
import { writeFileSync } from 'node:fs';
import { TEMPLATES } from './template-defs.mjs';

const lines = ["SET client_encoding TO 'UTF8';", 'BEGIN;'];
for (const t of TEMPLATES) {
  const q = '$tpl$' + t.body_text + '$tpl$';
  lines.push(`UPDATE wa.template_catalog SET body_text = ${q} WHERE template_name = '${t.template_name}' AND body_text IS DISTINCT FROM ${q};`);
  lines.push(`UPDATE wa.whatsapp_templates SET body_text = ${q} WHERE template_name = '${t.template_name}' AND body_text IS DISTINCT FROM ${q};`);
}
lines.push("DO $$ BEGIN IF EXISTS (SELECT 1 FROM wa.template_catalog WHERE body_text ~ '(â|ð|Ã|Â)') THEN RAISE EXCEPTION 'still scrambled'; END IF; END $$;");
lines.push('COMMIT;');
writeFileSync('db/005_fix_template_emoji.sql', lines.join('\n') + '\n', 'utf8');
console.log('wrote db/005_fix_template_emoji.sql for', TEMPLATES.length, 'templates');
