// Builds WA-97 "Template Gallery Test": a manual, standalone workflow that sends every
// approved style template ONCE to the operator's own allow-listed TEST number, using the
// TEST sender credential and the template example values. No DB writes, no sub-workflows,
// so it can run with `n8n execute` while everything else stays switched off.
// Usage: node tools/gen-template-gallery-test.mjs <to_phone>   → deploy/cli-import/WA-97.json
import { writeFileSync, mkdirSync } from 'node:fs';
import { TEMPLATES } from './template-defs.mjs';

const to = process.argv[2];
if (!/^\d{10,15}$/.test(to || '')) { console.error('usage: node tools/gen-template-gallery-test.mjs <to_phone_digits>'); process.exit(1); }
const PNID = '9000000000000002';            // TEST number (+1 555-143-0576)
const GRAPH = 'v27.0';
const CRED = { whatsAppApi: { id: '1EGLXGUoDlIZHUVe', name: 'WhatsApp account 2' } };

const only = process.argv[3] ? new RegExp(process.argv[3]) : null;
const items = TEMPLATES.filter((t) => !only || only.test(t.template_name)).map((t, i) => ({
  n: i + 1, template_name: t.template_name, style: t.style, category: t.category,
  body: { messaging_product: 'whatsapp', to, type: 'template',
    template: { name: t.template_name, language: { code: t.language },
      components: [{ type: 'body', parameters: t.variable_examples.map((v) => ({ type: 'text', text: String(v) })) }] } },
}));

const wf = {
  id: 'WA97GalleryTest1', name: 'WA-97 Template Gallery Test (manual, TEST number only)', active: false,
  settings: { executionOrder: 'v1', saveManualExecutions: true },
  nodes: [
    { id: 'n1', name: 'Run Test', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'n2', name: 'All 14 Templates', type: 'n8n-nodes-base.code', typeVersion: 2, position: [220, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: 'return ' + JSON.stringify(items) + '.map(j => ({ json: j }));' } },
    { id: 'n3', name: 'Send to Meta (TEST)', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [440, 0],
      credentials: CRED, onError: 'continueRegularOutput',
      parameters: { method: 'POST', url: `https://graph.facebook.com/${GRAPH}/${PNID}/messages`,
        authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi',
        sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
        options: { timeout: 30000, batching: { batch: { batchSize: 1, batchInterval: 2000 } },
          response: { response: { fullResponse: true, neverError: true } } } } },
    { id: 'n4', name: 'Summary', type: 'n8n-nodes-base.code', typeVersion: 2, position: [660, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: `
const src = $('All 14 Templates').all();
return $input.all().map((r, i) => {
  const b = r.json.body || {}; const s = src[i].json;
  return { json: { n: s.n, template: s.template_name, status: r.json.statusCode,
    wamid: b.messages?.[0]?.id ? 'yes' : 'no', error: b.error ? (b.error.code + ' ' + (b.error.error_data?.details || b.error.message)) : '' } };
});` } },
  ],
  connections: {
    'Run Test': { main: [[{ node: 'All 14 Templates', type: 'main', index: 0 }]] },
    'All 14 Templates': { main: [[{ node: 'Send to Meta (TEST)', type: 'main', index: 0 }]] },
    'Send to Meta (TEST)': { main: [[{ node: 'Summary', type: 'main', index: 0 }]] },
  },
  pinData: {},
};
mkdirSync('deploy/cli-import', { recursive: true });
writeFileSync('deploy/cli-import/WA-97.json', JSON.stringify(wf, null, 2));
console.log('wrote deploy/cli-import/WA-97.json with', items.length, 'templates');
