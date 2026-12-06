// Builds WA-98 "Fix Template Text at Meta": a manual standalone workflow that EDITS already-submitted
// templates at Meta (POST /{meta_template_id} with the correct BODY text from tools/template-defs.mjs).
// Meta re-reviews an edited template; approved templates can be edited once per 24h.
// Usage: node tools/gen-template-edit.mjs '<json map template_name -> meta_template_id>'
import { writeFileSync, mkdirSync } from 'node:fs';
import { TEMPLATES } from './template-defs.mjs';

const ids = JSON.parse(process.argv[2] || '{}');
const items = TEMPLATES.filter((t) => ids[t.template_name]).map((t) => ({
  template_name: t.template_name, meta_template_id: ids[t.template_name],
  body: { components: [{ type: 'BODY', text: t.body_text, ...(t.variable_examples.length ? { example: { body_text: [t.variable_examples] } } : {}) }] },
}));
if (!items.length) { console.error('no templates matched'); process.exit(1); }

const wf = {
  id: 'WA98TemplateFix1', name: 'WA-98 Fix Template Text at Meta (manual)', active: false,
  settings: { executionOrder: 'v1', saveManualExecutions: true },
  nodes: [
    { id: 'n1', name: 'Run', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'n2', name: 'Templates To Fix', type: 'n8n-nodes-base.code', typeVersion: 2, position: [220, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: 'return ' + JSON.stringify(items) + '.map(j => ({ json: j }));' } },
    { id: 'n3', name: 'Edit at Meta', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [440, 0],
      credentials: { whatsAppApi: { id: '1EGLXGUoDlIZHUVe', name: 'WhatsApp account 2' } }, onError: 'continueRegularOutput',
      parameters: { method: 'POST', url: "={{ 'https://graph.facebook.com/v27.0/' + $json.meta_template_id }}",
        authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi',
        sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
        options: { timeout: 30000, batching: { batch: { batchSize: 1, batchInterval: 1500 } },
          response: { response: { fullResponse: true, neverError: true } } } } },
    { id: 'n4', name: 'Summary', type: 'n8n-nodes-base.code', typeVersion: 2, position: [660, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: `
const src = $('Templates To Fix').all();
return $input.all().map((r, i) => { const b = r.json.body || {};
  return { json: { template: src[i].json.template_name, status: r.json.statusCode, success: b.success === true,
    error: b.error ? (b.error.code + ' ' + (b.error.error_user_msg || b.error.message)) : '' } }; });` } },
  ],
  connections: {
    'Run': { main: [[{ node: 'Templates To Fix', type: 'main', index: 0 }]] },
    'Templates To Fix': { main: [[{ node: 'Edit at Meta', type: 'main', index: 0 }]] },
    'Edit at Meta': { main: [[{ node: 'Summary', type: 'main', index: 0 }]] },
  },
  pinData: {},
};
mkdirSync('deploy/cli-import', { recursive: true });
writeFileSync('deploy/cli-import/WA-98.json', JSON.stringify(wf, null, 2), 'utf8');
console.log('wrote deploy/cli-import/WA-98.json for', items.length, 'templates');
