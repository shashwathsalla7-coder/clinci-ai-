// One simple operator command for the clinic steps of the playbook (2026-11-28). Needs Docker (wa-postgres) running.
// Every change goes through the audited platform actions (wa.fn_platform_action) and is written to the audit log.
//
//   node tools/clinic.mjs list                                              all clinics
//   node tools/clinic.mjs info <clinic>                                     doctors, WhatsApp numbers, mode, AI on/off
//   node tools/clinic.mjs add-doctor <clinic> <doctor_key> "<Dr Name>" <calendar_event_id>
//   node tools/clinic.mjs register-whatsapp <clinic> <whatsapp_account_id> <phone_number_id> "<+91 number>"
//   node tools/clinic.mjs ai <clinic> on|off                                WhatsApp chatbot
//   node tools/clinic.mjs go-live <clinic> "<owner who gave the written OK>" --confirm
//   node tools/clinic.mjs pause <clinic> "<reason>"   /   resume <clinic>   stop / restart everything for one clinic
//
// <clinic> is the short name (slug), e.g. pilot-clinic. Nothing here prints keys or passwords.
import { spawnSync } from 'node:child_process';

const [cmd, slug, ...rest] = process.argv.slice(2);
const psql = (q, j) => spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', ...(j ? ['-v', 'j=' + j] : [])], { input: q, encoding: 'utf8' });
const one = (q, j) => { const r = psql(q, j); if (r.status !== 0) { console.log('PROBLEM: ' + (r.stderr || '').trim().slice(0, 300) + '\n(Is Docker running?)'); process.exit(1); } return r.stdout.trim(); };
const action = (p) => { const res = JSON.parse(one("SELECT wa.fn_platform_action(:'j'::jsonb)::text;\n", JSON.stringify({ ...p, clinic_slug: slug, actor: 'operator (tools/clinic.mjs)' })));
  console.log(res.ok ? 'OK' : 'NOT DONE: ' + res.error + (res.hint ? ' (' + res.hint + ')' : '') + (res.detail ? ' - ' + res.detail : ''));
  return res; };
const need = (n, usage) => { if (!slug || rest.length < n) { console.log('usage: node tools/clinic.mjs ' + usage); process.exit(1); } };
const clinicId = () => { const id = one("SELECT clinic_id FROM wa.clinic_config WHERE clinic_slug = :'j';\n", slug); if (!id) { console.log('No clinic called "' + slug + '". Try: node tools/clinic.mjs list'); process.exit(1); } return id; };

if (cmd === 'list') {
  console.log(one("SELECT string_agg(format('%-28s %-8s mode %s', clinic_slug, CASE WHEN active THEN 'on' ELSE 'PAUSED' END, wa.clinic_environment(clinic_id)), E'\\n' ORDER BY clinic_id) FROM wa.clinic_config;"));
} else if (cmd === 'info') {
  need(0, 'info <clinic>'); const id = clinicId();
  console.log(one(`SELECT format(E'%s (id %s)  %s  mode %s  chatbot %s', c.clinic_name, c.clinic_id, CASE WHEN c.active THEN 'on' ELSE 'PAUSED' END, wa.clinic_environment(c.clinic_id),
      CASE WHEN COALESCE((wa.setting('ai_receptionist', c.clinic_id)->>'enabled')::boolean, false) THEN 'ON' ELSE 'off' END)
    || COALESCE(E'\\nDoctors:  ' || (SELECT string_agg(d.doctor_key || ' = ' || d.display_name || ' (calendar ' || COALESCE(d.calcom_event_type_id::text, 'NOT LINKED') || ')' || CASE WHEN d.active THEN '' ELSE ' [off]' END, ', ') FROM wa.doctors d WHERE d.clinic_id = c.clinic_id), E'\\nDoctors:  none yet')
    || COALESCE(E'\\nWhatsApp: ' || (SELECT string_agg(a.environment || ' ' || COALESCE(a.display_phone_number, a.phone_number_id) || CASE WHEN a.enabled THEN ' (on)' ELSE ' (off)' END
         || CASE WHEN a.environment = 'LIVE' THEN COALESCE(', live OK by ' || a.live_authorized_by, ', not yet live') ELSE '' END
         || ', templates approved ' || (SELECT count(*) FILTER (WHERE t.approval_status = 'APPROVED') || '/' || count(*) FROM wa.whatsapp_templates t WHERE t.account_id = a.account_id), '; ')
       FROM wa.whatsapp_accounts a WHERE a.clinic_id = c.clinic_id), E'\\nWhatsApp: no number registered')
    FROM wa.clinic_config c WHERE c.clinic_id = ${id};`));
} else if (cmd === 'add-doctor') {
  need(3, 'add-doctor <clinic> <doctor_key> "<Dr Name>" <calendar_event_id>');
  const [key, name, ev] = rest;
  if (!/^[a-z]{2,20}$/.test(key) || !/^\d+$/.test(ev)) { console.log('doctor_key = small letters only (e.g. ravi); calendar_event_id = numbers only'); process.exit(1); }
  action({ action: 'add_doctor', doctor_key: key, display_name: name, calcom_event_type_id: ev });
} else if (cmd === 'register-whatsapp') {
  need(3, 'register-whatsapp <clinic> <whatsapp_account_id> <phone_number_id> "<+91 number>"');
  const [waba, pid, disp] = rest;
  if (!/^\d{6,20}$/.test(waba) || !/^\d{6,20}$/.test(pid)) { console.log('the two IDs are long numbers from WhatsApp Manager (only digits)'); process.exit(1); }
  const r = action({ action: 'register_whatsapp', environment: 'LIVE', waba_id: waba, phone_number_id: pid, display_phone_number: disp });
  if (r.ok) console.log(`Registered (switched OFF until go-live). ${r.templates_added} templates copied as drafts.\nNext: node tools/whatsapp-setup.mjs ${slug} check LIVE`);
} else if (cmd === 'ai') {
  need(1, 'ai <clinic> on|off'); const id = clinicId();
  if (!['on', 'off'].includes(rest[0])) { console.log('say on or off'); process.exit(1); }
  if (rest[0] === 'on' && one("SELECT count(*) FROM wa.app_secrets WHERE secret_name = 'anthropic_api_key';") === '0') { console.log('NOT DONE: the AI key is not saved yet (playbook part 5, step 1)'); process.exit(1); }
  const cur = JSON.parse(one(`SELECT COALESCE(wa.setting('ai_receptionist', ${id}), '{}'::jsonb)::text;`));
  action({ action: 'set_clinic_setting', setting_key: 'ai_receptionist', setting_value: { ...cur, enabled: rest[0] === 'on' } });
} else if (cmd === 'go-live') {
  need(1, 'go-live <clinic> "<owner who gave the written OK>" --confirm');
  if (!rest.includes('--confirm')) { console.log('Real patients will get messages. Only with the owner\'s WRITTEN OK. Add --confirm to do it.'); process.exit(1); }
  const r = action({ action: 'authorize_live', confirm: true, authorized_by: rest[0] });
  if (r.ok) console.log('This clinic is now LIVE (mode ' + r.environment + '). Platform master switch must also be on for messages to leave.');
} else if (cmd === 'pause' || cmd === 'resume') {
  need(0, cmd + ' <clinic>' + (cmd === 'pause' ? ' "<reason>"' : ''));
  action({ action: 'set_clinic_active', active: cmd === 'resume', reason: rest[0] || cmd });
} else {
  console.log(readUsage());
}
function readUsage() { return 'commands: list | info | add-doctor | register-whatsapp | ai | go-live | pause | resume   (see the top of tools/clinic.mjs)'; }
