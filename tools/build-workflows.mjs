// Generates workflows/*.json (n8n 2.46.x) from one source.
//   node tools/build-workflows.mjs
// Placeholders replaced at deploy time (tools/deploy-workflows.mjs):
//   __WF_<KEY>__     workflow IDs of sub-workflows (e.g. __WF_WA-02__)
//   __CRED_<NAME>__  credential IDs (no secrets are ever stored here)
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODE } from './workflow-src/code.mjs';
import { TEST_CODE } from './workflow-src/test-code.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'workflows');
const ALL_CODE = { ...CODE, ...TEST_CODE };

export const CREDS = {
  postgres: { type: 'postgres',       id: '__CRED_WA_POSTGRES__', name: 'WA Postgres (whatsapp_automation)' },
  waTest:   { type: 'whatsAppApi',    id: '__CRED_WA_TEST__',     name: 'WA – TEST sender' },
  waLive:   { type: 'whatsAppApi',    id: '__CRED_WA_LIVE__',     name: 'WA – LIVE sender' },
  smtp:     { type: 'smtp',           id: '__CRED_SMTP__',        name: 'WA Alerts SMTP' },
};
// Multi-clinic: there are NO per-clinic n8n credentials. One platform WhatsApp
// token (TEST/LIVE) sends for every clinic's number; each clinic's Cal.com key
// lives in wa.clinic_secrets and is read at run time.
const cred = (c) => ({ [c.type]: { id: c.id, name: c.name } });
const uuid = (seed) => {
  const h = createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

class WF {
  constructor(key, name, { folder, errorWorkflow = true, description = '', settings = {} } = {}) {
    this.key = key; this.name = name; this.folder = folder; this.description = description;
    this.nodes = []; this.connections = {};
    this.settings = { executionOrder: 'v1', timezone: 'Asia/Kolkata', callerPolicy: 'workflowsFromSameOwner',
                      saveManualExecutions: true, saveExecutionProgress: false, ...settings };
    if (errorWorkflow) this.settings.errorWorkflow = '__WF_WA-04__';
  }
  add(node, col, row) {
    if (this.nodes.some((n) => n.name === node.name)) throw new Error(`${this.key}: duplicate node name ${node.name}`);
    node.id = uuid(this.key + '/' + node.name);
    node.position = [col * 260, row * 200];
    this.nodes.push(node);
    return node.name;
  }
  link(from, to, out = 0) {
    const c = (this.connections[from] ??= { main: [] });
    while (c.main.length <= out) c.main.push([]);
    c.main[out].push({ node: to, type: 'main', index: 0 });
  }
  chain(...names) { for (let i = 0; i < names.length - 1; i++) this.link(names[i], names[i + 1]); }
  toJSON() {
    return { name: this.name, nodes: this.nodes, connections: this.connections, settings: this.settings,
             pinData: {}, meta: { templateCredsSetupCompleted: false, clinicAutomationKey: this.key, folder: this.folder } };
  }
}

// ───────────────────────── node factories ─────────────────────────
const N = {
  start: (name = 'Start') => ({ name, type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, parameters: { inputSource: 'passthrough' } }),
  manual: (name = 'Run Test') => ({ name, type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} }),
  errorTrigger: (name) => ({ name, type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, parameters: {} }),
  everyMinutes: (name, m) => ({ name, type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2,
    parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: m }] } } }),
  daily: (name, hour, minute) => ({ name, type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2,
    parameters: { rule: { interval: [{ field: 'days', triggerAtHour: hour, triggerAtMinute: minute }] } } }),
  webhook: (wfKey, name, method, p, { raw = false } = {}) => ({ name, type: 'n8n-nodes-base.webhook', typeVersion: 2,
    webhookId: uuid('webhook/' + wfKey + '/' + name),
    parameters: { httpMethod: method, path: p, responseMode: 'responseNode', options: raw ? { rawBody: true } : {} } }),
  rawBody: (name = 'Raw Body') => ({ name, type: 'n8n-nodes-base.extractFromFile', typeVersion: 1.1,
    parameters: { operation: 'binaryToPropery', binaryPropertyName: 'data', destinationKey: 'raw_body_b64', options: {} } }),
  respondJson: (name, bodyExpr, code = 200) => ({ name, type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.4,
    parameters: { respondWith: 'json', responseBody: `={{ ${bodyExpr} }}`, options: { responseCode: code } } }),
  respondText: (name, textExpr, code = 200) => ({ name, type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.4,
    parameters: { respondWith: 'text', responseBody: textExpr, options: { responseCode: code,
      responseHeaders: { entries: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }] } } } }),
  code: (name, key) => {
    const c = ALL_CODE[key]; if (!c) throw new Error('unknown code ' + key);
    return { name, type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { mode: c.mode, jsCode: c.js.trim() }, notesInFlow: false, _codeKey: key };
  },
  // Every DB call is one SECURITY DEFINER function taking one jsonb argument.
  pg: (name, fn, expr, extra = {}) => {
    if (expr.includes('}}')) throw new Error(`pg ${name}: expression must not contain "}}" (Postgres node resolver)`);
    return { name, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, credentials: cred(CREDS.postgres),
      parameters: { operation: 'executeQuery', query: `SELECT wa.${fn}($1::jsonb) AS result;`,
                    options: { queryReplacement: `={{ [ JSON.stringify(${expr}) ] }}` } }, ...extra };
  },
  exec: (name, wfKey, { mode = 'each', onError, alwaysOutputData } = {}) => ({ name, type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2,
    parameters: { source: 'database', workflowId: { __rl: true, mode: 'id', value: `__WF_${wfKey}__` },
      workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
      mode, options: { waitForSubWorkflow: true } },
    ...(onError ? { onError } : {}), ...(alwaysOutputData ? { alwaysOutputData: true } : {}) }),
  ifTrue: (name, expr) => ({ name, type: 'n8n-nodes-base.if', typeVersion: 2.2,
    parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: uuid('if/' + name), leftValue: `={{ !!(${expr}) }}`, rightValue: '',
                     operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} } }),
  switchExpr: (name, outputs, expr) => ({ name, type: 'n8n-nodes-base.switch', typeVersion: 3.2,
    parameters: { mode: 'expression', numberOutputs: outputs, output: `={{ ${expr} }}` } }),
  noop: (name) => ({ name, type: 'n8n-nodes-base.noOp', typeVersion: 1, parameters: {} }),
  http: (name, { method = 'GET', url, credential, jsonBody, headers = [], timeout = 20000, neverError = true, onError = 'continueErrorOutput', retry }) => {
    const p = { method, url };
    if (!credential) p.authentication = 'none';     // auth header supplied per request (e.g. the clinic's own Cal.com key)
    else if (credential.type === 'whatsAppApi') Object.assign(p, { authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi' });
    else Object.assign(p, { authentication: 'genericCredentialType', genericAuthType: credential.type });
    if (headers.length) Object.assign(p, { sendHeaders: true, headerParameters: { parameters: headers.map(([n, v]) => ({ name: n, value: v })) } });
    if (jsonBody) Object.assign(p, { sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody });
    p.options = { timeout, response: { response: { fullResponse: neverError, neverError } } };
    return { name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, ...(credential ? { credentials: cred(credential) } : {}), parameters: p, onError,
             ...(retry ? { retryOnFail: true, maxTries: retry.tries, waitBetweenTries: retry.wait } : {}) };
  },
  email: (name) => ({ name, type: 'n8n-nodes-base.emailSend', typeVersion: 2.1, credentials: cred(CREDS.smtp),
    parameters: { resource: 'email', operation: 'send', fromEmail: 'clinic-alerts@example.com', toEmail: '={{ $json.to }}',
                  subject: '={{ $json.subject }}', emailFormat: 'text', text: '={{ $json.text }}', options: { appendAttribution: false } } }),
  note: (name, content, width = 420, height = 240) => ({ name, type: 'n8n-nodes-base.stickyNote', typeVersion: 1,
    parameters: { content, width, height } }),
};

const workflows = [];
const def = (...a) => { const w = new WF(...a); workflows.push(w); return w; };
const FIRST = (node, pathExpr) => `$('${node}').first().json${pathExpr}`;

// ═════════════════════ 00 - CORE ═════════════════════

// WA-02 Shared WhatsApp Message Engine
{
  const w = def('WA-02', 'WA-02 Shared WhatsApp Message Engine', { folder: '00 - CORE' });
  w.add(N.note('About', '## WA-02 Shared WhatsApp Message Engine\nEvery patient message goes through here.\n\n1. **Prepare Send** (DB): phone, consent, opt-out, account, template approval + variable count, test allow-list, LIVE switch, idempotency.\n2. Only `SEND` reaches Meta. TEST and LIVE use **separate credentials**.\n3. Timeouts = **uncertain** → never auto-resent; reconciled by WA-03 via `biz_opaque_callback_data`.\n\nInput: one item (see docs/ARCHITECTURE.md). Output: `{status, reason, retryable, log_id, whatsapp_message_id, ...}`', 560, 300), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const norm = w.add(N.code('Normalize Input', 'engineNormalize'), 1, 0);
  const prep = w.add(N.pg('Prepare Send', 'fn_prepare_send', '$json'), 2, 0);
  const build = w.add(N.code('Build Meta Request', 'engineBuildRequest'), 3, 0);
  const route = w.add(N.switchExpr('Route Decision', 3, "$json.prep.decision === 'SEND' ? ($json.prep.environment === 'LIVE' ? 1 : 0) : 2"), 4, 0);
  const body = "={{ JSON.stringify($json.request.body) }}";
  const sendT = w.add(N.http('Send to Meta (TEST sender)', { method: 'POST', url: '={{ $json.request.url }}', credential: CREDS.waTest, jsonBody: body }), 5, -1);
  const sendL = w.add(N.http('Send to Meta (LIVE sender)', { method: 'POST', url: '={{ $json.request.url }}', credential: CREDS.waLive, jsonBody: body }), 5, 1);
  const cls = w.add(N.code('Classify Meta Response', 'engineClassify'), 6, 0);
  const rec = w.add(N.pg('Record Send Result', 'fn_complete_send', '$json'), 7, 0);
  const resS = w.add(N.code('Result (sent)', 'engineResultSent'), 8, 0);
  const resN = w.add(N.code('Result (not sent)', 'engineResultNoSend'), 6, 2);
  const ret = w.add(N.noop('Return Result'), 9, 1);
  w.chain(s, norm, prep, build, route);
  w.link(route, sendT, 0); w.link(route, sendL, 1); w.link(route, resN, 2);
  for (const h of [sendT, sendL]) { w.link(h, cls, 0); w.link(h, cls, 1); }
  w.chain(cls, rec, resS, ret); w.link(resN, ret);
}

// WA-01 Event Router (Cal.com)
{
  // Successful runs are not saved: the Lookup Doctor output contains the clinic's Cal.com key.
  const w = def('WA-01', 'WA-01 Event Router (Cal.com)', { folder: '00 - CORE', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-01 Event Router (all clinics)\nOne endpoint for every clinic\'s Cal.com booking webhooks: `POST /webhook/wa/calcom`.\n\n- Verifies `x-cal-signature-256` (HMAC-SHA256 of the raw body, platform webhook secret) in the DB.\n- De-duplicates, answers Cal.com fast.\n- **Event type → doctor → clinic.** Re-fetches the booking with **that clinic\'s own Cal.com key** (authoritative state).\n- `wa.fn_apply_booking_state` decides: confirmation / cancellation / reschedule / nothing.\n- Unknown event type, suspended clinic or missing Cal.com key → alert + ignored.\n- MEETING_ENDED is logged only. Completion comes from staff (WA-30).\n\nSuccessful executions are not saved (they contain the clinic\'s Cal.com key).\nReplay a failed event: run the **Replay** trigger with `{ "event_id": 123 }`.', 600, 340), 0, -3);
  const hook = w.add(N.webhook('WA-01', 'Cal.com Webhook', 'POST', 'wa/calcom', { raw: true }), 0, 0);
  const raw = w.add(N.rawBody(), 1, 0);
  const ext = w.add(N.code('Extract Signature', 'calcomExtract'), 2, 0);
  const ver = w.add(N.pg('Verify Signature', 'fn_verify_signature', '$json'), 3, 0);
  const ok = w.add(N.ifTrue('Signature Valid?', '$json.result.valid === true'), 4, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'invalid signature' })", 401), 5, 1);
  const normE = w.add(N.code('Normalize Event', 'calcomNormalizeEvent'), 5, 0);
  const ping = w.add(N.ifTrue('Is Ping?', '$json.is_ping === true'), 6, 0);
  const pong = w.add(N.respondJson('Acknowledge Ping', "({ ok: true, ping: true })"), 7, -1);
  const recE = w.add(N.pg('Record Event (dedupe)', 'fn_record_webhook_event',
    "{ source: 'calcom', event_type: $json.trigger_event, dedupe_key: $json.dedupe_key, external_id: $json.booking_uid, payload: $json.summary, n8n_execution_id: $execution.id }"), 7, 0);
  const ack = w.add(N.respondJson('Acknowledge (200)', "({ received: true, duplicate: $json.result.is_duplicate })"), 8, 0);
  const should = w.add(N.ifTrue('Should Process?', '$json.result.should_process === true'), 9, 0);
  const dupe = w.add(N.noop('Duplicate (already handled)'), 10, 1);
  const isBk = w.add(N.ifTrue('Booking Event?', FIRST('Normalize Event', '.is_booking_event') + ' === true'), 10, 0);
  const ign = w.add(N.pg('Mark Ignored', 'fn_mark_webhook_event', "{ event_id: $json.result.event_id, status: 'ignored' }"), 11, 1);
  const whEv = w.add(N.code('Webhook Event', 'webhookEvent'), 11, 0);
  // replay entry
  const rs = w.add(N.start('Replay (event_id)'), 10, -2);
  const rl = w.add(N.pg('Load Event For Replay', 'fn_get_event_for_replay', "{ event_id: $json.event_id, actor: 'operator' }"), 11, -2);
  const ri = w.add(N.code('Replay Input', 'replayInput'), 12, -2);
  const ctx = w.add(N.noop('Event Context'), 12, 0);
  const look = w.add(N.pg('Lookup Doctor', 'fn_lookup_doctor', '{ event_type_id: $json.event_type_id }'), 13, 0);
  const merge = w.add(N.code('Merge Event Context', 'routerMergeContext'), 14, 0);
  const acct = w.add(N.ifTrue('Clinic Ready?', '$json.doctor_ok === true'), 15, 0);
  const getUrl = "={{ 'https://api.cal.com/v2/bookings/' + encodeURIComponent($json.booking_uid) }}";
  const calHeaders = [['cal-api-version', '2026-02-25'], ['Accept', 'application/json'],
                      ['Authorization', "={{ 'Bearer ' + $('Lookup Doctor').first().json.result.calcom_api_key }}"]];
  const gB = w.add(N.http('Get Booking (clinic Cal.com key)', { url: getUrl, credential: null, headers: calHeaders, timeout: 15000, neverError: false, retry: { tries: 3, wait: 3000 } }), 16, -1);
  const unk = w.add(N.pg('Alert Clinic Not Ready', 'fn_raise_alert',
    "{ severity: 'warning', clinic_id: $json.clinic_id, alert_type: 'calcom_event_not_routable', message: 'Cal.com event could not be routed to a clinic (' + $json.lookup_error + ') for event type ' + $json.event_type_id, dedupe_key: 'calcom_not_routable:' + $json.lookup_error + ':' + $json.event_type_id }"), 16, 3);
  const unkM = w.add(N.pg('Mark Ignored (unknown doctor)', 'fn_mark_webhook_event', "{ event_id: " + FIRST('Merge Event Context', '.event_id') + ", status: 'ignored' }"), 17, 3);
  const canon = w.add(N.code('Canonical Booking', 'calcomCanonical'), 17, 0);
  const fetched = w.add(N.ifTrue('Fetched?', '$json.fetch_ok === true'), 18, 0);
  const fFail = w.add(N.pg('Record Fetch Failure', 'fn_record_failure',
    "{ workflow_name: 'WA-01 Event Router (Cal.com)', node_name: 'Get Booking', clinic_id: " + FIRST('Merge Event Context', '.clinic_id') + ", error_class: $json.error_class || 'network', error_code: $json.http_status ? String($json.http_status) : null, error_message: $json.error + ' ' + $json.detail, is_retryable: $json.is_retryable !== false, webhook_event_id: $json.event_id, execution_id: $execution.id }"), 19, 1);
  const apply = w.add(N.pg('Apply Booking State', 'fn_apply_booking_state', '$json'), 19, 0);
  const sok = w.add(N.ifTrue('State OK?', '$json.result.ok === true'), 20, 0);
  const sFail = w.add(N.pg('Record State Failure', 'fn_record_failure',
    "{ workflow_name: 'WA-01 Event Router (Cal.com)', node_name: 'Apply Booking State', clinic_id: " + FIRST('Merge Event Context', '.clinic_id') + ", error_class: 'validation', error_message: $json.result.error, webhook_event_id: " + FIRST('Canonical Booking', '.event_id') + ", execution_id: $execution.id }"), 21, 1);
  const sub = w.add(N.code('Sub-workflow Input', 'subflowInput'), 21, 0);
  const act = w.add(N.switchExpr('Action', 4, "({ send_confirmation: 0, send_cancellation: 1, send_reschedule: 2 })[$json.state.action] ?? 3"), 22, 0);
  const e10 = w.add(N.exec('WA-10 Appointment Confirmation', 'WA-10', { onError: 'continueErrorOutput' }), 23, -1);
  const e11 = w.add(N.exec('WA-11 Appointment Cancellation', 'WA-11', { onError: 'continueErrorOutput' }), 23, 0);
  const e12 = w.add(N.exec('WA-12 Appointment Rescheduling', 'WA-12', { onError: 'continueErrorOutput' }), 23, 1);
  const done = w.add(N.pg('Mark Processed', 'fn_mark_webhook_event', "{ event_id: " + FIRST('Sub-workflow Input', '.event_id') + ", status: 'processed' }"), 24, 0);
  const subF = w.add(N.pg('Record Sub-workflow Failure', 'fn_record_failure',
    "{ workflow_name: 'WA-01 Event Router (Cal.com)', node_name: 'patient workflow', error_class: 'unknown', error_message: String($json.error?.message ?? $json.error ?? 'sub-workflow failed'), webhook_event_id: " + FIRST('Sub-workflow Input', '.event_id') + ", execution_id: $execution.id }"), 24, 2);
  w.chain(hook, raw, ext, ver, ok); w.link(ok, normE, 0); w.link(ok, rej, 1);
  w.chain(normE, ping); w.link(ping, pong, 0); w.link(ping, recE, 1);
  w.chain(recE, ack, should); w.link(should, isBk, 0); w.link(should, dupe, 1);
  w.link(isBk, whEv, 0); w.link(isBk, ign, 1);
  w.chain(whEv, ctx); w.chain(rs, rl, ri, ctx);
  w.chain(ctx, look, merge, acct);
  w.link(acct, gB, 0); w.link(acct, unk, 1); w.chain(unk, unkM);
  w.link(gB, canon, 0); w.link(gB, canon, 1);
  w.chain(canon, fetched); w.link(fetched, apply, 0); w.link(fetched, fFail, 1);
  w.chain(apply, sok); w.link(sok, sub, 0); w.link(sok, sFail, 1);
  w.chain(sub, act);
  w.link(act, e10, 0); w.link(act, e11, 1); w.link(act, e12, 2); w.link(act, done, 3);
  for (const e of [e10, e11, e12]) { w.link(e, done, 0); w.link(e, subF, 1); }
}

// WA-03 Message Status Listener (+ Meta webhook verification); hands inbound messages to WA-05
{
  const w = def('WA-03', 'WA-03 Message Status Listener (Meta webhook)', { folder: '00 - CORE' });
  w.add(N.note('About', '## WA-03 Meta webhook\nCallback URL for the Meta app: `/webhook/wa/meta`\n\n- **GET**: verify-token challenge (token stored in `wa.app_secrets`).\n- **POST**: checks `X-Hub-Signature-256` with the App Secret, answers 200 fast, then applies sent / delivered / read / failed **monotonically** (repeats and out-of-order are safe) and reconciles uncertain sends.\n- Incoming patient messages go to **WA-05**.\n\nNo patient data is written to normal logs.', 520, 280), 0, -3);
  const g = w.add(N.webhook('WA-03', 'Meta Verify (GET)', 'GET', 'wa/meta'), 0, -1);
  const gc = w.add(N.pg('Check Verify Token', 'fn_meta_verify_challenge',
    "{ mode: $json.query['hub.mode'], token: $json.query['hub.verify_token'], challenge: $json.query['hub.challenge'] }"), 1, -1);
  const gok = w.add(N.ifTrue('Token OK?', '$json.result.ok === true'), 2, -1);
  const gyes = w.add(N.respondText('Return Challenge', '={{ $json.result.challenge }}'), 3, -2);
  const gno = w.add(N.respondText('Forbidden (403)', 'Forbidden', 403), 3, -1);
  const p = w.add(N.webhook('WA-03', 'Meta Events (POST)', 'POST', 'wa/meta', { raw: true }), 0, 1);
  const raw = w.add(N.rawBody(), 1, 1);
  const ext = w.add(N.code('Extract Signature', 'metaExtract'), 2, 1);
  const ver = w.add(N.pg('Verify Signature', 'fn_verify_signature', '$json'), 3, 1);
  const ok = w.add(N.ifTrue('Signature Valid?', '$json.result.valid === true'), 4, 1);
  const rej = w.add(N.respondText('Reject (401)', 'Invalid signature', 401), 5, 2);
  const ack = w.add(N.respondText('Acknowledge (200)', 'EVENT_RECEIVED'), 5, 1);
  const split = w.add(N.code('Split Changes', 'metaSplit'), 6, 1);
  const recE = w.add(N.pg('Record Event', 'fn_record_webhook_event',
    "{ source: 'meta', event_type: 'messages', dedupe_material: $json.dedupe_material, n8n_execution_id: $execution.id, payload: { counts: $json.counts } }"), 7, 1);
  const neu = w.add(N.ifTrue('New Event?', '$json.result.should_process === true'), 8, 1);
  const dup = w.add(N.noop('Duplicate Delivery'), 9, 2);
  const st = w.add(N.pg('Apply Statuses', 'fn_apply_message_statuses', "{ statuses: " + FIRST('Split Changes', '.statuses') + " }"), 9, 1);
  const hasM = w.add(N.ifTrue('Has Inbound Messages?', FIRST('Split Changes', '.has_messages') + ' === true'), 10, 1);
  const inIn = w.add(N.code('Inbound Input', 'passResult'), 11, 0);
  w.nodes.find((n) => n.name === 'Inbound Input').parameters = { mode: 'runOnceForAllItems',
    jsCode: "return [{ json: { messages: $('Split Changes').first().json.messages } }];" };
  w.nodes.find((n) => n.name === 'Inbound Input')._codeKey = '__inline_inboundInput';
  // alwaysOutputData: WA-05 returns no items when there is nothing to reply (unknown number, cooldown, reaction);
  // without it 'Mark Processed' never ran and the event stayed 'processing' forever.
  const e05 = w.add(N.exec('WA-05 Inbound WhatsApp Handler', 'WA-05', { onError: 'continueErrorOutput', alwaysOutputData: true }), 12, 0);
  const done = w.add(N.pg('Mark Processed', 'fn_mark_webhook_event', "{ event_id: " + FIRST('Record Event', '.result.event_id') + ", status: 'processed' }"), 13, 1);
  const fail = w.add(N.pg('Record Inbound Failure', 'fn_record_failure',
    "{ workflow_name: 'WA-03 Message Status Listener (Meta webhook)', node_name: 'WA-05', error_class: 'unknown', error_message: String($json.error?.message ?? 'WA-05 failed'), webhook_event_id: " + FIRST('Record Event', '.result.event_id') + ", execution_id: $execution.id }"), 13, 2);
  w.chain(g, gc, gok); w.link(gok, gyes, 0); w.link(gok, gno, 1);
  w.chain(p, raw, ext, ver, ok); w.link(ok, ack, 0); w.link(ok, rej, 1);
  w.chain(ack, split, recE, neu); w.link(neu, st, 0); w.link(neu, dup, 1);
  w.chain(st, hasM); w.link(hasM, inIn, 0); w.link(hasM, done, 1);
  w.chain(inIn, e05); w.link(e05, done, 0); w.link(e05, fail, 1);
}

// WA-05 Inbound WhatsApp Handler
{
  // Successful runs are not saved: the Cancel Target output contains the clinic's Cal.com key.
  const w = def('WA-05', 'WA-05 Inbound WhatsApp Handler', { folder: '00 - CORE', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-05 Inbound messages\nKeyword rules only (no AI, no free-form answers):\n- **STOP / unsubscribe** → opt-out, pending jobs cancelled, fixed acknowledgement\n- **START** → opt-in\n- **YES / CONFIRM** → marks the next appointment confirmed\n- cancel / reschedule / human / unknown / media → **staff escalation** + alert, one "team will reply" message per 12h\n\nReplies are free text, so they are only sent inside the 24h customer-service window (checked in DB).', 520, 280), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const cls = w.add(N.code('Classify Messages', 'inboundClassify'), 1, 0);
  const rec = w.add(N.pg('Record Inbound & Apply', 'fn_record_inbound', '$json'), 2, 0);
  const fl = w.add(N.exec('Notify Staff (flush alerts)', 'WA-04', { mode: 'once', onError: 'continueRegularOutput', alwaysOutputData: true }), 3, 0);
  const rep = w.add(N.code('Replies To Send', 'inboundReplies'), 4, 0);
  const send = w.add(N.exec('Send Acknowledgement', 'WA-02', { onError: 'continueRegularOutput' }), 5, 0);
  w.chain(s, cls, rec, fl, rep, send);
  // Typed messages for the AI receptionist (clinic setting ai_receptionist.enabled).
  const ai = w.add(N.code('AI Turns', 'inboundAiTurns'), 3, -2);
  const aix = w.add(N.exec('WA-40 AI Receptionist', 'WA-40', { onError: 'continueRegularOutput' }), 4, -2);
  w.chain(rec, ai, aix);
  // EMERGENCY words → staff alert at once (WA-23 with force), also at night.
  const em = w.add(N.code('Emergency → Alert Staff Now', 'inboundEmergency'), 3, -4);
  const emx = w.add(N.exec('WA-23 Staff Alert', 'WA-23', { mode: 'once', onError: 'continueRegularOutput' }), 4, -4);
  w.chain(rec, em, emx);
  // Reminder button "Cancel" (cancel_mode auto): cancel the booking in Cal.com with the clinic's own key.
  const ca = w.add(N.code('Cancel Actions', 'inboundCancelActions'), 3, 2);
  const ct = w.add(N.pg('Cancel Target', 'fn_inbound_cancel_target', '$json'), 4, 2);
  const cok = w.add(N.ifTrue('Can Cancel?', '$json.result.ok === true'), 5, 2);
  const ch = w.add(N.http('Cancel Booking in Cal.com', { method: 'POST',
    url: "={{ 'https://api.cal.com/v2/bookings/' + encodeURIComponent($json.result.booking_uid) + '/cancel' }}",
    headers: [['cal-api-version', '2024-08-13'], ['Accept', 'application/json'], ['Authorization', "={{ 'Bearer ' + $json.result.calcom_api_key }}"]],
    jsonBody: '={{ JSON.stringify({ cancellationReason: "Cancelled by the patient on WhatsApp" }) }}', timeout: 20000 }), 6, 1);
  const co = w.add(N.code('Cancel Outcome', 'inboundCancelOutcome'), 7, 2);
  const cr = w.add(N.pg('Record Cancel Result', 'fn_inbound_cancel_result', '$json'), 8, 2);
  const cif = w.add(N.ifTrue('Tell Patient It Failed?', '$json.result.send_reply === true'), 9, 2);
  const cri = w.add(N.code('Cancel Failed Reply', 'inboundCancelReply'), 10, 2);
  const cs = w.add(N.exec('Send Cancel-Failed Reply', 'WA-02', { onError: 'continueRegularOutput' }), 11, 2);
  w.chain(rec, ca, ct, cok); w.link(cok, ch, 0); w.link(cok, co, 1);
  w.link(ch, co, 0); w.link(ch, co, 1);
  const cn = w.add(N.noop('Cancelled (Cal.com sends the message)'), 10, 3);
  w.chain(co, cr, cif); w.link(cif, cri, 0); w.link(cif, cn, 1); w.chain(cri, cs);
}

// WA-40 WhatsApp AI Receptionist
{
  // Successful runs are not saved: requests carry the AI key, the clinic's Cal.com key and patient messages.
  const w = def('WA-40', 'WA-40 WhatsApp AI Receptionist', { folder: '00 - CORE', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-40 WhatsApp AI Receptionist\nCalled by WA-05 for a typed patient message when the clinic has `ai_receptionist.enabled`.\n\nThe database is the brain\'s state machine: **AI Step** (`wa.fn_ai_step`) says what to do next and this workflow only does it:\n- **model** → ask Claude (Messages API), give the answer back\n- **http_get / http_post** → call Cal.com for a tool (free slots, book, cancel, reschedule) with the clinic\'s own key\n- **reply** → send the text through WA-02 (free text, 24h service window)\n- **done** → stop\n\nLimits, language rules, the six tools and every safety check live in `db/002b_ai_receptionist.sql`. After a booking / cancel / reschedule Cal.com\'s webhook (WA-01) sends the official template.', 620, 320), 0, -3);
  const s = w.add(N.start(), 0, 0);
  const st = w.add(N.code('Start Turn', 'aiStart'), 1, 0);
  const step = w.add(N.pg('AI Step', 'fn_ai_step', '$json'), 2, 0);
  const sw = w.add(N.switchExpr('Next Action', 5, "({ model: 0, http_get: 1, http_post: 2, reply: 3 })[$json.result.action] ?? 4"), 3, 0);
  const calHeaders = [['cal-api-version', '={{ $json.result.request.version }}'], ['Accept', 'application/json'], ['Authorization', '={{ $json.result.request.auth }}']];
  const m = w.add(N.http('Ask Claude', { method: 'POST', url: '={{ $json.result.request.url }}',
    headers: [['x-api-key', '={{ $json.result.request.api_key }}'], ['anthropic-version', '={{ $json.result.request.api_version }}']],
    jsonBody: '={{ JSON.stringify($json.result.request.body) }}', timeout: 90000 }), 4, -2);
  const mr = w.add(N.code('Model Answer', 'aiModelResult'), 5, -2);
  const hg = w.add(N.http('Cal.com (read)', { method: 'GET', url: '={{ $json.result.request.url }}', headers: calHeaders, timeout: 25000 }), 4, -1);
  const hp = w.add(N.http('Cal.com (change)', { method: 'POST', url: '={{ $json.result.request.url }}', headers: calHeaders,
    jsonBody: '={{ JSON.stringify($json.result.request.body) }}', timeout: 30000 }), 4, 0);
  const tr = w.add(N.code('Tool Answer', 'aiToolResult'), 5, 0);
  const ri = w.add(N.code('Reply Input', 'aiReplyInput'), 4, 1);
  const rs = w.add(N.exec('Send Reply', 'WA-02', { onError: 'continueRegularOutput', alwaysOutputData: true }), 5, 1);
  const rd = w.add(N.code('Reply Sent', 'aiReplySent'), 6, 1);
  const dn = w.add(N.noop('Done'), 4, 2);
  w.chain(s, st, step, sw);
  w.link(sw, m, 0); w.link(sw, hg, 1); w.link(sw, hp, 2); w.link(sw, ri, 3); w.link(sw, dn, 4);
  w.link(m, mr, 0); w.link(m, mr, 1); w.chain(mr, step);
  for (const h of [hg, hp]) { w.link(h, tr, 0); w.link(h, tr, 1); }
  w.chain(tr, step);
  w.chain(ri, rs, rd, step);
}

// WA-04 Global Error Handler + alert notifier
{
  const w = def('WA-04', 'WA-04 Global Error Handler', { folder: '00 - CORE', errorWorkflow: false });
  w.add(N.note('About', '## WA-04 Global Error Handler\nSet as **Error Workflow** on every WA workflow.\n- Classifies the error (validation, auth, template, rate limit, network, database, webhook)\n- Stores it in `wa.failed_jobs` (sanitised, no patient data)\n- Emails pending alerts when `admin_alert_email` is set and an SMTP credential exists.\n\nThe **Flush Alerts** trigger lets other workflows send alerts immediately.', 520, 260), 0, -2);
  const et = w.add(N.errorTrigger('On Workflow Error'), 0, 0);
  const cls = w.add(N.code('Classify Error', 'errorClassify'), 1, 0);
  const rec = w.add(N.pg('Record Failure', 'fn_record_failure', '$json', { onError: 'continueRegularOutput' }), 2, 0);
  const fs = w.add(N.start('Flush Alerts'), 2, 2);
  const take = w.add(N.pg('Take Alerts', 'fn_take_alerts', '{ limit: 20 }'), 3, 1);
  const any = w.add(N.ifTrue('Any Alerts?', '($json.result?.count ?? 0) > 0'), 4, 1);
  const fmt = w.add(N.code('Format Alert Email', 'alertEmail'), 5, 0);
  const mail = w.add(N.email('Send Alert Email'), 6, 0);
  const none = w.add(N.noop('Nothing To Send'), 5, 2);
  w.chain(et, cls, rec, take); w.chain(fs, take);
  w.chain(take, any); w.link(any, fmt, 0); w.link(any, none, 1); w.chain(fmt, mail);
}

// WA-06 Platform Admin API (onboard + manage clinics)
{
  // Responses can contain a one-time staff token: never save executions of this workflow.
  const w = def('WA-06', 'WA-06 Platform Admin API (clinics)', { folder: '00 - CORE',
    settings: { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false } });
  w.add(N.note('About', '## WA-06 Platform Admin API\nFor YOUR SaaS backend / admin panel only — never for clinics.\n`POST /webhook/wa/platform/clinics`\nHeader `Authorization: Bearer <platform_admin_token>` (in `wa.app_secrets`).\n\nBody `{ "action": ..., ... }` — actions:\n- `onboard_clinic` (slug, name, phone, timezone, doctors[], calcom_api_key, staff_alert_email) → returns the clinic\'s staff token ONCE\n- `register_whatsapp` (after Embedded Signup: waba_id, phone_number_id) → templates copied as DRAFT\n- `add_doctor`, `set_calcom_key`, `rotate_staff_token`, `set_clinic_setting`, `set_clinic_active`, `get_clinic`\n- `authorize_live` (confirm=true, authorized_by) → that clinic may send LIVE\n\nNew clinics start in **DRY_RUN**. Executions are never saved.', 600, 360), 0, -3);
  const hook = w.add(N.webhook('WA-06', 'Platform: Clinic Admin', 'POST', 'wa/platform/clinics'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'platformExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Platform Token', 'fn_verify_signature', "{ source: 'platform', signature: $json.signature }"), 2, 0);
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 1);
  const act = w.add(N.pg('Run Platform Action', 'fn_platform_action', FIRST('Extract Request', '.request')), 4, 0);
  const resp = w.add(N.respondJson('Respond', '$json.result'), 5, 0);
  w.nodes.find((n) => n.name === 'Respond').parameters.options.responseCode = '={{ $json.result.ok ? 200 : 400 }}';
  w.chain(hook, ex, ver, ok); w.link(ok, act, 0); w.link(ok, rej, 1); w.chain(act, resp);
}

// WA-09 Clinic WhatsApp Setup (platform admin): check / connect / submit_templates / fix_template / sync_status
// for ANY clinic's WhatsApp account. The manual path when Meta Embedded Signup (Tech Provider) is not available.
{
  // Executions are not saved: they contain Meta's account details and template texts.
  const w = def('WA-09', 'WA-09 Clinic WhatsApp Setup', { folder: '00 - CORE',
    settings: { saveDataSuccessExecution: 'none', saveManualExecutions: false } });
  w.add(N.note('About', '## WA-09 Clinic WhatsApp Setup (platform admin)\n`POST /webhook/wa/platform/whatsapp-setup` with `Authorization: Bearer <platform_admin_token>`\nBody: `{ "clinic_slug": "...", "action": "...", "environment": "TEST_API" | "LIVE", "only": ["template", ...] }`\n\n- **check** – app connected to the clinic\'s WhatsApp account? phone status + quality\n- **connect** – connect our app (delivery reports + replies start arriving)\n- **submit_templates** – send DRAFT / REJECTED templates to Meta\n- **fix_template** – re-send the stored text of the named templates\n- **sync_status** – read approval status from Meta\n\nAnswer: `{ ok, report: [plain lines] }`. LIVE needs the LIVE credential (the LIVE node is disabled until it exists).', 620, 320), 0, -3);
  const hook = w.add(N.webhook('WA-09', 'Platform: WhatsApp Setup', 'POST', 'wa/platform/whatsapp-setup'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'setupExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Platform Token', 'fn_verify_signature', "{ source: 'platform', signature: $json.signature }"), 2, 0);
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 2);
  const plan = w.add(N.pg('Plan Meta Calls', 'fn_whatsapp_setup_plan', FIRST('Extract Request', '.request')), 4, 0);
  const pok = w.add(N.ifTrue('Plan OK?', '$json.result.ok === true'), 5, 0);
  const bad = w.add(N.respondJson('Refuse (400)', '$json.result', 400), 6, 2);
  const sp = w.add(N.code('One Item Per Call', 'setupSplit'), 6, 0);
  const sw = w.add(N.switchExpr('Which Sender', 2, "$json.environment === 'LIVE' ? 1 : 0"), 7, 0);
  const call = (name, cred) => N.http(name, { method: '={{ $json.method }}', url: '={{ $json.url }}', credential: cred,
    jsonBody: '={{ JSON.stringify($json.body || {}) }}', timeout: 30000, onError: 'continueRegularOutput' });
  const hT = w.add(call('Call Meta (TEST)', CREDS.waTest), 8, -1);
  const hL = w.add({ ...call('Call Meta (LIVE)', CREDS.waLive), disabled: true }, 8, 1);
  const col = w.add(N.code('Collect Answers', 'setupCollect'), 9, 0);
  const rec = w.add(N.pg('Record Results', 'fn_whatsapp_setup_result', '$json'), 10, 0);
  const resp = w.add(N.respondJson('Respond', '$json.result'), 11, 0);
  w.chain(hook, ex, ver, ok); w.link(ok, plan, 0); w.link(ok, rej, 1);
  w.chain(plan, pok); w.link(pok, sp, 0); w.link(pok, bad, 1);
  w.chain(sp, sw); w.link(sw, hT, 0); w.link(sw, hL, 1);
  for (const h of [hT, hL]) w.link(h, col, 0);
  w.chain(col, rec, resp);
}

// WA-08 Template Status Sync: every 30 min, asks Meta about accounts that still have templates waiting for
// approval and records the answer, so an approved template (e.g. the reminder with buttons) is used automatically.
{
  const w = def('WA-08', 'WA-08 Template Status Sync', { folder: '00 - CORE' });
  w.add(N.note('About', '## WA-08 Template Status Sync\nEvery 30 minutes: for each WhatsApp account that still has templates **PENDING** at Meta, read their status from Meta and store it (`wa.fn_sync_templates`).\n\nAs soon as Meta approves a template, the system starts using it (e.g. reminders switch to the version with Confirm / Reschedule / Cancel buttons). No calls are made when nothing is pending.\n\nTEST accounts use the TEST credential. LIVE accounts will use the LIVE credential once it exists.', 520, 240), 0, -2);
  const t = w.add(N.everyMinutes('Every 30 Minutes', 30), 0, 0);
  const tg = w.add(N.pg('Accounts To Check', 'fn_template_sync_targets', "{ environment: 'TEST_API' }"), 1, 0);
  const sp = w.add(N.code('One Item Per Account', 'templateSyncSplit'), 2, 0);
  const ls = w.add(N.http('List Templates at Meta (TEST)', { url: '={{ $json.url }}', credential: CREDS.waTest, timeout: 30000 }), 3, 0);
  const pk = w.add(N.code('Templates From Meta', 'templateSyncPayload'), 4, 0);
  const sy = w.add(N.pg('Store Template Status', 'fn_sync_templates', '$json'), 5, 0);
  w.chain(t, tg, sp, ls, pk, sy);
}

// WA-07 Template Submission (per clinic WhatsApp account)
{
  const w = def('WA-07', 'WA-07 Template Submission (per clinic)', { folder: '00 - CORE' });
  w.add(N.note('About', '## WA-07 Template Submission\nSubmits a clinic\'s DRAFT / REJECTED templates to Meta for approval\n(`POST /{waba-id}/message_templates`). Each clinic\'s WhatsApp account needs its own approved copy.\n\n- **Run Submission** (manual) = pilot clinic, TEST number.\n- As a sub-workflow: input `{ clinic_slug, environment: "TEST_API" | "LIVE", only?: [names] }`.\n\nSuccess → template becomes PENDING with Meta\'s id. Approval arrives later: run WA-90 (sync) or WA-03 template webhooks.\nMeta\'s sample templates are never submitted. Nothing is sent to patients.', 560, 300), 0, -3);
  const m = w.add(N.manual('Run Submission'), 0, 0);
  const st = w.add(N.start('Start (sub-workflow)'), 0, 1);
  const tg = w.add(N.code('Target', 'templateTarget'), 1, 0);
  const ld = w.add(N.pg('Templates To Submit', 'fn_templates_to_submit', '$json'), 2, 0);
  const sp = w.add(N.code('Split Templates', 'templateSplit'), 3, 0);
  const sw = w.add(N.switchExpr('Which Sender', 2, "$json.environment === 'LIVE' ? 1 : 0"), 4, 0);
  const body = "={{ JSON.stringify($json.body) }}";
  const hT = w.add(N.http('Submit to Meta (TEST)', { method: 'POST', url: '={{ $json.url }}', credential: CREDS.waTest, jsonBody: body, onError: 'continueRegularOutput' }), 5, -1);
  const hL = w.add(N.http('Submit to Meta (LIVE)', { method: 'POST', url: '={{ $json.url }}', credential: CREDS.waLive, jsonBody: body, onError: 'continueRegularOutput' }), 5, 1);
  const rs = w.add(N.code('Submission Result', 'templateResult'), 6, 0);
  const rec = w.add(N.pg('Record Submission', 'fn_record_template_submission', '$json'), 7, 0);
  w.chain(m, tg); w.chain(st, tg); w.chain(tg, ld, sp, sw);
  w.link(sw, hT, 0); w.link(sw, hL, 1); w.link(hT, rs); w.link(hL, rs); w.chain(rs, rec);
}

// WA-00 Health Check
{
  const w = def('WA-00', 'WA-00 Health Check', { folder: '00 - CORE' });
  w.add(N.note('About', '## WA-00 Health Check\nEvery 15 min: dispatcher heartbeat, overdue / stuck / uncertain jobs, webhook failures, and Meta token validity.\nIssues → alert → WA-04.\n\nDaily 03:30 IST: retention cleanup (`wa.fn_cleanup`).\n\n`GET /webhook/wa/health` returns `{ok, issues}` only — safe for an uptime monitor.', 500, 240), 0, -2);
  const t = w.add(N.everyMinutes('Every 15 Minutes', 15), 0, 0);
  const snap = w.add(N.pg('Health Snapshot', 'fn_health_snapshot', '{}'), 1, 0);
  const tgt = w.add(N.code('Meta Check Target', 'metaCheckTarget'), 2, 0);
  const sw = w.add(N.switchExpr('Which Sender', 2, "$json.env === 'LIVE' ? 1 : 0"), 3, 0);
  const hT = w.add(N.http('Check Meta Token (TEST)', { url: '={{ $json.url }}', credential: CREDS.waTest, timeout: 15000, onError: 'continueRegularOutput' }), 4, -1);
  const hL = w.add(N.http('Check Meta Token (LIVE)', { url: '={{ $json.url }}', credential: CREDS.waLive, timeout: 15000, onError: 'continueRegularOutput' }), 4, 1);
  const ev = w.add(N.code('Evaluate Health', 'healthEvaluate'), 5, 0);
  const ok = w.add(N.ifTrue('Healthy?', '$json.ok === true'), 6, 0);
  const fine = w.add(N.noop('All Good'), 7, -1);
  const al = w.add(N.pg('Raise Health Alert', 'fn_raise_alert',
    "{ severity: $json.issues.some(i => i.startsWith('META_TOKEN') || i === 'DISPATCHER_NOT_RUNNING') ? 'critical' : 'warning', alert_type: 'health_check', message: 'Health check issues: ' + $json.issues.join(', '), context: $json.summary, dedupe_key: 'health:' + $json.issues.join(',') + ':' + new Date().toISOString().slice(0, 13) }"), 7, 1);
  const fl = w.add(N.exec('Send Alerts (WA-04)', 'WA-04', { mode: 'once', onError: 'continueRegularOutput' }), 8, 1);
  const d = w.add(N.daily('Daily 03:30', 3, 30), 0, 3);
  const cl = w.add(N.pg('Retention Cleanup', 'fn_cleanup', '{}'), 1, 3);
  const hw = w.add(N.webhook('WA-00', 'Health Endpoint', 'GET', 'wa/health'), 0, 5);
  const hs = w.add(N.pg('Health Snapshot (endpoint)', 'fn_health_snapshot', '{}'), 1, 5);
  const hr = w.add(N.respondJson('Respond Health', '({ ok: $json.result.ok, issues: $json.result.issues, checked_at: $json.result.checked_at })'), 2, 5);
  w.chain(t, snap, tgt, sw); w.link(sw, hT, 0); w.link(sw, hL, 1); w.link(hT, ev); w.link(hL, ev);
  w.chain(ev, ok); w.link(ok, fine, 0); w.link(ok, al, 1); w.chain(al, fl);
  w.chain(d, cl); w.chain(hw, hs, hr);
}

// ═════════════════════ 01 - APPOINTMENT AUTOMATION ═════════════════════
function patientFlow(key, name, ctxNode, messageType, { oldAppt = false, notify = true, schedule = true, note }) {
  const w = def(key, name, { folder: '01 - APPOINTMENT AUTOMATION' });
  w.add(N.note('About', note, 520, 220), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const ctxExpr = `{ appointment_id: $json.state.appointment_id, message_type: '${messageType}'` + (oldAppt ? ', old_appointment_id: $json.state.old_appointment_id' : '') + ' }';
  const ctx = w.add(N.pg(ctxNode, 'fn_message_context', ctxExpr), 1, 0);
  const ok = w.add(N.ifTrue('Context OK?', '$json.result.ok === true'), 2, 0);
  const inp = w.add(N.code('Engine Input', 'forceEnv'), 3, -1);
  const send = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 4, -1);
  const fail = w.add(N.pg('Record Context Failure', 'fn_record_failure',
    `{ workflow_name: '${name}', node_name: '${ctxNode}', error_class: 'configuration', error_message: String($json.result.error) + ' ' + String($json.result.variables ?? ''), execution_id: $execution.id }`), 3, 1);
  const res = w.add(N.code('Result', schedule ? 'patientResult' : 'patientResultNoSchedule'), 8, 0);
  w.chain(s, ctx, ok); w.link(ok, inp, 0); w.link(ok, fail, 1); w.chain(inp, send);
  let tail = send;
  if (notify) {
    const mk = w.add(N.pg('Mark Patient Notified', 'fn_mark_notified',
      "{ appointment_id: " + FIRST('Start', '.state.appointment_id') + ", send_status: $json.status }"), 5, -1);
    w.chain(send, mk); tail = mk;
  }
  if (schedule) {
    const si = w.add(N.code('Scheduler Input', 'schedulerInput'), 6, 0);
    const sch = w.add(N.exec('Create Reminder Jobs', 'WA-20', { onError: 'continueRegularOutput' }), 7, 0);
    w.chain(tail, si); w.chain(fail, si); w.chain(si, sch, res);
  } else {
    w.chain(tail, res); w.chain(fail, res);
  }
  return w;
}
patientFlow('WA-10', 'WA-10 Appointment Confirmation', 'Confirmation Context', 'appointment_confirmation', { note:
  '## WA-10 Appointment Confirmation\nCalled by WA-01 when `fn_apply_booking_state` returns **send_confirmation** (the booking was verified, re-fetched from Cal.com and de-duplicated there).\n\nContext (template + ordered variables) → WA-02 → mark patient notified → WA-20 creates the 24h + 2h jobs.\nThe message is keyed `confirm:<booking uid>`, so it can never be sent twice.' });
patientFlow('WA-11', 'WA-11 Appointment Cancellation', 'Cancellation Context', 'appointment_cancelled', { notify: false, schedule: false, note:
  '## WA-11 Appointment Cancellation\nCalled when a confirmed, already-notified booking becomes cancelled. Before this runs, the DB has already set the status, **cancelled pending reminder jobs** and **bumped schedule_version** (so in-flight jobs are skipped too).\n\nRepeated cancellation events return `none`, and the message key `cancel:<uid>` blocks duplicates.' });
patientFlow('WA-12', 'WA-12 Appointment Rescheduling', 'Reschedule Context', 'appointment_rescheduled', { oldAppt: true, note:
  '## WA-12 Appointment Rescheduling\nCal.com creates a NEW booking uid on reschedule. The DB marks the old appointment `rescheduled`, cancels its jobs and gives the new one `schedule_version = old + 1`.\n\nThis sends the new time (key `resched:<new uid>`) and creates the new reminder jobs.' });

// ═════════════════════ 02 - REMINDER AUTOMATION ═════════════════════
{
  const w = def('WA-20', 'WA-20 Reminder Job Scheduler', { folder: '02 - REMINDER AUTOMATION' });
  w.add(N.note('About', '## WA-20 Reminder Job Scheduler\nInput `{ appointment_id }`. Creates the 24h and 2h jobs for the current schedule_version (idempotent).\n\nTimes use the clinic timezone. Quiet hours (21:00–08:00) move the 24h reminder to the evening before; the 2h reminder never moves. Past-due reminders follow `reminder_past_due_policy` (default **skip**).', 500, 240), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const p = w.add(N.pg('Schedule Reminder Jobs', 'fn_schedule_reminders', '{ appointment_id: $json.appointment_id }'), 1, 0);
  const r = w.add(N.code('Result', 'passResult'), 2, 0);
  w.chain(s, p, r);
}
{
  const w = def('WA-21', 'WA-21 Central Reminder Dispatcher', { folder: '02 - REMINDER AUTOMATION' });
  w.add(N.note('About', '## WA-21 Central Reminder Dispatcher\nOne timer for ALL reminders, follow-ups and feedback (every 5 min, batch 25).\n\n1. Recover expired leases (crash/restart safe; never blind-resends).\n2. **Atomic claim** with `FOR UPDATE SKIP LOCKED` → two runs can never take the same job.\n3. Per job: re-check appointment status, schedule_version, consent, lateness.\n4. Send via WA-02, then sent / backoff retry / dead / uncertain.\n\nKill switch: `dispatcher_enabled = false`.', 520, 280), 0, -2);
  const t = w.add(N.everyMinutes('Every 5 Minutes', 5), 0, 0);
  const st = w.add(N.start('Start (manual / tests)'), 0, 1);
  const wid = w.add(N.code('Worker Identity', 'workerIdentity'), 1, 0);
  const rec = w.add(N.pg('Recover Stale Claims', 'fn_recover_stale_claims', '{}'), 2, 0);
  const cl = w.add(N.pg('Claim Due Jobs', 'fn_claim_due_jobs', "{ worker_id: " + FIRST('Worker Identity', '.worker_id') + " }"), 3, 0);
  const sp = w.add(N.code('Split Jobs', 'splitJobs'), 4, 0);
  const pr = w.add(N.pg('Prepare Job', 'fn_prepare_job', '{ job_id: $json.job_id, worker_id: $json.worker_id }'), 5, 0);
  const dec = w.add(N.switchExpr('Job Decision', 3, "({ SEND: 0, SKIP: 1 })[$json.result.decision] ?? 2"), 6, 0);
  const ei = w.add(N.code('Engine Input', 'jobEngineInput'), 7, -1);
  const send = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 8, -1);
  const done = w.add(N.pg('Complete Job', 'fn_complete_job',
    "{ job_id: $json.reminder_job_id, worker_id: " + FIRST('Worker Identity', '.worker_id') + ", result: $json }"), 9, -1);
  const skip = w.add(N.noop('Skipped (recorded in DB)'), 7, 1);
  const cerr = w.add(N.pg('Complete Job (context error)', 'fn_complete_job',
    "{ job_id: $json.result.job_id, worker_id: " + FIRST('Worker Identity', '.worker_id') + ", result: { status: 'blocked', reason: $json.result.reason } }"), 7, 3);
  w.chain(t, wid); w.chain(st, wid); w.chain(wid, rec, cl, sp, pr, dec);
  w.link(dec, ei, 0); w.link(dec, skip, 1); w.link(dec, cerr, 2); w.chain(ei, send, done);
}

// ═════════════════════ 03 - FOLLOW-UP AUTOMATION ═════════════════════
// WA-22 Daily Follow-up Call List: patients who were asked to come back, got both WhatsApp reminders and still
// have not booked → one WhatsApp per day to the clinic's reception number (staff_whatsapp_numbers).
{
  const w = def('WA-22', 'WA-22 Daily Follow-up Call List', { folder: '03 - FOLLOW-UP AUTOMATION' });
  w.add(N.note('About', '## WA-22 Daily Follow-up Call List\nEvery 30 min it checks each clinic; **once a day** after `followup_tracking.call_list_hour` (default 10:00 clinic time) it sends the reception number(s) in `staff_whatsapp_numbers` ONE message: the patients whose follow-up visit is 3+ days overdue and still not booked.\n\nThose follow-ups become **missed** (listed once). Patients who booked in the meantime are marked **booked** and left out.\nNo staff number set → nothing is sent. Free for the clinic (no AI calls); reception calls 3–5 people a day.', 560, 260), 0, -2);
  const t = w.add(N.everyMinutes('Every 30 Minutes', 30), 0, 0);
  const st = w.add(N.start('Start (manual / tests)'), 0, 1);
  const b = w.add(N.pg('Build Call Lists', 'fn_followup_call_lists', '{ force: $json.force === true }'), 1, 0);
  const sp = w.add(N.code('One Message Per Number', 'callListSplit'), 2, 0);
  const send = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 3, 0);
  w.chain(t, b); w.chain(st, b); w.chain(b, sp, send);
}
// WA-23 Staff Alerts: a patient's WhatsApp message needs a person → reception gets a WhatsApp list to call back.
{
  const w = def('WA-23', 'WA-23 Staff Alert: Patient Needs a Person', { folder: '03 - FOLLOW-UP AUTOMATION' });
  w.add(N.note('About', '## WA-23 Staff Alert: Patient Needs a Person\nEvery 10 min: open staff escalations (a patient wrote something the system cannot answer) that reception has not been told about → ONE WhatsApp to the numbers in `staff_whatsapp_numbers`: name, number, time and what they wrote.\n\nThe patient was told the team will call them back (and that calling the clinic reaches the voice receptionist, which can transfer to a person).\n\nNever during quiet hours (night messages go in the first morning run). Each escalation is listed once. Setting `staff_alerts` {enabled, max_age_hours, max_entries}.', 560, 280), 0, -2);
  const t = w.add(N.everyMinutes('Every 10 Minutes', 10), 0, 0);
  const st = w.add(N.start('Start (manual / tests)'), 0, 1);
  const b = w.add(N.pg('Build Staff Alerts', 'fn_staff_escalation_alerts', '{ force: $json.force === true }'), 1, 0);
  const sp = w.add(N.code('One Message Per Number', 'callListSplit'), 2, 0);
  const send = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 3, 0);
  w.chain(t, b); w.chain(st, b); w.chain(b, sp, send);
}
// WA-24 Doctor Away (2026-11-24): a doctor must leave urgently → block the time in Cal.com, cancel the booked patients
// in that window, send each ONE kind "doctor_unavailable" message with a rebooking link, and tell the front desk
// who has to be called. Preview first (changes nothing), then apply.
{
  const w = def('WA-24', 'WA-24 Doctor Away (urgent leave)', { folder: '01 - APPOINTMENT AUTOMATION', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-24 Doctor Away (urgent leave)\n`POST /webhook/wa/staff/doctor-away` with `Authorization: Bearer <desk or staff token>` (the token decides the clinic).\nBody `{ "doctor_key": "ram", "date": "2026-11-25", "from": "14:00", "to": "18:00", "reason": "...", "mode": "preview" | "apply" }`\n\n**preview** lists the booked patients and changes nothing.\n**apply**: 1) blocks the time in the doctor\'s Cal.com working hours (date override), 2) marks each appointment cancelled + stops its reminders, 3) cancels it in Cal.com (Cal.com\'s own webhook then does nothing, so no second "cancelled" message), 4) sends ONE `doctor_unavailable` WhatsApp with the doctor\'s booking link. If Cal.com refuses a cancel, that appointment is put back and listed to call.\n\nSuccessful runs are not saved (they carry the clinic\'s Cal.com key).', 620, 320), 0, -3);
  const hook = w.add(N.webhook('WA-24', 'Front Desk: Doctor Away', 'POST', 'wa/staff/doctor-away'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'doctorAwayExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Desk Token', 'fn_verify_signature', "{ source: 'desk', signature: $json.signature }"), 2, 0);
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 1);
  const req = w.add(N.code('Request Body', 'doctorAwayRequest'), 4, 0);
  const plan = w.add(N.pg('Plan', 'fn_doctor_away', '$json'), 5, 0);
  const isApply = w.add(N.ifTrue('Apply?', "$json.result.ok === true && $json.result.mode === 'apply'"), 6, 0);
  const pub = w.add(N.code('Preview Answer', 'doctorAwayPublic'), 7, 2);
  const rp = w.add(N.respondJson('Respond Preview', '$json'), 8, 2);
  w.nodes.find((n) => n.name === 'Respond Preview').parameters.options.responseCode = '={{ $json.ok ? 200 : 400 }}';
  const calHdr = (v) => [['cal-api-version', v], ['Accept', 'application/json'], ['Authorization', "={{ 'Bearer ' + $('Plan').first().json.result.calcom_api_key }}"]];
  const blk = w.add(N.ifTrue('Block Calendar?', "$('Request Body').first().json.block_calendar !== false && !!$json.result.calcom_api_key"), 7, 0);
  const rh = w.add(N.http('Read Working Hours', { url: 'https://api.cal.com/v2/schedules', headers: calHdr('2024-06-11'), timeout: 20000, onError: 'continueRegularOutput' }), 8, -1);
  const cp = w.add(N.code('Calendar Plan', 'doctorAwayCalendarPlan'), 9, -1);
  const pn = w.add(N.ifTrue('Change Needed?', '$json.patch === true'), 10, -1);
  const pt = w.add(N.http('Block Time in Cal.com', { method: 'PATCH', url: "={{ 'https://api.cal.com/v2/schedules/' + $json.schedule_id }}", headers: calHdr('2024-06-11'),
    jsonBody: '={{ JSON.stringify({ overrides: $json.overrides }) }}', timeout: 20000, onError: 'continueRegularOutput' }), 11, -2);
  const cd = w.add(N.code('Calendar Done', 'doctorAwayCalendarDone'), 12, 0);
  const has = w.add(N.ifTrue('Any Patients?', "($('Plan').first().json.result.items || []).length > 0"), 13, 0);
  const sp = w.add(N.code('Split Appointments', 'doctorAwaySplit'), 14, -1);
  const cc = w.add(N.http('Cancel in Cal.com', { method: 'POST', url: "={{ 'https://api.cal.com/v2/bookings/' + encodeURIComponent($json.booking_uid) + '/cancel' }}",
    headers: [['cal-api-version', '2024-08-13'], ['Accept', 'application/json'], ['Authorization', "={{ 'Bearer ' + $json.calcom_api_key }}"]],
    jsonBody: '={{ JSON.stringify({ cancellationReason: "The doctor is not available (urgent). The clinic will help you rebook." }) }}', timeout: 20000, onError: 'continueRegularOutput' }), 15, -1);
  const co = w.add(N.code('Cancel Outcome', 'doctorAwayCancelOutcome'), 16, -1);
  const rr = w.add(N.pg('Record Result', 'fn_doctor_away_result', '$json'), 17, -1);
  const sum = w.add(N.code('Summary', 'doctorAwaySummary'), 18, 0);
  const rs = w.add(N.respondJson('Respond Summary', '$json'), 19, 0);
  const snd = w.add(N.ifTrue('Send WhatsApp?', '$json.result.send === true'), 18, -2);
  const ei = w.add(N.code('Engine Input', 'doctorAwayEngineInput'), 19, -2);
  const se = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 20, -2);
  w.chain(hook, ex, ver, ok); w.link(ok, req, 0); w.link(ok, rej, 1);
  w.chain(req, plan, isApply); w.link(isApply, blk, 0); w.link(isApply, pub, 1); w.chain(pub, rp);
  w.link(blk, rh, 0); w.link(blk, cd, 1); w.chain(rh, cp, pn); w.link(pn, pt, 0); w.link(pn, cd, 1); w.chain(pt, cd);
  w.chain(cd, has); w.link(has, sp, 0); w.link(has, sum, 1);
  w.chain(sp, cc, co, rr); w.chain(rr, sum); w.chain(sum, rs);
  const nw = w.add(N.noop('No WhatsApp (front desk calls them)'), 19, -3);
  w.chain(rr, snd); w.link(snd, ei, 0); w.chain(ei, se); w.link(snd, nw, 1);
}
// WA-27 Voice Calls (2026-11-25): store every AI receptionist call (dashboard: calls, transcripts, results, minutes).
{
  const w = def('WA-27', 'WA-27 Voice Calls (AI receptionist)', { folder: '00 - CORE', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-27 Voice Calls\nPOST /webhook/wa/voice/call-ended = OmniDimension post-call webhook (one per call).\nWith the OmniDimension API key saved (tools/save-omnidim-key.mjs) the call is RE-READ from OmniDimension\'s API by its id, so a forged request cannot add fake calls (verified). Without a key the body is stored as not verified.\n\nEvery 30 min: wallet (minutes left) + the last 30 calls (fills gaps, e.g. while the laptop was off).\nSuccessful runs are not saved (transcripts, API key).', 600, 280), 0, -3);
  const hook = w.add(N.webhook('WA-27', 'OmniDimension: Call Ended', 'POST', 'wa/voice/call-ended'), 0, 0);
  const ack = w.add(N.respondJson('Acknowledge (200)', '({ received: true })'), 1, 0);
  const cid = w.add(N.code('Call Id', 'voiceCallIn'), 2, 0);
  const api = w.add(N.pg('Voice API', 'fn_voice_api', '{}'), 3, 0);
  const has = w.add(N.ifTrue('API Key Saved?', '$json.result.has_key === true && !!' + FIRST('Call Id', '.call_id')), 4, 0);
  const auth = [['Authorization', "={{ 'Bearer ' + $('Voice API').first().json.result.key }}"], ['Accept', 'application/json']];
  const get = w.add(N.http('Read Call from OmniDimension', { url: "={{ $('Voice API').first().json.result.base + '/calls/logs/' + $('Call Id').first().json.call_id }}",
    headers: auth, timeout: 20000, onError: 'continueRegularOutput' }), 5, -1);
  const pick = w.add(N.code('Verified Row', 'voicePickRow'), 6, -1);
  const raw = w.add(N.code('Webhook Body (not verified)', 'voiceWebhookOnly'), 5, 1);
  const rec = w.add(N.pg('Record Call', 'fn_record_voice_call', '$json'), 7, 0);
  w.chain(hook, ack, cid, api, has); w.link(has, get, 0); w.link(has, raw, 1); w.chain(get, pick, rec); w.chain(raw, rec);

  const t = w.add(N.everyMinutes('Every 30 Minutes', 30), 0, 3);
  const st = w.add(N.start('Start (manual / tests)'), 0, 4);
  const api2 = w.add(N.pg('Voice API (sync)', 'fn_voice_api', '{}'), 1, 3);
  const has2 = w.add(N.ifTrue('Key Saved?', '$json.result.has_key === true'), 2, 3);
  const skip = w.add(N.noop('No API key yet'), 3, 4);
  const auth2 = [['Authorization', "={{ 'Bearer ' + $('Voice API (sync)').first().json.result.key }}"], ['Accept', 'application/json']];
  const bal = w.add(N.http('Read Wallet', { url: "={{ $('Voice API (sync)').first().json.result.base + '/account/balance' }}", headers: auth2, timeout: 20000, onError: 'continueRegularOutput' }), 3, 2);
  const sb = w.add(N.pg('Save Wallet', 'fn_save_voice_balance', '$json.body || {}'), 4, 2);
  const logs = w.add(N.http('Read Last 30 Calls', { url: "={{ $('Voice API (sync)').first().json.result.base + '/calls/logs?pageno=1&pagesize=30&agentid=' + $('Voice API (sync)').first().json.result.agents[0] }}",
    headers: auth2, timeout: 30000, onError: 'continueRegularOutput' }), 5, 2);
  const rows = w.add(N.code('One Item Per Call', 'voiceSyncRows'), 6, 2);
  const rec2 = w.add(N.pg('Record Synced Call', 'fn_record_voice_call', '$json'), 7, 2);
  w.chain(t, api2); w.chain(st, api2); w.chain(api2, has2); w.link(has2, bal, 0); w.link(has2, skip, 1);
  w.chain(bal, sb, logs, rows, rec2);
}
// WA-26 Doctor Running Late (2026-11-25): tell today's remaining patients the doctor is N minutes late.
{
  const w = def('WA-26', 'WA-26 Doctor Running Late', { folder: '01 - APPOINTMENT AUTOMATION' });
  w.add(N.note('About', '## WA-26 Doctor Running Late\nPOST /webhook/wa/staff/doctor-late with Authorization: Bearer <desk or staff token>.\nBody { doctor_key: ram | all, minutes: 30, mode: preview | apply }\n\npreview lists today\'s remaining patients. apply sends doctor_running_late (with a link to move the booking) to those with WhatsApp consent; nothing is cancelled. The same delay is never sent twice the same day.', 560, 240), 0, -3);
  const hook = w.add(N.webhook('WA-26', 'Front Desk: Doctor Late', 'POST', 'wa/staff/doctor-late'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'lateExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Desk Token', 'fn_verify_signature', "{ source: 'desk', signature: $json.signature }"), 2, 0);
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 1);
  const req = w.add(N.code('Request Body', 'lateRequest'), 4, 0);
  const plan = w.add(N.pg('Plan', 'fn_doctor_late', '$json'), 5, 0);
  const pub = w.add(N.code('Answer', 'latePublic'), 6, 0);
  const rs = w.add(N.respondJson('Respond', '$json'), 7, 0);
  w.nodes.find((n) => n.name === 'Respond').parameters.options.responseCode = '={{ $json.ok ? 200 : 400 }}';
  const sp = w.add(N.code('Split Messages', 'lateSplit'), 8, 0);
  const se = w.add(N.exec('Send via Message Engine', 'WA-02', { onError: 'continueRegularOutput' }), 9, 0);
  w.chain(hook, ex, ver, ok); w.link(ok, req, 0); w.link(ok, rej, 1); w.chain(req, plan, pub, rs, sp, se);
}
// WA-25 Data Requests (DPDP, 2026-11-24): front desk lists / exports / erases / closes patients' data requests.
{
  const w = def('WA-25', 'WA-25 Patient Data Requests (DPDP)', { folder: '03 - FOLLOW-UP AUTOMATION', settings: { saveDataSuccessExecution: 'none' } });
  w.add(N.note('About', '## WA-25 Patient Data Requests (DPDP)\nPOST /webhook/wa/staff/data-request with Authorization: Bearer <desk or staff token> (the token decides the clinic).\nBody { action: list | export | erase | done | reject | record, request_id, note }\n\nPatients create requests by sending MY DATA / DELETE MY DATA on WhatsApp (WA-05). Erase anonymises the patient in this system; Cal.com bookings are listed to delete there by hand.\nSuccessful runs are not saved (exports contain patient data).', 600, 280), 0, -3);
  const hook = w.add(N.webhook('WA-25', 'Front Desk: Data Request', 'POST', 'wa/staff/data-request'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'dataReqExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Desk Token', 'fn_verify_signature', "{ source: 'desk', signature: $json.signature }"), 2, 0);
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 1);
  const req = w.add(N.code('Request Body', 'dataReqRequest'), 4, 0);
  const act = w.add(N.pg('Act on Request', 'fn_data_request_action', '$json'), 5, 0);
  const rs = w.add(N.respondJson('Respond', '$json.result'), 6, 0);
  w.nodes.find((n) => n.name === 'Respond').parameters.options.responseCode = '={{ $json.result.ok ? 200 : 400 }}';
  w.chain(hook, ex, ver, ok); w.link(ok, req, 0); w.link(ok, rej, 1); w.chain(req, act, rs);
}
{
  const w = def('WA-30', 'WA-30 Consultation Completion', { folder: '03 - FOLLOW-UP AUTOMATION' });
  w.add(N.note('About', '## WA-30 Consultation Completion (all clinics)\nClinic staff (or the clinic system) mark a visit done:\n`POST /webhook/wa/staff/consultation-completed`\nHeader `Authorization: Bearer <that clinic\'s staff token>` (issued by WA-06; stored hashed in `wa.clinic_secrets`).\nBody `{ "booking_uid": "...", "outcome": "completed" | "no_show", "completed_by": "Reception" }`\n\nThe token identifies the clinic: a clinic can only complete its **own** appointments.\nA meeting simply ending in Cal.com is **not** treated as a completed consultation.', 560, 280), 0, -2);
  const hook = w.add(N.webhook('WA-30', 'Staff: Consultation Completed', 'POST', 'wa/staff/consultation-completed'), 0, 0);
  const ex = w.add(N.code('Extract Request', 'staffExtract'), 1, 0);
  const ver = w.add(N.pg('Verify Staff Token', 'fn_verify_signature', "{ source: 'desk', signature: $json.signature }"), 2, 0);   // desk = dashboard token, also accepts the staff token
  const ok = w.add(N.ifTrue('Token Valid?', '$json.result.valid === true'), 3, 0);
  const rej = w.add(N.respondJson('Reject (401)', "({ ok: false, error: 'unauthorized' })", 401), 4, 1);
  const req = w.add(N.code('Request Body', 'passResult'), 4, 0);
  w.nodes.find((n) => n.name === 'Request Body').parameters = { mode: 'runOnceForAllItems',
    jsCode: "// clinic_id comes from the verified staff token, never from the request body\nreturn [{ json: { ...$('Extract Request').first().json.request, clinic_id: $('Verify Staff Token').first().json.result.clinic_id } }];" };
  w.nodes.find((n) => n.name === 'Request Body')._codeKey = '__inline_requestBody';
  const st = w.add(N.start('Start (tests)'), 4, 2);
  const ci = w.add(N.noop('Completion Input'), 5, 0);
  const rc = w.add(N.pg('Record Completion', 'fn_complete_consultation', '$json'), 6, 0);
  const now = w.add(N.ifTrue('Completed Now?', "$json.result.ok === true && $json.result.changed === true && $json.result.status === 'completed'"), 7, 0);
  const fi = w.add(N.code('Follow-up Input', 'followupInput'), 8, -1);
  const f31 = w.add(N.exec('Schedule Follow-up', 'WA-31', { onError: 'continueRegularOutput' }), 9, -1);
  const fiB = w.add(N.code('Feedback Input', 'followupInput'), 10, -1);
  const f32 = w.add(N.exec('Schedule Feedback', 'WA-32', { onError: 'continueRegularOutput' }), 11, -1);
  const res = w.add(N.code('Completion Result', 'completionResult'), 12, 0);
  const viaHook = w.add(N.ifTrue('Called by Webhook?', "$('Staff: Consultation Completed').isExecuted"), 13, 0);
  const resp = w.add(N.respondJson('Respond', '$json'), 14, -1);
  w.nodes.find((n) => n.name === 'Respond').parameters.options.responseCode = '={{ $json.ok ? 200 : 400 }}';
  const end = w.add(N.noop('Done'), 14, 1);
  w.chain(hook, ex, ver, ok); w.link(ok, req, 0); w.link(ok, rej, 1);
  w.chain(req, ci); w.chain(st, ci); w.chain(ci, rc, now);
  w.link(now, fi, 0); w.link(now, res, 1); w.chain(fi, f31, fiB, f32, res);
  // no-show → "we missed you" (appointment_missed) when the patient agreed to WhatsApp (2026-11-25)
  const mi = w.add(N.code('Missed Message', 'missedEngineInput'), 8, 2);
  const ms = w.add(N.exec('Send Missed Message', 'WA-02', { onError: 'continueRegularOutput' }), 9, 2);
  w.chain(rc, mi, ms);
  w.chain(res, viaHook); w.link(viaHook, resp, 0); w.link(viaHook, end, 1);
}
{
  const w = def('WA-31', 'WA-31 Post-Visit Follow-up', { folder: '03 - FOLLOW-UP AUTOMATION' });
  w.add(N.note('About', '## WA-31 Post-Visit Follow-up\nInput `{ appointment_id }`. Checks: completed, consent, not opted out, no follow-up for this patient in the last 7 days. Creates one `post_visit_followup` job (default +24h, outside quiet hours).\n\n**WA-21 sends it**; WA-03 tracks delivery. Template is UTILITY and contains **no diagnosis, prescription or results**.', 520, 240), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const p = w.add(N.pg('Schedule Follow-up Job', 'fn_schedule_followup', '{ appointment_id: $json.appointment_id }'), 1, 0);
  const r = w.add(N.code('Result', 'passResult'), 2, 0);
  w.chain(s, p, r);
}
{
  const w = def('WA-32', 'WA-32 Feedback Request', { folder: '03 - FOLLOW-UP AUTOMATION' });
  w.add(N.note('About', '## WA-32 Feedback Request (optional)\n**Off by default** (`feedback.enabled = false`).\nUses a separate MARKETING template and a separate `feedback` consent, so promotional content never mixes with utility messages. Default +48h, max one per 30 days.', 500, 220), 0, -2);
  const s = w.add(N.start(), 0, 0);
  const p = w.add(N.pg('Schedule Feedback Job', 'fn_schedule_feedback', '{ appointment_id: $json.appointment_id }'), 1, 0);
  const r = w.add(N.code('Result', 'passResult'), 2, 0);
  w.chain(s, p, r);
}

// ═════════════════════ 04 - TESTING (DRY_RUN) ═════════════════════
function testPreamble(w) {
  const t = w.add(N.manual(), 0, 0);
  const g = w.add(N.pg('Environment Guard', 'fn_health_snapshot', '{}'), 1, 0);
  const tg = w.add(N.code('Test Guard', 'testGuard'), 2, 0);
  const pu = w.add(N.pg('Purge Old Test Data', 'fn_purge_test_data', '{}'), 3, 0);
  const td = w.add(N.code('Test Data', 'testData'), 4, 0);
  w.chain(t, g, tg, pu, td);
  return td;
}
const TD = (k) => FIRST('Test Data', '.' + k);
function record(w, after, col) {
  const r = w.add(N.pg('Record Test Results', 'fn_record_test_result', '$json'), col, 0);
  w.link(after, r);
}
{
  const w = def('WA-90', 'WA-90 API Connectivity Test', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-90 API Connectivity Test (TEST_API)\nRead-only by default: checks the TEST token, reads the test phone number and the template list, and syncs approval status into `wa.whatsapp_templates`.\n\nThe last node **sends hello_world** to the first number in `test_recipient_allowlist`. It is **disabled**. Enable it only after you approve that one test send.', 520, 240), 0, -2);
  const t = w.add(N.manual(), 0, 0);
  const s = w.add(N.pg('Health Snapshot', 'fn_health_snapshot', '{}'), 1, 0);
  const tg = w.add(N.code('Targets', 'apiTargets'), 2, 0);
  const ph = w.add(N.http('Get Phone Number (TEST)', { url: '={{ $json.phone_url }}', credential: CREDS.waTest, onError: 'continueRegularOutput' }), 3, 0);
  const tp = w.add(N.http('List Templates (TEST)', { url: "={{ $('Targets').first().json.templates_url }}", credential: CREDS.waTest, onError: 'continueRegularOutput' }), 4, 0);
  const sy = w.add(N.pg('Sync Template Status', 'fn_sync_templates', "{ clinic_id: " + FIRST('Targets', '.clinic_id') + ", environment: 'TEST_API', templates: $json.body?.data ?? [] }"), 5, 0);
  // Meta only sends delivery/inbound webhooks for WhatsApp accounts subscribed to the app. Idempotent.
  const sb = w.add(N.http('Subscribe App to WhatsApp Account (TEST)', { method: 'POST', url: "={{ $('Targets').first().json.subscribe_url }}", credential: CREDS.waTest, onError: 'continueRegularOutput' }), 6, 0);
  const rp = w.add(N.code('Report', 'apiReport'), 7, 0);
  const rr = w.add(N.pg('Record Test Results', 'fn_record_test_result', '$json'), 8, 0);
  const hi = w.add(N.code('hello_world Input', 'helloWorldInput'), 9, 0);
  const send = w.add({ ...N.exec('Send hello_world (enable only after approval)', 'WA-02'), disabled: true }, 10, 0);
  w.chain(t, s, tg, ph, tp, sy, sb, rp, rr, hi, send);
}
{
  const w = def('WA-91', 'WA-91 Booking Test Generator', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-91 Booking test (DRY_RUN)\nScenarios 1, 2, 11: booking → confirmation once → 24h + 2h jobs → duplicate webhook ignored.\nResults → `wa.test_results`.', 440, 160), 0, -2);
  const td = testPreamble(w);
  const a1 = w.add(N.pg('Apply State (new booking)', 'fn_apply_booking_state', TD('base')), 5, 0);
  const i10 = w.add(N.code('To WA-10', 'toPatientFlow'), 6, 0);
  const r10 = w.add(N.exec('Run WA-10', 'WA-10', { alwaysOutputData: true }), 7, 0);
  const a2 = w.add(N.pg('Apply State (duplicate event)', 'fn_apply_booking_state', TD('base')), 8, 0);
  const sn = w.add(N.pg('Snapshot', 'fn_appointment_snapshot', `{ booking_uid: ${TD('base.booking_uid')} }`), 9, 0);
  const as = w.add(N.code('Assert', 'assertBooking'), 10, 0);
  w.chain(td, a1, i10, r10, a2, sn, as); record(w, as, 11);
}
{
  const w = def('WA-92', 'WA-92 Cancellation Test Generator', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-92 Cancellation test (DRY_RUN)\nScenarios 5, 6: cancel → notified once → all pending reminders stopped → repeated cancel ignored.', 440, 160), 0, -2);
  const td = testPreamble(w);
  const a1 = w.add(N.pg('Apply State (new booking)', 'fn_apply_booking_state', TD('base')), 5, 0);
  const i10 = w.add(N.code('To WA-10', 'toPatientFlow'), 6, 0);
  const r10 = w.add(N.exec('Run WA-10', 'WA-10', { alwaysOutputData: true }), 7, 0);
  const c1 = w.add(N.pg('Apply State (cancel)', 'fn_apply_booking_state', TD('cancel')), 8, 0);
  const i11 = w.add(N.code('To WA-11', 'toPatientFlow'), 9, 0);
  const r11 = w.add(N.exec('Run WA-11', 'WA-11', { alwaysOutputData: true }), 10, 0);
  const c2 = w.add(N.pg('Apply State (cancel again)', 'fn_apply_booking_state', TD('cancel_again')), 11, 0);
  const sn = w.add(N.pg('Snapshot', 'fn_appointment_snapshot', `{ booking_uid: ${TD('base.booking_uid')} }`), 12, 0);
  const as = w.add(N.code('Assert', 'assertCancel'), 13, 0);
  w.chain(td, a1, i10, r10, c1, i11, r11, c2, sn, as); record(w, as, 14);
}
{
  const w = def('WA-93', 'WA-93 Rescheduling Test Generator', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-93 Rescheduling test (DRY_RUN)\nScenarios 7, 8, 20: new booking uid replaces old → reschedule message once → old jobs cancelled, new jobs created → late event for the old booking ignored.', 460, 170), 0, -2);
  const td = testPreamble(w);
  const a1 = w.add(N.pg('Apply State (new booking)', 'fn_apply_booking_state', TD('base')), 5, 0);
  const i10 = w.add(N.code('To WA-10', 'toPatientFlow'), 6, 0);
  const r10 = w.add(N.exec('Run WA-10', 'WA-10', { alwaysOutputData: true }), 7, 0);
  const r1 = w.add(N.pg('Apply State (rescheduled booking)', 'fn_apply_booking_state', TD('resched_new')), 8, 0);
  const i12 = w.add(N.code('To WA-12', 'toPatientFlow'), 9, 0);
  const r12 = w.add(N.exec('Run WA-12', 'WA-12', { alwaysOutputData: true }), 10, 0);
  const oe = w.add(N.pg('Apply State (old booking event)', 'fn_apply_booking_state', TD('resched_old_evt')), 11, 0);
  const so = w.add(N.pg('Snapshot (old)', 'fn_appointment_snapshot', `{ booking_uid: ${TD('base.booking_uid')} }`), 12, 0);
  const sn = w.add(N.pg('Snapshot (new)', 'fn_appointment_snapshot', `{ booking_uid: ${TD('resched_new.booking_uid')} }`), 13, 0);
  const as = w.add(N.code('Assert', 'assertReschedule'), 14, 0);
  w.chain(td, a1, i10, r10, r1, i12, r12, oe, so, sn, as); record(w, as, 15);
}
{
  const w = def('WA-94', 'WA-94 Reminder Test Generator', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-94 Reminder test (DRY_RUN)\nScenarios 3, 4, 19: makes the test booking\'s 24h job due, runs WA-21 twice, then the 2h job, runs WA-21 twice → each reminder exactly once.', 460, 170), 0, -2);
  const td = testPreamble(w);
  const a1 = w.add(N.pg('Apply State (new booking)', 'fn_apply_booking_state', TD('base')), 5, 0);
  const i10 = w.add(N.code('To WA-10', 'toPatientFlow'), 6, 0);
  const r10 = w.add(N.exec('Run WA-10', 'WA-10', { alwaysOutputData: true }), 7, 0);
  const d24 = w.add(N.pg('Make 24h Job Due', 'fn_test_make_due', `{ booking_uid: ${TD('base.booking_uid')}, reminder_type: 'reminder_24h' }`), 8, 0);
  const x1 = w.add(N.exec('Dispatcher Run 1', 'WA-21', { mode: 'once', alwaysOutputData: true }), 9, 0);
  const x2 = w.add(N.exec('Dispatcher Run 2', 'WA-21', { mode: 'once', alwaysOutputData: true }), 10, 0);
  const d2 = w.add(N.pg('Make 2h Job Due', 'fn_test_make_due', `{ booking_uid: ${TD('base.booking_uid')}, reminder_type: 'reminder_2h' }`), 11, 0);
  const x3 = w.add(N.exec('Dispatcher Run 3', 'WA-21', { mode: 'once', alwaysOutputData: true }), 12, 0);
  const x4 = w.add(N.exec('Dispatcher Run 4', 'WA-21', { mode: 'once', alwaysOutputData: true }), 13, 0);
  const sn = w.add(N.pg('Snapshot', 'fn_appointment_snapshot', `{ booking_uid: ${TD('base.booking_uid')} }`), 14, 0);
  const as = w.add(N.code('Assert', 'assertReminders'), 15, 0);
  w.chain(td, a1, i10, r10, d24, x1, x2, d2, x3, x4, sn, as); record(w, as, 16);
}
{
  const w = def('WA-95', 'WA-95 Failure Simulation', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-95 Failure simulation (DRY_RUN)\nScenarios 11, 12, 13, 14, 20, 22: invalid number, no consent, opted-out patient, START, duplicate webhook delivery, stale event, uncertain send.\n\nScenarios 15–18 and 21 (expired token, network timeout, DB down, concurrent dispatchers) need controlled manual steps: see docs/TEST_PLAN.md.', 500, 200), 0, -2);
  const td = testPreamble(w);
  const b1 = w.add(N.pg('Apply State (bad phone)', 'fn_apply_booking_state', TD('bad_phone')), 5, 0);
  const b2 = w.add(N.code('To WA-10 (bad phone)', 'toPatientFlow'), 6, 0);
  const b3 = w.add(N.exec('Run WA-10 (bad phone)', 'WA-10', { alwaysOutputData: true }), 7, 0);
  const n1 = w.add(N.pg('Apply State (no consent)', 'fn_apply_booking_state', TD('no_consent')), 8, 0);
  const n2 = w.add(N.code('To WA-10 (no consent)', 'toPatientFlow'), 9, 0);
  const n3 = w.add(N.exec('Run WA-10 (no consent)', 'WA-10', { alwaysOutputData: true }), 10, 0);
  const o0 = w.add(N.pg('Inbound STOP', 'fn_record_inbound',
    `{ phone_number_id: ${TD('phone_number_id')}, messages: [ { id: 'test_stop_' + ${TD('run_id')}, from: '919876543210', timestamp: ${TD('now_unix')}, type: 'text', text: 'STOP', classification: 'opt_out' } ] }`), 11, 0);
  const o1 = w.add(N.pg('Apply State (opted out)', 'fn_apply_booking_state', TD('optout_booking')), 12, 0);
  const o2 = w.add(N.code('To WA-10 (opted out)', 'toPatientFlow'), 13, 0);
  const o3 = w.add(N.exec('Run WA-10 (opted out)', 'WA-10', { alwaysOutputData: true }), 14, 0);
  const o4 = w.add(N.pg('Inbound START', 'fn_record_inbound',
    `{ phone_number_id: ${TD('phone_number_id')}, messages: [ { id: 'test_start_' + ${TD('run_id')}, from: '919876543210', timestamp: ${TD('now_unix')}, type: 'text', text: 'START', classification: 'opt_in' } ] }`), 15, 0);
  const d1 = w.add(N.pg('Duplicate Webhook #1', 'fn_record_webhook_event', `{ source: 'test', event_type: 'BOOKING_CREATED', dedupe_key: 'dup_' + ${TD('run_id')} }`), 16, 0);
  const d2 = w.add(N.pg('Duplicate Webhook #2', 'fn_record_webhook_event', `{ source: 'test', event_type: 'BOOKING_CREATED', dedupe_key: 'dup_' + ${TD('run_id')} }`), 17, 0);
  const bs = w.add(N.pg('Apply State (base)', 'fn_apply_booking_state', TD('base')), 18, 0);
  const sl = w.add(N.pg('Apply State (stale event)', 'fn_apply_booking_state', TD('stale')), 19, 0);
  const cx = w.add(N.pg('Context For Uncertain Test', 'fn_message_context',
    `{ appointment_id: ${FIRST('Apply State (base)', '.result.appointment_id')}, message_type: 'appointment_confirmation', idempotency_key: 'uncertain_' + ${TD('run_id')} }`), 20, 0);
  const un = w.add(N.pg('Simulate Uncertain Send', 'fn_test_simulate_uncertain', '{ engine_input: $json.result }'), 21, 0);
  const s1 = w.add(N.pg('Snapshot (bad phone)', 'fn_appointment_snapshot', `{ booking_uid: ${TD('bad_phone.booking_uid')} }`), 22, 0);
  const s2 = w.add(N.pg('Snapshot (no consent)', 'fn_appointment_snapshot', `{ booking_uid: ${TD('no_consent.booking_uid')} }`), 23, 0);
  const s3 = w.add(N.pg('Snapshot (opted out)', 'fn_appointment_snapshot', `{ booking_uid: ${TD('optout_booking.booking_uid')} }`), 24, 0);
  const as = w.add(N.code('Assert', 'assertFailures'), 25, 0);
  w.chain(td, b1, b2, b3, n1, n2, n3, o0, o1, o2, o3, o4, d1, d2, bs, sl, cx, un, s1, s2, s3, as); record(w, as, 26);
}

{
  const w = def('WA-96', 'WA-96 Final Live-Template Test (TEST_API)', { folder: '04 - TESTING' });
  w.add(N.note('About', '## WA-96 Final live-template test — sends REAL WhatsApp messages\nOnly in TEST_API, only to the pilot clinic\'s allow-listed number (allowlist[0]). Refuses in LIVE or DRY_RUN.\n\nBooking (+26h) → **confirmation** (WA-10) → 24h job made due → **reminder** via the real dispatcher (WA-21) → cancel → **cancellation** (WA-11) → 2h reminder must be stopped.\nExpect exactly 3 messages. Results → `wa.test_results`.', 560, 260), 0, -2);
  const t = w.add(N.manual('Run Final Test'), 0, 0);
  const g = w.add(N.pg('Environment Guard', 'fn_health_snapshot', '{}'), 1, 0);
  const fg = w.add(N.code('Final Guard', 'finalGuard'), 2, 0);
  const fd = w.add(N.code('Final Data', 'finalData'), 3, 0);
  const FD = (k) => FIRST('Final Data', '.' + k);
  const a1 = w.add(N.pg('Apply State (booking)', 'fn_apply_booking_state', FD('base')), 4, 0);
  const i10 = w.add(N.code('To WA-10', 'toPatientFlowLive'), 5, 0);
  const r10 = w.add(N.exec('Run WA-10 (confirmation)', 'WA-10', { alwaysOutputData: true }), 6, 0);
  const due = w.add(N.pg('Make 24h Reminder Due', 'fn_test_make_due', `{ booking_uid: ${FD('base.booking_uid')}, reminder_type: 'reminder_24h' }`), 7, 0);
  const x1 = w.add(N.exec('Dispatcher Run (reminder)', 'WA-21', { mode: 'once', alwaysOutputData: true }), 8, 0);
  const c1 = w.add(N.pg('Apply State (cancel)', 'fn_apply_booking_state', FD('cancel')), 9, 0);
  const i11 = w.add(N.code('To WA-11', 'toPatientFlowLive'), 10, 0);
  const r11 = w.add(N.exec('Run WA-11 (cancellation)', 'WA-11', { alwaysOutputData: true }), 11, 0);
  const sn = w.add(N.pg('Snapshot', 'fn_appointment_snapshot', `{ booking_uid: ${FD('base.booking_uid')} }`), 12, 0);
  const as = w.add(N.code('Assert', 'assertFinal'), 13, 0);
  const rec = w.add(N.pg('Record Test Results', 'fn_record_test_result', '$json'), 14, 0);
  w.chain(t, g, fg, fd, a1, i10, r10, due, x1, c1, i11, r11, sn, as, rec);
}

// ───────────────────────── write ─────────────────────────
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith('.json')) unlinkSync(path.join(OUT, f));
const manifest = [];
for (const w of workflows) {
  const json = w.toJSON();
  for (const n of json.nodes) delete n._codeKey;
  const file = `${w.key}.json`;
  writeFileSync(path.join(OUT, file), JSON.stringify(json, null, 2) + '\n');
  manifest.push({ key: w.key, name: w.name, folder: w.folder, file, nodes: json.nodes.length,
                  calls: [...new Set(JSON.stringify(json).match(/__WF_[A-Z0-9-]+__/g) || [])].map((s) => s.slice(5, -2)),
                  credentials: [...new Set(JSON.stringify(json).match(/__CRED_[A-Z0-9_]+__/g) || [])] });
}
writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ generated: new Date().toISOString(), n8n: '2.46.6', workflows: manifest }, null, 2) + '\n');
console.log(`Wrote ${workflows.length} workflows to ${OUT}`);
for (const m of manifest) console.log(`  ${m.key.padEnd(6)} ${String(m.nodes).padStart(3)} nodes  ${m.name}`);
export { workflows };
