// Builds WA-98b "Submit Templates to Meta": a manual standalone workflow that creates the given DRAFT templates
// of one clinic at Meta (payloads come from wa.fn_templates_to_submit, so buttons/examples match the DB exactly).
// Usage: node tools/gen-template-submit.mjs <clinic_slug> <name1,name2,...>
// After running it, record results with: node tools/gen-template-submit.mjs --record <n8n raw output file>
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const sql = (q) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-c', q], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('SQL failed: ' + r.stderr.trim());
  return r.stdout.trim();
};

if (process.argv[2] === '--record') {
  const s = readFileSync(process.argv[3], 'utf8');
  const rows = [...s.matchAll(/"sub_template_id":\s*(\d+),\s*"sub_name":\s*"([^"]+)",\s*"sub_status":\s*(\d+),\s*"sub_meta_id":\s*"([^"]*)",\s*"sub_meta_status":\s*"([^"]*)",\s*"sub_error":\s*"([^"]*)"/g)];
  for (const [, id, name, http, metaId, st, err] of rows) {
    const p = JSON.stringify({ template_id: Number(id), meta_template_id: metaId, status: st, error: err }).replace(/'/g, "''");
    const r = JSON.parse(sql(`SELECT wa.fn_record_template_submission('${p}'::jsonb)::text`));
    console.log(http, name, r.submitted ? 'SUBMITTED → ' + r.status : 'FAILED: ' + r.error);
  }
  console.log('recorded', rows.length);
  process.exit(0);
}

const [slug, names] = process.argv.slice(2);
if (!slug || !names) { console.error('usage: node tools/gen-template-submit.mjs <clinic_slug> <name1,name2,...>'); process.exit(1); }
const only = JSON.stringify(names.split(','));
const res = JSON.parse(sql(`SELECT wa.fn_templates_to_submit(jsonb_build_object('clinic_slug','${slug}','environment','TEST_API','only','${only}'::jsonb))::text`));
if (!res.ok || !res.count) { console.error('nothing to submit', res.error || ''); process.exit(1); }
const items = res.templates.map((t) => ({ template_id: t.template_id, url: t.url, name: t.body.name, body: t.body }));

const wf = {
  id: 'WA98SubmitTpl001', name: 'WA-98b Submit Templates to Meta (manual)', active: false,
  settings: { executionOrder: 'v1', saveManualExecutions: true },
  nodes: [
    { id: 'n1', name: 'Run', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'n2', name: 'Templates', type: 'n8n-nodes-base.code', typeVersion: 2, position: [220, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: 'return ' + JSON.stringify(items) + '.map(j => ({ json: j }));' } },
    { id: 'n3', name: 'Create at Meta', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [440, 0],
      credentials: { whatsAppApi: { id: '1EGLXGUoDlIZHUVe', name: 'WhatsApp account 2' } }, onError: 'continueRegularOutput',
      parameters: { method: 'POST', url: '={{ $json.url }}', authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi',
        sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
        options: { timeout: 30000, batching: { batch: { batchSize: 1, batchInterval: 1500 } }, response: { response: { fullResponse: true, neverError: true } } } } },
    { id: 'n4', name: 'Summary', type: 'n8n-nodes-base.code', typeVersion: 2, position: [660, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: `
const src = $('Templates').all();
return $input.all().map((r, i) => { const b = r.json.body || {}; const e = b.error || {};
  return { json: { sub_template_id: src[i].json.template_id, sub_name: src[i].json.name, sub_status: r.json.statusCode || 0,
    sub_meta_id: b.id ? String(b.id) : '', sub_meta_status: b.status || '',
    sub_error: b.id ? '' : String(e.error_user_msg || e.message || 'no response').replace(/["\\\\\\n]/g, ' ').slice(0, 200) } }; });` } },
  ],
  connections: { 'Run': { main: [[{ node: 'Templates', type: 'main', index: 0 }]] },
    'Templates': { main: [[{ node: 'Create at Meta', type: 'main', index: 0 }]] },
    'Create at Meta': { main: [[{ node: 'Summary', type: 'main', index: 0 }]] } },
  pinData: {},
};
mkdirSync('deploy/cli-import', { recursive: true });
writeFileSync('deploy/cli-import/WA-98b.json', JSON.stringify(wf, null, 2), 'utf8');
console.log('wrote deploy/cli-import/WA-98b.json for', items.map((i) => i.name).join(', '));
