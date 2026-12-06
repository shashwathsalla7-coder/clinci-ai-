// Builds WA-99 "Template Status at Meta": manual standalone read-only workflow listing every template
// on the TEST WhatsApp Business Account with its status (APPROVED / PENDING / REJECTED).
import { writeFileSync, mkdirSync } from 'node:fs';
const WABA = '1111547874812779';
const wf = {
  id: 'WA99TemplateStat', name: 'WA-99 Template Status at Meta (manual, read-only)', active: false,
  settings: { executionOrder: 'v1', saveManualExecutions: true },
  nodes: [
    { id: 'n1', name: 'Run', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'n2', name: 'List Templates', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [220, 0],
      credentials: { whatsAppApi: { id: '1EGLXGUoDlIZHUVe', name: 'WhatsApp account 2' } }, onError: 'continueRegularOutput',
      parameters: { method: 'GET', url: `https://graph.facebook.com/v27.0/${WABA}/message_templates?fields=name,status,category,rejected_reason&limit=100`,
        authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi',
        options: { timeout: 30000, response: { response: { fullResponse: true, neverError: true } } } } },
    { id: 'n3', name: 'Summary', type: 'n8n-nodes-base.code', typeVersion: 2, position: [440, 0],
      parameters: { mode: 'runOnceForAllItems', jsCode: `
const b = $input.first().json.body || {};
if (b.error) return [{ json: { tpl: 'ERROR', st: b.error.code + ' ' + b.error.message } }];
return (b.data || []).map(t => ({ json: { tpl: t.name, st: t.status + (t.rejected_reason && t.rejected_reason !== 'NONE' ? ' ' + t.rejected_reason : '') } }));` } },
  ],
  connections: { 'Run': { main: [[{ node: 'List Templates', type: 'main', index: 0 }]] },
    'List Templates': { main: [[{ node: 'Summary', type: 'main', index: 0 }]] } },
  pinData: {},
};
mkdirSync('deploy/cli-import', { recursive: true });
writeFileSync('deploy/cli-import/WA-99.json', JSON.stringify(wf, null, 2), 'utf8');
console.log('wrote deploy/cli-import/WA-99.json');
