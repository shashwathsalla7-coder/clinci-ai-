// Unit tests for the JavaScript inside n8n Code nodes, run with a small n8n-like harness.
//   node tools/test-code-nodes.mjs
import { CODE } from './workflow-src/code.mjs';
import { TEST_CODE } from './workflow-src/test-code.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// Runs one Code node. nodes = { 'Node Name': json } for $('Node Name').first()/.item
async function run(key, input, nodes = {}) {
  const c = CODE[key] || TEST_CODE[key];
  const items = (Array.isArray(input) ? input : [input]).map((j) => ({ json: j }));
  const $ = (name) => {
    if (!(name in nodes)) throw new Error(`Referenced node "${name}" has not been executed`);
    const v = nodes[name]; return { first: () => ({ json: v }), item: { json: v }, all: () => (Array.isArray(v) ? v : [v]).map((j) => ({ json: j })), isExecuted: true };
  };
  const $execution = { id: '4242' };
  const $input = { first: () => items[0], all: () => items };
  if (c.mode === 'runOnceForAllItems') {
    const f = new AsyncFunction('$input', '$', '$execution', c.js);
    return await f($input, $, $execution);
  }
  const out = [];
  for (const it of items) {
    const f = new AsyncFunction('$json', '$input', '$', '$execution', c.js);
    out.push(await f(it.json, $input, $, $execution));
  }
  return out;
}
const results = [];
async function t(name, fn) { try { await fn(); results.push([true, name]); } catch (e) { results.push([false, name, e.message]); } }
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); };
const ok = (c, m, x) => { if (!c) throw new Error(m + (x !== undefined ? ' :: ' + JSON.stringify(x) : '')); };

// ── WA-02 engine
await t('Normalize: rejects multi-item calls', async () => {
  let threw = false; try { await run('engineNormalize', [{}, {}]); } catch { threw = true; } ok(threw, 'did not throw');
});
await t('Normalize: strips newlines/tabs and 4+ spaces from variables', async () => {
  const [r] = await run('engineNormalize', { template_variables: ['a\nb', 'c\t\td', 'e      f'], environment: 'test_api' });
  eq(r.json.template_variables, ['a b', 'c d', 'e   f'], 'vars'); eq(r.json.environment, 'TEST_API', 'env');
});
const prep = { decision: 'SEND', environment: 'TEST_API', log_id: 7, to: '919876543210', phone_number_id: '9000000000000002',
  graph_api_version: 'v27.0', message_kind: 'template', template_name: 'appointment_confirmation', template_language: 'en',
  template_variables: ['Asha', 'Dr Ravi', 'Clinic', 'Mon, 10 Nov 2026', '10:30 AM'], idempotency_key: 'confirm:x', biz_opaque_callback_data: 'confirm:x|TEST_API' };
await t('Build request: official Cloud API template payload', async () => {
  const [r] = await run('engineBuildRequest', { result: prep });
  eq(r.json.request.url, 'https://graph.facebook.com/v27.0/9000000000000002/messages', 'url');
  const b = r.json.request.body;
  ok(b.messaging_product === 'whatsapp' && b.type === 'template' && b.to === '919876543210', 'body', b);
  eq(b.template.components[0].parameters.map((p) => p.text), prep.template_variables, 'params');
  eq(b.biz_opaque_callback_data, 'confirm:x|TEST_API', 'opaque');
});
await t('Build request: hello_world has no components', async () => {
  const [r] = await run('engineBuildRequest', { result: { ...prep, template_name: 'hello_world', template_language: 'en_US', template_variables: [] } });
  ok(!('components' in r.json.request.body.template), 'components present');
});
await t('Build request: text reply payload', async () => {
  const [r] = await run('engineBuildRequest', { result: { ...prep, message_kind: 'text', text_body: 'Thanks' } });
  eq(r.json.request.body.text, { preview_url: false, body: 'Thanks' }, 'text');
});
await t('Build request: nothing built when not SEND', async () => {
  const [r] = await run('engineBuildRequest', { result: { decision: 'BLOCKED', reason: 'NO_CONSENT' } });
  eq(r.json.request, { url: null, body: null }, 'req');
});
const ctx = { 'Build Meta Request': { prep } };
const classify = async (res) => (await run('engineClassify', res, ctx))[0].json;
await t('Classify: 200 + messages[0].id → accepted', async () => {
  const r = await classify({ statusCode: 200, body: { messages: [{ id: 'wamid.ABC' }] } });
  ok(r.outcome === 'accepted' && r.whatsapp_message_id === 'wamid.ABC' && r.log_id === 7, 'accepted', r);
});
await t('Classify: 200 without id → uncertain', async () => { eq((await classify({ statusCode: 200, body: {} })).outcome, 'uncertain', 'o'); });
const cases = [
  [{ statusCode: 400, body: { error: { code: 132001, message: 'template does not exist' } } }, 'failed', 'template', false],
  [{ statusCode: 400, body: { error: { code: 132000 } } }, 'failed', 'template', false],
  [{ statusCode: 400, body: { error: { code: 131030 } } }, 'failed', 'validation', false],
  [{ statusCode: 400, body: { error: { code: 131047 } } }, 'failed', 'policy', false],
  [{ statusCode: 400, body: { error: { code: 131026 } } }, 'failed', 'delivery_failed', false],
  [{ statusCode: 401, body: { error: { code: 190, type: 'OAuthException' } } }, 'failed', 'authentication', false],
  [{ statusCode: 403, body: { error: { code: 10 } } }, 'failed', 'authorization', false],
  [{ statusCode: 403, body: { error: { code: 200 } } }, 'failed', 'authorization', false],
  [{ statusCode: 429, body: { error: { code: 130429 } } }, 'failed', 'rate_limit', true],
  [{ statusCode: 400, body: { error: { code: 131056 } } }, 'failed', 'rate_limit', true],
  [{ statusCode: 400, body: { error: { code: 80007 } } }, 'failed', 'rate_limit', true],
  [{ statusCode: 500, body: { error: { code: 131000 } } }, 'failed', 'network', true],
  [{ statusCode: 503, body: 'Service Unavailable' }, 'failed', 'network', true],
  [{ statusCode: 429, body: {} }, 'failed', 'rate_limit', true],
  [{ error: { message: 'timeout of 20000ms exceeded', code: 'ECONNABORTED' } }, 'uncertain', 'uncertain_delivery', false],
  [{ error: { message: 'socket hang up', code: 'ECONNRESET' } }, 'uncertain', 'uncertain_delivery', false],
  [{ error: { message: 'connect ECONNREFUSED 1.2.3.4:443' } }, 'failed', 'network', true],
  [{ error: { message: 'getaddrinfo ENOTFOUND graph.facebook.com' } }, 'failed', 'network', true],
  [{ error: { message: 'Credentials not found' } }, 'failed', 'configuration', false],
];
for (const [res, outcome, cls, retry] of cases) {
  await t(`Classify: ${res.statusCode ?? res.error.message.slice(0, 28)} ${res.body?.error?.code ?? ''} → ${outcome}/${cls}`, async () => {
    const r = await classify(res); ok(r.outcome === outcome && r.error_class === cls && r.is_retryable === retry, 'class', r);
  });
}
await t('Result (not sent): DRY_RUN maps to dry_run and echoes job id', async () => {
  const [r] = await run('engineResultNoSend', { prep: { decision: 'DRY_RUN', log_id: 3, environment: 'DRY_RUN', warnings: [] }, request: { url: 'u', body: {} } },
    { 'Normalize Input': { reminder_job_id: 55, appointment_id: 9, message_type: 'appointment_reminder_24h', idempotency_key: 'job:9' } });
  ok(r.json.status === 'dry_run' && r.json.reminder_job_id === 55 && r.json.dry_run_request, 'map', r.json);
});
await t('Result (sent): carries classification + wamid', async () => {
  const [r] = await run('engineResultSent', { result: { whatsapp_message_id: 'wamid.Z' } },
    { 'Build Meta Request': { prep }, 'Classify Meta Response': { outcome: 'accepted', is_retryable: false }, 'Normalize Input': { reminder_job_id: 1 } });
  ok(r.json.status === 'accepted' && r.json.whatsapp_message_id === 'wamid.Z' && r.json.reminder_job_id === 1, 'sent', r.json);
});

// ── WA-01 Cal.com
const calBody = { triggerEvent: 'BOOKING_CREATED', createdAt: '2026-11-08T10:00:00.000Z',
  payload: { uid: 'bk_1', eventTypeId: 7242057, startTime: 's', endTime: 'e', status: 'ACCEPTED',
             attendees: [{ name: 'Asha', email: 'a@x.com', phoneNumber: '+919811111111' }], responses: { attendeePhoneNumber: { value: '+919822222222' }, whatsapp_consent: { value: true } } } };
await t('Cal.com normalise: wrapped payload, dedupe key, no PII in summary', async () => {
  const [r] = await run('calcomNormalizeEvent', {}, { 'Cal.com Webhook': { body: calBody } });
  ok(r.json.is_booking_event && r.json.booking_uid === 'bk_1' && r.json.dedupe_key === 'BOOKING_CREATED:bk_1:2026-11-08T10:00:00.000Z', 'norm', r.json);
  ok(!JSON.stringify(r.json.summary).includes('@') && !JSON.stringify(r.json.summary).includes('9811'), 'PII in summary', r.json.summary);
  eq(r.json.hint, { attendee_phone: '+919822222222', whatsapp_consent: true, feedback_consent: null }, 'hint');
});
await t('Cal.com normalise: flat MEETING_ENDED is not a booking event', async () => {
  const [r] = await run('calcomNormalizeEvent', {}, { 'Cal.com Webhook': { body: { triggerEvent: 'MEETING_ENDED', uid: 'bk_1', eventTypeId: 1 } } });
  ok(r.json.booking_uid === 'bk_1' && r.json.is_booking_event === false, 'meeting', r.json);
});
await t('Cal.com normalise: PING', async () => {
  const [r] = await run('calcomNormalizeEvent', {}, { 'Cal.com Webhook': { body: { triggerEvent: 'PING' } } });
  ok(r.json.is_ping === true, 'ping');
});
const evCtx = { 'Merge Event Context': { event_id: 11, trigger_event: 'BOOKING_RESCHEDULED', event_type_id: 7242057,
  summary: { rescheduleUid: 'bk_old', createdAt: '2026-11-08T10:00:00Z' }, hint: { attendee_phone: '+919833333333', whatsapp_consent: null } } };
await t('Canonical: uses authoritative API data; phone from bookingFieldsResponses; checkbox consent', async () => {
  const api = { status: 'success', data: { id: 5, uid: 'bk_new', status: 'accepted', start: '2026-11-10T05:00:00.000Z', end: '2026-11-10T05:30:00.000Z',
    eventType: { id: 7242057 }, attendees: [{ name: 'Asha', email: 'a@x.com', timeZone: 'Asia/Kolkata' }],
    bookingFieldsResponses: { attendeePhoneNumber: '+919844444444', whatsapp_consent: ['yes'] }, rescheduledFromUid: 'bk_old', updatedAt: '2026-11-08T10:00:01Z' } };
  const [r] = await run('calcomCanonical', api, evCtx);
  const j = r.json;
  ok(j.fetch_ok && j.booking_uid === 'bk_new' && j.attendee_phone === '+919844444444' && j.whatsapp_consent === true
     && j.rescheduled_from_uid === 'bk_old' && j.source_updated_at === '2026-11-08T10:00:01Z' && j.event_id === 11, 'canon', j);
  ok(j.feedback_consent === null, 'feedback consent must be null when the form has no such field', j.feedback_consent);
});
await t('Canonical: separate feedback checkbox → feedback_consent (true when ticked, false when unticked)', async () => {
  const mk = (fb) => ({ status: 'success', data: { id: 6, uid: 'bk_fb', status: 'accepted', start: '2026-11-10T05:00:00.000Z', end: '2026-11-10T05:30:00.000Z',
    eventType: { id: 7242057 }, attendees: [{ name: 'Asha', timeZone: 'Asia/Kolkata' }],
    bookingFieldsResponses: { attendeePhoneNumber: '+919844444444', whatsapp_consent: true, feedback_consent: fb } } });
  const [y] = await run('calcomCanonical', mk(true), evCtx);
  const [n] = await run('calcomCanonical', mk(false), evCtx);
  ok(y.json.feedback_consent === true && n.json.feedback_consent === false && y.json.whatsapp_consent === true, 'fb', [y.json.feedback_consent, n.json.feedback_consent]);
});
await t('Canonical: API error → fetch_ok false (event marked failed, not silently dropped)', async () => {
  const [r] = await run('calcomCanonical', { error: { message: 'Request failed with status code 404' } }, evCtx);
  ok(r.json.fetch_ok === false && r.json.event_id === 11, 'fail', r.json);
});

await t('Canonical: Cal.com 401/404 are permanent (not retried); 5xx/timeout stay retryable network errors', async () => {
  const c = async (err) => (await run('calcomCanonical', { error: err }, evCtx))[0].json;
  const a = await c({ message: '401 - "{\\"status\\":\\"error\\"}"' });
  ok(a.error_class === 'authentication' && a.is_retryable === false && a.http_status === 401, '401', a);
  const b = await c({ message: 'Request failed with status code 404' });
  ok(b.error_class === 'validation' && b.is_retryable === false, '404', b);
  const d = await c({ message: '503 - Service Unavailable' });
  ok(d.error_class === 'network' && d.is_retryable === true, '503', d);
  const e = await c({ message: 'timeout of 15000ms exceeded' });
  ok(e.error_class === 'network' && e.is_retryable === true && e.http_status === null, 'timeout', e);
});

// ── WA-03 / WA-05 Meta
await t('Meta split: statuses and messages, dedupe material', async () => {
  const body = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    statuses: [{ id: 'wamid.1', status: 'delivered', timestamp: '1', recipient_id: '9198', biz_opaque_callback_data: 'k|TEST_API' }],
    messages: [{ id: 'wamid.in', from: '919876543210', type: 'text', text: { body: 'STOP' } }] } }] }] };
  const [r] = await run('metaSplit', {}, { 'Meta Events (POST)': { body } });
  ok(r.json.statuses.length === 1 && r.json.messages.length === 1 && r.json.dedupe_material === 'wamid.1|delivered,wamid.in', 'split', r.json);
  ok(!('recipient_id' in r.json.statuses[0]), 'phone kept in statuses');
});
const cl = async (m) => (await run('inboundClassify', { messages: [m] }))[0].json.messages[0].classification;
const txt = (s) => ({ id: 'x', from: '91', type: 'text', text: { body: s } });
const expect = [['STOP', 'opt_out'], ['  Stop. ', 'opt_out'], ['unsubscribe', 'opt_out'], ['बंद', 'opt_out'], ['START', 'opt_in'],
  ['Yes', 'confirm'], ['ok', 'confirm'], ['👍', 'confirm'], ['I want to cancel my appointment', 'cancel_request'],
  ["I can't come tomorrow", 'cancel_request'], ['Can I reschedule to Friday?', 'reschedule_request'], ['please change the time', 'reschedule_request'],
  ['I want to talk to a person', 'human'], ['stop the pain please', 'unknown'], ['Is fasting needed before the test?', 'unknown'],
  // EMERGENCY words → 108 reply + immediate staff alert
  ['My father has severe chest pain', 'emergency'], ["I can't breathe properly", 'emergency'], ['she fainted in the bathroom', 'emergency'],
  ['amma ki gunde noppi ga undi', 'emergency'], ['naaku upiri adatledu', 'emergency'], ['papa ko seene me dard hai', 'emergency'],
  ['నాకు ఛాతీ నొప్పి గా ఉంది', 'emergency'], ['वो बेहोश हो गए', 'emergency'], ['I want to kill myself', 'emergency'],
  ['Cancel please, chest pain is better now', 'emergency'],
  ['Do you treat back pain?', 'unknown'], ['can I come at 5 for my fits checkup', 'emergency'],
  // DPDP data requests
  ['MY DATA', 'data_access'], ['what data do you have about me?', 'data_access'], ['Delete my data', 'data_erasure'],
  ['please erase my information', 'data_erasure'], ['naa data delete cheyyandi', 'data_erasure'], ['delete my appointment please', 'unknown']];
for (const [s, want] of expect) await t(`Inbound "${s}" → ${want}`, async () => eq(await cl(txt(s)), want, 'cls'));
await t('Inbound: image → media; CONFIRM button payload → confirm', async () => {
  eq(await cl({ id: 'x', from: '91', type: 'image' }), 'media', 'media');
  eq(await cl({ id: 'x', from: '91', type: 'button', button: { payload: 'CONFIRM', text: 'Confirm' } }), 'confirm', 'button');
});
await t('Inbound: emoji reaction / system notice → ignored (no staff escalation, no auto-reply)', async () => {
  eq(await cl({ id: 'x', from: '91', type: 'reaction', reaction: { message_id: 'wamid.Z', emoji: '👍' } }), 'ignored', 'reaction');
  eq(await cl({ id: 'x', from: '91', type: 'system', system: { body: 'User changed number' } }), 'ignored', 'system');
  eq(await cl({ id: 'x', from: '91', type: 'unsupported' }), 'ignored', 'unsupported');
});
await t('Buttons: payload ACTION:<appointment_id> → classification + appointment id; plain payloads still work', async () => {
  const one = async (m) => (await run('inboundClassify', { messages: [m] }))[0].json.messages[0];
  const b = (p) => ({ id: 'x', from: '91', type: 'button', button: { payload: p, text: 'x' } });
  let r = await one(b('CONFIRM:123'));    ok(r.classification === 'confirm' && r.button_appointment_id === '123', 'confirm', r);
  r = await one(b('CANCEL:45'));          ok(r.classification === 'cancel_request' && r.button_appointment_id === '45', 'cancel', r);
  r = await one(b('RESCHEDULE:7'));       ok(r.classification === 'reschedule_request' && r.button_appointment_id === '7', 'reschedule', r);
  r = await one(b('CONFIRM'));            ok(r.classification === 'confirm' && r.button_appointment_id === null, 'plain', r);
  r = await one(b('CANCEL:12; DROP'));    ok(r.button_appointment_id === null && r.classification !== 'cancel_request', 'junk payload must not act', r);
  r = await one({ id: 'x', from: '91', type: 'text', text: { body: 'CANCEL:45' } });
  ok(r.button_appointment_id === null, 'typed text must never carry an appointment id', r);
});
await t('Follow-up buttons: FU_*:<appointment_id> → followup_choice; typed "1 week" is not a tap', async () => {
  const one = async (m) => (await run('inboundClassify', { messages: [m] }))[0].json.messages[0];
  const b = (p, text = 'x') => ({ id: 'x', from: '91', type: 'button', button: { payload: p, text } });
  for (const p of ['FU_WEEK', 'FU_TWO_WEEKS', 'FU_MONTH', 'FU_THREE_MONTHS', 'FU_NONE']) {
    const r = await one(b(p + ':88', 'x'));
    ok(r.classification === 'followup_choice' && r.button_appointment_id === '88' && r.button_payload === p + ':88', p, r);
  }
  const typed = await one({ id: 'x', from: '91', type: 'text', text: { body: 'FU_WEEK:88' } });
  ok(typed.classification !== 'followup_choice' && typed.button_appointment_id === null, 'typed text acted as a tap', typed);
});
await t('WA-22: one engine call per reception number', async () => {
  const items = await run('callListSplit', { result: { ok: true, sends: [{ patient_phone: '1', recipient_kind: 'staff' }, { patient_phone: '2', recipient_kind: 'staff' }] } });
  ok(items.length === 2 && items[1].json.patient_phone === '2' && items[0].json.recipient_kind === 'staff', 'split', items);
  ok((await run('callListSplit', { result: { ok: true, sends: [] } })).length === 0, 'nothing to send');
});
await t('Engine: button payloads become quick_reply button components in template order', async () => {
  const [r] = await run('engineBuildRequest', { result: { decision: 'SEND', graph_api_version: 'v27.0', phone_number_id: '1', to: '919800000000',
    message_kind: 'template', template_name: 'appointment_reminder_24h_professional_btn', template_language: 'en',
    template_variables: ['A'], button_payloads: ['CONFIRM:9', 'RESCHEDULE:9', 'CANCEL:9'], biz_opaque_callback_data: 'k|TEST_API' } });
  const c = r.json.request.body.template.components;
  ok(c.length === 4 && c[0].type === 'body' && c[1].type === 'button' && c[1].sub_type === 'quick_reply' && c[1].index === '0'
     && c[1].parameters[0].payload === 'CONFIRM:9' && c[3].index === '2' && c[3].parameters[0].payload === 'CANCEL:9', 'components', c);
  const [p] = await run('engineBuildRequest', { result: { decision: 'SEND', graph_api_version: 'v27.0', phone_number_id: '1', to: '91',
    message_kind: 'template', template_name: 'x', template_language: 'en', template_variables: ['A'], button_payloads: [] } });
  ok(p.json.request.body.template.components.length === 1, 'plain template must have no button components', p.json.request.body.template);
});
await t('Cancel branch: only auto-cancel results become Cal.com calls; outcome needs HTTP 2xx + status success', async () => {
  const acts = await run('inboundCancelActions', {}, { 'Record Inbound & Apply': { result: { results: [
    { id: 'a', clinic_id: 1, inbound_id: 5, appointment_id: 9, action: 'calcom_cancel' },
    { id: 'b', clinic_id: 1, inbound_id: 6, appointment_id: 9, action: null },
    { id: 'c', duplicate: true, clinic_id: 1, inbound_id: 7, appointment_id: 9, action: 'calcom_cancel' } ] } } });
  ok(acts.length === 1 && acts[0].json.inbound_id === 5 && acts[0].json.appointment_id === 9, 'actions', acts);
  const tgt = { 'Cancel Target': { result: { ok: true, inbound_id: '5', booking_uid: 'u' } } };
  let [o] = await run('inboundCancelOutcome', { statusCode: 200, body: { status: 'success', data: { status: 'cancelled' } } }, tgt);
  ok(o.json.ok === true && o.json.inbound_id === '5', 'success', o.json);
  [o] = await run('inboundCancelOutcome', { statusCode: 401, body: { status: 'error' } }, tgt);
  ok(o.json.ok === false && /401/.test(o.json.error), '401', o.json);
  [o] = await run('inboundCancelOutcome', { error: { message: 'timeout' } }, tgt);
  ok(o.json.ok === false, 'no response', o.json);
  [o] = await run('inboundCancelOutcome', { result: { ok: false } }, { 'Cancel Target': { result: { ok: false, inbound_id: '5', error: 'APPOINTMENT_NOT_ACTIVE' } } });
  ok(o.json.ok === false && o.json.error === 'APPOINTMENT_NOT_ACTIVE', 'target refused', o.json);
});
await t('AI: only ai_turn results start WA-40; answers go back to the database unchanged, tagged with the execution', async () => {
  const turns = await run('inboundAiTurns', {}, { 'Record Inbound & Apply': { result: { results: [
    { id: 'a', inbound_id: 11, action: 'ai_turn' }, { id: 'b', inbound_id: 12, action: null }, { id: 'c', inbound_id: 13, action: 'calcom_cancel' },
    { id: 'd', inbound_id: 14, action: 'ai_turn', duplicate: true } ] } } });
  ok(turns.length === 1 && turns[0].json.inbound_id === 11, 'turns', turns);
  const [st] = await run('aiStart', { inbound_id: 11 });
  ok(st.json.kind === 'start' && st.json.inbound_id === 11 && typeof st.json.execution_id === 'string' && st.json.execution_id.length > 0, 'start', st.json);
  const content = [{ type: 'thinking', thinking: '', signature: 'abc' }, { type: 'tool_use', id: 'toolu_1', name: 'list_my_appointments', input: {} }];
  const [m] = await run('aiModelResult', { statusCode: 200, body: { type: 'message', content, stop_reason: 'tool_use' } });
  ok(m.json.kind === 'model' && m.json.status === 200 && JSON.stringify(m.json.body.content) === JSON.stringify(content) && m.json.execution_id === st.json.execution_id, 'model', m.json);
  const [ms] = await run('aiModelResult', { statusCode: 529, body: '{"type":"error","error":{"type":"overloaded_error"}}' });
  ok(ms.json.status === 529 && ms.json.body.error.type === 'overloaded_error', 'model error body as string', ms.json);
  const [me] = await run('aiModelResult', { error: { message: 'ETIMEDOUT' } });
  ok(me.json.status === 0 && me.json.kind === 'model', 'no response', me.json);
  const [h] = await run('aiToolResult', { statusCode: 201, body: { status: 'success', data: { uid: 'u' } } });
  ok(h.json.kind === 'http' && h.json.status === 201 && h.json.body.data.uid === 'u', 'tool', h.json);
  const [ri] = await run('aiReplyInput', { result: { action: 'reply', reply: { clinic_id: 1, text_body: 'hi', message_kind: 'text' } } });
  ok(ri.json.text_body === 'hi' && ri.json.message_kind === 'text', 'reply input', ri.json);
  const [rs] = await run('aiReplySent', { status: 'accepted' });
  ok(rs.json.kind === 'sent' && rs.json.send_status === 'accepted', 'sent', rs.json);
});
await t('Template sync: one call per waiting account; a failed Meta call stores nothing', async () => {
  const split = await run('templateSyncSplit', { result: { ok: true, targets: [{ clinic_id: 1, environment: 'TEST_API', url: 'u1' }, { clinic_id: 2, environment: 'TEST_API', url: 'u2' }] } });
  ok(split.length === 2 && split[1].json.url === 'u2', 'split', split);
  ok((await run('templateSyncSplit', { result: { ok: true, targets: [] } })).length === 0, 'nothing pending → no call');
  const acc = { 'One Item Per Account': { clinic_id: 1, environment: 'TEST_API' } };
  const [good] = await run('templateSyncPayload', { statusCode: 200, body: { data: [{ name: 'x_btn', language: 'en', status: 'APPROVED', id: '9' }] } }, acc);
  ok(good.json.clinic_id === 1 && good.json.templates.length === 1 && good.json.templates[0].status === 'APPROVED', 'payload', good.json);
  const [bad] = await run('templateSyncPayload', { statusCode: 401, body: { error: { message: 'bad token' } } }, acc);
  ok(Array.isArray(bad.json.templates) && bad.json.templates.length === 0, 'failed call must store nothing', bad.json);
});
await t('WA-09: one Meta call per planned request; answers are paired in order; nothing to do still answers', async () => {
  const plan = { result: { ok: true, action: 'check', clinic_id: 1, environment: 'TEST_API', requests: [
    { kind: 'subscribed_apps', method: 'GET', url: 'u1' }, { kind: 'phone', method: 'GET', url: 'u2' } ] } };
  const items = await run('setupSplit', plan);
  ok(items.length === 2 && items[0].json.environment === 'TEST_API' && items[1].json.kind === 'phone', 'split', items);
  const empty = await run('setupSplit', { result: { ...plan.result, requests: [] } });
  ok(empty.length === 1 && empty[0].json.skip === true, 'empty plan must still produce one item', empty);
  const nodes = { 'Plan Meta Calls': plan, 'One Item Per Call': items.map((i) => i.json) };
  const [col] = await run('setupCollect', [{ statusCode: 200, body: { data: [] } }, { statusCode: 400, body: '{"error":{"message":"x"}}' }], nodes);
  ok(col.json.results.length === 2 && col.json.results[0].kind === 'subscribed_apps' && col.json.results[1].status === 400
     && col.json.results[1].body.error.message === 'x' && col.json.clinic_id === 1, 'collect', col.json);
  const [none] = await run('setupCollect', [{}], { 'Plan Meta Calls': { result: { ...plan.result, requests: [] } }, 'One Item Per Call': empty.map((i) => i.json) });
  ok(none.json.results.length === 0, 'skip item must not become a result', none.json);
  const [ex] = await run('setupExtract', {}, { 'Platform: WhatsApp Setup': { headers: { authorization: 'Bearer abc' }, body: { clinic_slug: 'c', action: 'check', only: ['a'], evil: 1 } } });
  ok(ex.json.signature === 'Bearer abc' && ex.json.request.action === 'check' && !('evil' in ex.json.request), 'extract', ex.json);
});
await t('Replies: only non-duplicate results with a reply become engine calls', async () => {
  const out = await run('inboundReplies', {}, { 'Record Inbound & Apply': { result: { results: [
    { id: 'w1', clinic_id: 7, environment: 'TEST_API', from: '919876543210', reply_key: 'opt_out_ack', reply_text: 'You have been unsubscribed' },
    { id: 'w2', duplicate: true }, { id: 'w3', from: '91', reply_key: null },
    { id: 'w4', ignored: true, reason: 'UNKNOWN_PHONE_NUMBER_ID' },
    { id: 'w5', clinic_id: 9, environment: 'DRY_RUN', from: '919800000000', reply_key: 'handoff_ack', reply_text: 'Team will reply' } ] } } });
  ok(out.length === 2 && out[0].json.idempotency_key === 'reply:w1' && out[0].json.message_kind === 'text' && out[0].json.environment === 'TEST_API'
     && out[0].json.clinic_id === 7 && out[1].json.clinic_id === 9 && out[1].json.environment === 'DRY_RUN', 'replies', out);
});
await t('Meta split: each inbound message carries the receiving clinic number (phone_number_id)', async () => {
  const body = { entry: [{ changes: [
    { field: 'messages', value: { metadata: { phone_number_id: '111' }, messages: [{ id: 'a', from: '91', type: 'text', text: { body: 'hi' } }] } },
    { field: 'messages', value: { metadata: { phone_number_id: '222' }, messages: [{ id: 'b', from: '91', type: 'text', text: { body: 'hi' } }] } } ] }] };
  const [r] = await run('metaSplit', {}, { 'Meta Events (POST)': { body } });
  eq(r.json.messages.map((m) => m.phone_number_id), ['111', '222'], 'pnid');
  const c = await run('inboundClassify', { messages: r.json.messages });
  eq(c[0].json.messages.map((m) => m.phone_number_id), ['111', '222'], 'pnid kept by classifier');
});
await t('Router context: clinic resolved, Cal.com key NOT copied downstream', async () => {
  const [r] = await run('routerMergeContext', { result: { ok: true, clinic_id: 3, doctor_key: 'ravi', calcom_api_key: 'cal_secret_123' } },
                        { 'Event Context': { booking_uid: 'b1', event_type_id: 1 } });
  ok(r.json.clinic_id === 3 && r.json.doctor_ok === true && !JSON.stringify(r.json).includes('cal_secret'), 'ctx', r.json);
  const [u] = await run('routerMergeContext', { result: { ok: false, error: 'CLINIC_INACTIVE', clinic_id: 3 } }, { 'Event Context': {} });
  ok(u.json.doctor_ok === false && u.json.lookup_error === 'CLINIC_INACTIVE', 'not ready', u.json);
});
await t('Alert email: one email per recipient (clinic staff vs platform operator)', async () => {
  const out = await run('alertEmail', { result: { batches: [
    { email_to: 'desk@clinic.example', count: 1, alerts: [{ severity: 'info', alert_type: 'patient_needs_staff', message: 'reply needed', context: {} }] },
    { email_to: 'ops@platform.example', count: 1, alerts: [{ severity: 'critical', alert_type: 'workflow_error', message: 'x', context: {} }] } ] } });
  ok(out.length === 2 && out[0].json.to === 'desk@clinic.example' && /Patient messages/.test(out[0].json.subject)
     && out[1].json.to === 'ops@platform.example' && /^CRITICAL/.test(out[1].json.subject), 'emails', out);
});
await t('Platform API: token from header, body passed through, actor capped', async () => {
  const [r] = await run('platformExtract', {}, { 'Platform: Clinic Admin': { headers: { authorization: 'Bearer abc' }, body: { action: 'get_clinic', clinic_slug: 's', actor: 'x'.repeat(200) } } });
  ok(r.json.source === 'platform' && r.json.signature === 'Bearer abc' && r.json.request.action === 'get_clinic' && r.json.request.actor.length === 80, 'extract', r.json);
  const [e] = await run('platformExtract', {}, { 'Platform: Clinic Admin': { headers: {}, body: [1, 2] } });
  ok(e.json.signature === '' && !e.json.request.action, 'array body', e.json);
});

// ── WA-04 / WA-00
await t('Error classifier', async () => {
  const c = async (msg) => (await run('errorClassify', { execution: { id: 1, error: { message: msg }, lastNodeExecuted: 'N' }, workflow: { id: 'w', name: 'WA-10' } }))[0].json.error_class;
  eq(await c('connect ECONNREFUSED 127.0.0.1:5432'), 'database', 'db');
  eq(await c('Request failed with status code 401'), 'authentication', 'auth');
  eq(await c('Too many requests (429)'), 'rate_limit', 'rate');
  eq(await c('socket hang up'), 'network', 'net');
});
await t('Health: expired token detected', async () => {
  const [r] = await run('healthEvaluate', { statusCode: 401, body: { error: { code: 190 } } }, { 'Health Snapshot': { result: { issues: [], checked_at: 'x' } } });
  ok(r.json.ok === false && r.json.issues.includes('META_TOKEN_INVALID_OR_EXPIRED'), 'token', r.json);
});

// ── WA-07 template submission
await t('Templates: manual run targets pilot clinic TEST; sub-workflow input respected', async () => {
  const [a] = await run('templateTarget', {});
  ok(a.json.clinic_slug === 'pilot-clinic' && a.json.environment === 'TEST_API', 'manual', a.json);
  const [b] = await run('templateTarget', { clinic_slug: 'sunrise', environment: 'live', only: ['x'] });
  ok(b.json.clinic_slug === 'sunrise' && b.json.environment === 'LIVE' && b.json.only[0] === 'x', 'sub', b.json);
});
await t('Templates: split refuses when the clinic has no WhatsApp account', async () => {
  let threw = false; try { await run('templateSplit', { result: { ok: false, error: 'ACCOUNT_NOT_CONFIGURED' } }); } catch { threw = true; } ok(threw, 'no throw');
  const out = await run('templateSplit', { result: { ok: true, environment: 'TEST_API', templates: [{ template_id: 1 }, { template_id: 2 }] } });
  ok(out.length === 2 && out[1].json.environment === 'TEST_API', 'split', out);
});
await t('Templates: Meta responses matched to templates by order (success, Meta error, no response)', async () => {
  const src = [{ template_id: 11, body: { name: 'a' } }, { template_id: 12, body: { name: 'b' } }, { template_id: 13, body: { name: 'c' } }];
  const out = await run('templateResult', [
    { statusCode: 200, body: { id: '999', status: 'PENDING', category: 'UTILITY' } },
    { statusCode: 400, body: { error: { message: 'Invalid parameter', error_user_msg: 'Template name already exists' } } },
    { error: { message: 'ETIMEDOUT' } } ], { 'Split Templates': src });
  ok(out[0].json.template_id === 11 && out[0].json.meta_template_id === '999' && out[0].json.status === 'PENDING', 'ok', out[0].json);
  ok(out[1].json.template_id === 12 && !out[1].json.meta_template_id && out[1].json.error === 'Template name already exists', 'meta err', out[1].json);
  ok(out[2].json.template_id === 13 && out[2].json.error === 'ETIMEDOUT', 'no response', out[2].json);
});

await t('API report: expired token is a FAIL for every check, including template sync', async () => {
  const out = await run('apiReport', {}, { 'Get Phone Number (TEST)': { statusCode: 401, body: { error: { code: 190 } } },
    'List Templates (TEST)': { statusCode: 401, body: {} }, 'Sync Template Status': { result: { ok: true, updated: 0 } } });
  ok(out.length === 4 && out.every((o) => o.json.result === 'FAIL'), 'report', out.map((o) => o.json.result));
});

// ── test generators
await t('Test data: canonical bookings valid and flagged is_test', async () => {
  const [r] = await run('testData', {}, { 'Test Guard': { run_id: 'run_1' } });
  const j = r.json;
  ok(j.base.is_test && j.resched_new.rescheduled_from_uid === j.base.booking_uid && Date.parse(j.stale.source_updated_at) < Date.parse(j.base.source_updated_at), 'data', j);
});
await t('Test guard refuses when not DRY_RUN', async () => {
  let threw = false; try { await run('testGuard', { result: { environment: 'TEST_API' } }); } catch { threw = true; } ok(threw, 'guard');
});
await t('Test guard targets the pilot clinic and its TEST_API number', async () => {
  const [r] = await run('testGuard', { result: { environment: 'DRY_RUN', clinics: [{ clinic_id: 2, slug: 'other' }, { clinic_id: 1, slug: 'pilot-clinic' }],
    accounts: [{ clinic_id: 2, environment: 'TEST_API', phone_number_id: '222' }, { clinic_id: 1, environment: 'TEST_API', phone_number_id: '111' }] } });
  ok(r.json.clinic_id === 1 && r.json.phone_number_id === '111', 'pilot', r.json);
  const [d] = await run('testData', {}, { 'Test Guard': r.json });
  ok(d.json.phone_number_id === '111' && d.json.clinic_id === 1, 'testData pnid', d.json);
});

// ── WA-96 final live test safety
const snapOk = { environment: 'TEST_API', live_messaging_enabled: false, clinics: [{ clinic_id: 1, slug: 'pilot-clinic', environment: 'TEST_API', test_recipient_allowlist: ['919866174441'] }] };
await t('Final test guard: runs only in TEST_API, LIVE off, allow-listed recipient', async () => {
  const [r] = await run('finalGuard', { result: snapOk });
  ok(r.json.recipient === '919866174441' && r.json.clinic_id === 1 && /^final_/.test(r.json.run_id), 'ok', r.json);
  const refuse = async (snap) => { try { await run('finalGuard', { result: snap }); return false; } catch { return true; } };
  ok(await refuse({ ...snapOk, environment: 'LIVE' }), 'LIVE accepted');
  ok(await refuse({ ...snapOk, environment: 'DRY_RUN' }), 'DRY_RUN accepted');
  ok(await refuse({ ...snapOk, live_messaging_enabled: true }), 'live switch on accepted');
  ok(await refuse({ ...snapOk, clinics: [{ ...snapOk.clinics[0], environment: 'DRY_RUN' }] }), 'pilot DRY_RUN accepted');
  ok(await refuse({ ...snapOk, clinics: [{ ...snapOk.clinics[0], test_recipient_allowlist: [] }] }), 'empty allow-list accepted');
});
await t('Final test data books for the allow-listed number; assert needs exactly 3 accepted messages', async () => {
  const [g] = await run('finalGuard', { result: snapOk });
  const [d] = await run('finalData', {}, { 'Final Guard': g.json });
  ok(d.json.base.attendee_phone === '+919866174441' && d.json.base.is_test && d.json.base.whatsapp_consent === true
     && d.json.cancel.booking_status === 'cancelled', 'data', d.json);
  const msgs = [{ type: 'appointment_confirmation', status: 'accepted', env: 'TEST_API' }, { type: 'appointment_reminder_24h', status: 'sent', env: 'TEST_API' },
                { type: 'appointment_cancelled', status: 'accepted', env: 'TEST_API' }];
  const jobs = [{ type: 'reminder_24h', status: 'sent' }, { type: 'reminder_2h', status: 'cancelled' }];
  const good = await run('assertFinal', { result: { messages: msgs, jobs } }, { 'Final Data': d.json });
  ok(good.every((o) => o.json.result === 'PASS') && good.length === 5, 'good', good.map((o) => o.json.result));
  const bad = await run('assertFinal', { result: { messages: [...msgs, msgs[0]], jobs } }, { 'Final Data': d.json });
  ok(bad.filter((o) => o.json.result === 'FAIL').length >= 2, 'duplicate not caught', bad.map((o) => o.json.result));
});

const pass = results.filter((r) => r[0]).length;
for (const r of results) console.log(`${r[0] ? 'PASS' : 'FAIL'}  ${r[1]}${r[0] ? '' : '\n      -> ' + r[2]}`);
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
