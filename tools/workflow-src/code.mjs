// JavaScript for every n8n Code node, kept here so it can be unit-tested
// (tools/test-code-nodes.mjs) before it is embedded into workflow JSON.
// Each entry: { mode: 'runOnceForEachItem' | 'runOnceForAllItems', js }.

export const CODE = {

// ───────────────────────────── WA-02 Shared WhatsApp Message Engine ─────────────────────────────
engineNormalize: { mode: 'runOnceForAllItems', js: String.raw`
// Normalise caller input. Business rules are enforced in wa.fn_prepare_send.
// WA-02 handles exactly ONE message per call (callers use Execute Workflow mode "each").
const items = $input.all();
if (items.length !== 1) throw new Error('WA-02 expects exactly 1 item per call, got ' + items.length + '. Use mode "Run once for each item".');
const i = items[0].json;
const clean = (v) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
return [{ json: {
  ...i,
  message_kind: i.message_kind || 'template',
  environment: String(i.environment || 'DRY_RUN').toUpperCase(),
  template_language: i.template_language || 'en',
  template_variables: Array.isArray(i.template_variables) ? i.template_variables.map(clean) : i.template_variables,
  text_body: i.text_body ? String(i.text_body).slice(0, 4096) : undefined,
} }];
` },

engineBuildRequest: { mode: 'runOnceForEachItem', js: String.raw`
// Build the official Cloud API request: POST /{version}/{phone-number-id}/messages
const r = $json.result;
let url = null, body = null;
if (r.decision === 'SEND') {
  url = 'https://graph.facebook.com/' + r.graph_api_version + '/' + r.phone_number_id + '/messages';
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: r.to,
                 biz_opaque_callback_data: r.biz_opaque_callback_data };
  if (r.message_kind === 'text') {
    body = { ...base, type: 'text', text: { preview_url: false, body: r.text_body } };
  } else {
    const template = { name: r.template_name, language: { code: r.template_language } };
    if (Array.isArray(r.template_variables) && r.template_variables.length) {
      template.components = [{ type: 'body', parameters: r.template_variables.map((t) => ({ type: 'text', text: String(t) })) }];
    }
    // Quick-reply buttons: one payload per button, in template order (ACTION:<appointment_id>).
    if (Array.isArray(r.button_payloads) && r.button_payloads.length) {
      template.components = template.components || [];
      r.button_payloads.forEach((p, i) => template.components.push(
        { type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: String(p) }] }));
    }
    body = { ...base, type: 'template', template };
  }
}
return { json: { prep: r, request: { url, body } } };
` },

engineClassify: { mode: 'runOnceForEachItem', js: String.raw`
// Turn the Meta HTTP result into accepted / failed / uncertain.
// Rule: a timeout or dropped connection is UNCERTAIN (Meta may have accepted it) - never auto-resent.
const prep = $('Build Meta Request').first().json.prep;
const res = $json;
const out = { log_id: prep.log_id, outcome: 'failed', whatsapp_message_id: null, http_status: null,
              error_code: null, error_class: 'unknown', is_retryable: false, failure_reason: null };

const PERM = {
  authentication: [0, 190],
  authorization:  [3, 10, 131005],
  validation:     [100, 131008, 131009, 131021, 131030, 131051],
  template:       [132000, 132001, 132005, 132007, 132012, 132015, 132016, 132068, 132069, 135000],
  policy:         [368, 131031, 131047, 131050],
  configuration:  [131037, 131042, 131045, 133010],
  delivery_failed:[131026],
};
const RETRY = { rate_limit: [4, 80007, 130429, 131048, 131056], network: [1, 2, 131000, 131016, 131057], policy: [131049] };
const classOf = (code) => {
  for (const [k, v] of Object.entries(RETRY)) if (v.includes(code)) return [k, true];
  for (const [k, v] of Object.entries(PERM)) if (v.includes(code)) return [k, false];
  if (code >= 200 && code <= 299) return ['authorization', false];
  return null;
};

if (res.statusCode === undefined && res.error !== undefined) {
  // n8n-level error: no HTTP response at all
  const e = res.error || {};
  const msg = String(e.message || e.description || e || '');
  const code = String(e.code || e.cause?.code || '');
  const text = msg + ' ' + code;
  out.failure_reason = msg.slice(0, 300);
  if (/credential/i.test(text)) {
    out.error_class = 'configuration'; out.is_retryable = false;              // definitely not sent
  } else if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|CERT_|certificate/i.test(text)) {
    out.error_class = 'network'; out.is_retryable = true;                     // never reached Meta
  } else if (/timeout|timed out|ETIMEDOUT|ECONNABORTED|ECONNRESET|socket hang up|EPIPE|aborted/i.test(text)) {
    out.outcome = 'uncertain'; out.error_class = 'uncertain_delivery';        // may have reached Meta
  } else {
    out.outcome = 'uncertain'; out.error_class = 'uncertain_delivery';
  }
  out.error_code = code || null;
  return { json: out };
}

out.http_status = Number(res.statusCode);
const b = (typeof res.body === 'string') ? (() => { try { return JSON.parse(res.body); } catch { return {}; } })() : (res.body || {});
if (out.http_status >= 200 && out.http_status < 300) {
  const id = b?.messages?.[0]?.id;
  if (id) { out.outcome = 'accepted'; out.whatsapp_message_id = id; out.error_class = null; }
  else { out.outcome = 'uncertain'; out.error_class = 'uncertain_delivery'; out.failure_reason = '2xx without message id'; }
  return { json: out };
}

const err = b?.error || {};
const code = Number(err.code);
out.error_code = Number.isFinite(code) ? String(code) : String(out.http_status);
out.failure_reason = String((err.type ? err.type + ': ' : '') + (err.message || err.error_user_msg || 'HTTP ' + out.http_status)).slice(0, 300);
const c = Number.isFinite(code) ? classOf(code) : null;
if (c) { [out.error_class, out.is_retryable] = c; }
else if (out.http_status === 429) { out.error_class = 'rate_limit'; out.is_retryable = true; }
else if (out.http_status >= 500) { out.error_class = 'network'; out.is_retryable = true; }
else if (out.http_status === 401) { out.error_class = 'authentication'; out.is_retryable = false; }
else if (out.http_status === 403) { out.error_class = 'authorization'; out.is_retryable = false; }
else { out.error_class = 'validation'; out.is_retryable = false; }
return { json: out };
` },

engineResultSent: { mode: 'runOnceForEachItem', js: String.raw`
const prep = $('Build Meta Request').first().json.prep;
const cls  = $('Classify Meta Response').first().json;
const input = $('Normalize Input').first().json;
const r = $json.result || {};
return { json: {
  status: cls.outcome,                                   // accepted | failed | uncertain
  reason: cls.outcome === 'accepted' ? null : (cls.error_class + (cls.error_code ? ':' + cls.error_code : '')),
  retryable: cls.is_retryable === true,
  error_code: cls.error_code, error_class: cls.error_class,
  log_id: prep.log_id, whatsapp_message_id: r.whatsapp_message_id || cls.whatsapp_message_id || null,
  environment: prep.environment, warnings: prep.warnings || [],
  idempotency_key: prep.idempotency_key, message_type: input.message_type || null,
  appointment_id: input.appointment_id || null, reminder_job_id: input.reminder_job_id || null,
} };
` },

engineResultNoSend: { mode: 'runOnceForEachItem', js: String.raw`
const prep = $json.prep;
const input = $('Normalize Input').first().json;
const status = String(prep.decision || 'BLOCKED').toLowerCase();   // dry_run | blocked | duplicate | uncertain | in_progress
return { json: {
  status, reason: prep.reason || null, retryable: status === 'in_progress',
  error_code: prep.error_code || null, error_class: status === 'blocked' ? 'validation' : null,
  log_id: prep.log_id || null, whatsapp_message_id: prep.whatsapp_message_id || null,
  environment: prep.environment || null, warnings: prep.warnings || [],
  idempotency_key: prep.idempotency_key || input.idempotency_key || null, message_type: input.message_type || null,
  appointment_id: input.appointment_id || null, reminder_job_id: input.reminder_job_id || null,
  dry_run_request: status === 'dry_run' ? $json.request : undefined,
} };
` },

// ───────────────────────────── WA-01 Event Router (Cal.com) ─────────────────────────────
calcomExtract: { mode: 'runOnceForAllItems', js: String.raw`
const hook = $('Cal.com Webhook').first().json;
const raw = $input.first().json.raw_body_b64 || '';
const h = hook.headers || {};
return [{ json: { source: 'calcom', raw_body_b64: raw, signature: h['x-cal-signature-256'] || '',
                  webhook_version: h['x-cal-webhook-version'] || null } }];
` },

calcomNormalizeEvent: { mode: 'runOnceForAllItems', js: String.raw`
// Cal.com wraps most events in { triggerEvent, createdAt, payload }, but MEETING_STARTED/ENDED are flat.
const body = $('Cal.com Webhook').first().json.body || {};
const trigger = String(body.triggerEvent || 'UNKNOWN').toUpperCase();
const p = (body.payload && typeof body.payload === 'object') ? body.payload : body;
const uid = p.uid || p.bookingUid || null;
const eventTypeId = p.eventTypeId ?? p.eventType?.id ?? null;
const BOOKING_EVENTS = ['BOOKING_CREATED', 'BOOKING_REQUESTED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED', 'BOOKING_REJECTED', 'BOOKING_PAID'];
// Stored summary contains NO attendee data.
const summary = { triggerEvent: trigger, uid, eventTypeId, startTime: p.startTime || null, endTime: p.endTime || null,
                  status: p.status || null, rescheduleUid: p.rescheduleUid || p.fromReschedule || null, createdAt: body.createdAt || null };
// Phone / consent from the webhook form responses, used only if the API response lacks them.
const resp = p.responses || {};
const val = (x) => (x && typeof x === 'object' && 'value' in x) ? x.value : x;
const hint = {
  attendee_phone: val(resp.attendeePhoneNumber) || val(resp.phone) || p.attendees?.[0]?.phoneNumber || null,
  whatsapp_consent: val(resp.whatsapp_consent) ?? val(resp.whatsappConsent) ?? null,
  feedback_consent: val(resp.feedback_consent) ?? val(resp.feedbackConsent) ?? null,
};
return [{ json: {
  trigger_event: trigger, booking_uid: uid, event_type_id: eventTypeId,
  is_booking_event: BOOKING_EVENTS.includes(trigger) && !!uid,
  is_ping: trigger === 'PING',
  dedupe_key: trigger + ':' + (uid || 'none') + ':' + (body.createdAt || ''),
  summary, hint,
} }];
` },

calcomCanonical: { mode: 'runOnceForEachItem', js: String.raw`
// Build the canonical booking from the AUTHORITATIVE Cal.com GET /v2/bookings/{uid} response.
const ev = $('Merge Event Context').first().json;
const res = $json;
if (!(res && res.status === 'success' && res.data && !Array.isArray(res.data))) {
  // Classify by what Cal.com answered: a bad key or a missing booking will never succeed on retry.
  const msg = String(res?.error?.message || res?.message || 'Unexpected Cal.com response');
  const code = Number(res?.error?.httpCode ?? res?.error?.status ?? (msg.match(/status code (\d{3})|^(\d{3})\b/) || []).filter(Boolean)[1]);
  let error_class = 'network', is_retryable = true;                       // timeouts, 5xx, 429, no answer
  if (code === 401 || code === 403) { error_class = 'authentication'; is_retryable = false; }   // clinic's Cal.com key wrong/revoked
  else if (code === 404) { error_class = 'validation'; is_retryable = false; }                   // booking not visible with this key
  else if (code >= 400 && code < 500 && code !== 408 && code !== 429) { error_class = 'validation'; is_retryable = false; }
  return { json: { fetch_ok: false, event_id: ev.event_id, error: 'CALCOM_FETCH_FAILED', http_status: Number.isFinite(code) ? code : null,
                   error_class, is_retryable, detail: msg.slice(0, 200) } };
}
const d = res.data;
const a = Array.isArray(d.attendees) ? d.attendees[0] || {} : {};
const bf = d.bookingFieldsResponses || {};
const pick = (...xs) => xs.find((x) => x !== undefined && x !== null && String(x).trim() !== '');
const consentRaw = pick(bf.whatsapp_consent, bf.whatsappConsent, ev.hint?.whatsapp_consent);
const fbRaw = pick(bf.feedback_consent, bf.feedbackConsent, ev.hint?.feedback_consent);
const asBool = (x) => x === undefined ? null : (Array.isArray(x) ? x.length > 0 : x);
return { json: {
  fetch_ok: true, event_id: ev.event_id, trigger_event: ev.trigger_event,
  booking_uid: d.uid, calcom_numeric_id: d.id ?? null,
  event_type_id: d.eventType?.id ?? d.eventTypeId ?? ev.event_type_id,
  start: d.start, end: d.end, timezone: a.timeZone || 'Asia/Kolkata',
  booking_status: d.status,
  attendee_name: a.name || null, attendee_email: a.email || null,
  attendee_phone: pick(a.phoneNumber, bf.attendeePhoneNumber, bf.phone, ev.hint?.attendee_phone) || null,
  whatsapp_consent: asBool(consentRaw),
  feedback_consent: asBool(fbRaw),
  rescheduled_from_uid: d.rescheduledFromUid || (ev.trigger_event === 'BOOKING_RESCHEDULED' ? ev.summary?.rescheduleUid : null) || null,
  rescheduled_to_uid: d.rescheduledToUid || null,
  source_updated_at: d.updatedAt || d.createdAt || ev.summary?.createdAt || null,
  is_test: false,
} };
` },

webhookEvent: { mode: 'runOnceForAllItems', js: String.raw`
// Webhook path: normalised event + its webhook_events id.
return [{ json: { ...$('Normalize Event').first().json, event_id: $input.first().json.result.event_id } }];
` },

routerMergeContext: { mode: 'runOnceForAllItems', js: String.raw`
// Event (from webhook OR manual replay) + the clinic that owns the doctor.
// The clinic's Cal.com API key is deliberately NOT copied here: only the
// "Get Booking" node reads it, straight from the Lookup Doctor result.
const ev = $('Event Context').first().json;
const doc = $input.first().json.result || {};
return [{ json: { ...ev, clinic_id: doc.clinic_id ?? null, doctor_key: doc.doctor_key ?? null,
                  doctor_ok: doc.ok === true, lookup_error: doc.ok === true ? null : (doc.error || 'UNKNOWN') } }];
` },

subflowInput: { mode: 'runOnceForAllItems', js: String.raw`
const b = $('Canonical Booking').first().json;
return [{ json: { state: $input.first().json.result, event_id: b.event_id, booking_uid: b.booking_uid } }];
` },

// ───────────────────────────── WA-10/11/12 patient workflows ─────────────────────────────
schedulerInput: { mode: 'runOnceForAllItems', js: String.raw`
return [{ json: { appointment_id: $('Start').first().json.state.appointment_id } }];
` },

patientResult: { mode: 'runOnceForAllItems', js: String.raw`
const start = $('Start').first().json;
let send = null, reminders = null;
try { send = $('Send via Message Engine').first().json; } catch (e) { /* not executed */ }
try { reminders = $('Create Reminder Jobs').first().json; } catch (e) { /* not executed */ }
return [{ json: { event_id: start.event_id ?? null, appointment_id: start.state?.appointment_id ?? null,
                  action: start.state?.action ?? null, send, reminders } }];
` },

patientResultNoSchedule: { mode: 'runOnceForAllItems', js: String.raw`
const start = $('Start').first().json;
let send = null;
try { send = $('Send via Message Engine').first().json; } catch (e) { /* not executed */ }
return [{ json: { event_id: start.event_id ?? null, appointment_id: start.state?.appointment_id ?? null,
                  action: start.state?.action ?? null, send } }];
` },

// ───────────────────────────── WA-21 dispatcher ─────────────────────────────
workerIdentity: { mode: 'runOnceForAllItems', js: String.raw`
// One identity per execution; the DB lease is bound to it.
return [{ json: { worker_id: 'n8n-exec-' + $execution.id } }];
` },

splitJobs: { mode: 'runOnceForAllItems', js: String.raw`
const r = $input.first().json.result || {};
return (r.jobs || []).map((j) => ({ json: { ...j, worker_id: r.worker_id } }));
` },

jobEngineInput: { mode: 'runOnceForEachItem', js: String.raw`
return { json: $json.result.engine_input };
` },

// WA-22: one WA-02 call per reception number (the DB already built each message).
callListSplit: { mode: 'runOnceForAllItems', js: String.raw`
const r = $input.first().json.result || {};
return (r.sends || []).map((s) => ({ json: s }));
` },

// ───────────────────────────── WA-00 health ─────────────────────────────
metaCheckTarget: { mode: 'runOnceForAllItems', js: String.raw`
const s = $input.first().json.result || {};
const env = s.environment === 'LIVE' ? 'LIVE' : 'TEST_API';
const acc = (s.accounts || []).find((a) => a.environment === env) || {};
return [{ json: { env, url: acc.phone_number_id ? 'https://graph.facebook.com/' + acc.graph_api_version + '/' + acc.phone_number_id + '?fields=id,quality_rating' : 'https://graph.facebook.com/v27.0/me' } }];
` },

// ───────────────────────────── WA-30 ─────────────────────────────
completionResult: { mode: 'runOnceForAllItems', js: String.raw`
const r = $('Record Completion').first().json.result || {};
let followup = null, feedback = null;
try { followup = $('Schedule Follow-up').first().json; } catch (e) { /* not executed */ }
try { feedback = $('Schedule Feedback').first().json; } catch (e) { /* not executed */ }
return [{ json: { ...r, followup, feedback } }];
` },

followupInput: { mode: 'runOnceForAllItems', js: String.raw`
return [{ json: { appointment_id: $('Record Completion').first().json.result.appointment_id } }];
` },

replayInput: { mode: 'runOnceForEachItem', js: String.raw`
// Manual replay entry: { event_id } of a FAILED webhook event.
const r = $json.result || {};
if (!r.ok) throw new Error('Replay refused: ' + (r.error || 'unknown') + (r.status ? ' (status ' + r.status + ')' : ''));
return { json: { trigger_event: r.trigger_event, booking_uid: r.booking_uid, event_type_id: r.event_type_id,
                 event_id: r.event_id, summary: r.summary, hint: {}, is_booking_event: true } };
` },

// ───────────────────────────── WA-03 / WA-05 Meta webhooks ─────────────────────────────
metaExtract: { mode: 'runOnceForAllItems', js: String.raw`
const hook = $('Meta Events (POST)').first().json;
const h = hook.headers || {};
return [{ json: { source: 'meta', raw_body_b64: $input.first().json.raw_body_b64 || '', signature: h['x-hub-signature-256'] || '' } }];
` },

metaSplit: { mode: 'runOnceForAllItems', js: String.raw`
// Flatten entry[].changes[] (field "messages") into statuses + inbound messages.
// One Meta app serves every clinic: metadata.phone_number_id tells which clinic's
// number received each message (resolved to a clinic in wa.fn_record_inbound).
const body = $('Meta Events (POST)').first().json.body || {};
const statuses = [], messages = [], ids = [];
for (const entry of (body.entry || [])) {
  for (const ch of (entry.changes || [])) {
    if (ch.field !== 'messages' || !ch.value) continue;
    const v = ch.value;
    const pnid = v.metadata?.phone_number_id ? String(v.metadata.phone_number_id) : null;
    for (const s of (v.statuses || [])) {
      statuses.push({ id: s.id, status: s.status, timestamp: s.timestamp, biz_opaque_callback_data: s.biz_opaque_callback_data,
                      errors: (s.errors || []).map((e) => ({ code: e.code, title: e.title, message: e.message })),
                      pricing: s.pricing ? { category: s.pricing.category } : undefined });
      ids.push(s.id + '|' + s.status);
    }
    for (const m of (v.messages || [])) { messages.push({ ...m, phone_number_id: pnid }); ids.push(m.id); }
  }
}
return [{ json: { object: body.object || null, statuses, messages, dedupe_material: ids.join(','), has_messages: messages.length > 0,
                  counts: { statuses: statuses.length, messages: messages.length } } }];
` },

inboundClassify: { mode: 'runOnceForAllItems', js: String.raw`
// Deterministic keyword rules. No AI, no free-form replies.
// \p{M} keeps Devanagari vowel signs (e.g. the anusvara in "बंद").
const norm = (s) => String(s || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
// EMERGENCY (2026-11-24): words that may mean a medical emergency (English, Telugu, Hindi; English letters or script).
// Checked before everything else: the patient is told at once to call 108 and staff are alerted immediately.
const EMERGENCY = /\b(chest pain|heart attack|cardiac arrest|can ?not breathe|can'?t breathe|not breathing|breathing (problem|difficulty|trouble)|difficulty (in )?breathing|unconscious|fainted|fainting|collapsed|heavy bleeding|bleeding (a lot|heavily|badly|too much)|lot of blood|severe bleeding|stroke|paralysis|paralysed|seizure|fits|convulsion|overdose|poisoning|consumed poison|drank poison|suicide|kill myself|want to die|end my life|ambulance|gunde noppi|chest noppi|chathi noppi|upiri adatledu|upiri aadatledu|swasa ledu|spruha ledu|sprha ledu|spruha poyindi|chanipovali|chachipovali|seene me(in)? dard|saans nahi|saans nahin|saans lene me|behosh|khoon (bahut|ruk nahi)|marna chahta|marna chahti|aatmahatya|atmahatya|accident|road accident|head injury|hit (his|her|my) head|blood (is )?(coming|flowing|not stopping)|bleeding|not waking up|won'?t wake up|not responding|unresponsive|burns?|burnt|snake ?bite|pamu kaatu|paamu kaatu|kukka kaatu|dog bite|debba tagil\w*|raktham (vastundi|vastondi|aagatledu|aagadam ledu)|blood vastundi|blood vastondi|lechatledu|lechadam ledu|palakatledu|spruhalo ledu|kaalipoyindi|kaalindi|durghatana|chot lagi|khoon (aa raha|nikal)|hosh nahi|uth nahi raha|uth nahi rahi|jal gaya|jal gayi|saanp ne kaata)\b|ప్రమాదం|యాక్సిడెంట్|రక్తం వస్తోంది|రక్తం వస్తుంది|లేవట్లేదు|లేవడం లేదు|పలకట్లేదు|కాలిపోయింది|పాము కాటు|దుర్ఘటన|खून|होश नहीं|उठ नहीं|जल गया|जल गई|सांप ने काटा|एक्सीडेंट|గుండె నొప్పి|ఛాతీ నొప్పి|ఊపిరి ఆడటం లేదు|ఊపిరి ఆడట్లేదు|స్పృహ లేదు|స్పృహ కోల్పో|చనిపోవాలి|ఆత్మహత్య|सीने में दर्द|सांस नहीं|साँस नहीं|बेहोश|आत्महत्या|मरना चाहत/u;
const THUMBS = /^\s*(👍|👍🏻|👍🏼|👍🏽|👍🏾|👍🏿|✅)\s*$/u;
const OPT_OUT = ['stop', 'stop all', 'unsubscribe', 'opt out', 'optout', 'stop messages', 'stop whatsapp', 'no more messages',
                 'band karo', 'band', 'रोकें', 'बंद', 'बंद करो'];
const OPT_IN  = ['start', 'subscribe', 'unstop', 'resume', 'opt in', 'optin'];
const CONFIRM = ['yes', 'y', 'confirm', 'confirmed', 'ok', 'okay', 'yes i will come', 'i will come', 'will come', 'coming',
                 'haan', 'ha', 'haa', 'हाँ', 'हां'];
// Reminder buttons send "ACTION:<appointment_id>" (e.g. CANCEL:123); older/plain payloads are just "ACTION".
const btn = (m) => {
  const raw = String(m.button?.payload || m.interactive?.button_reply?.id || '').trim().toUpperCase();
  const mm = raw.match(/^([A-Z_]+):(\d{1,18})$/);
  return mm ? { action: mm[1], appointment_id: mm[2] } : { action: raw, appointment_id: null };
};
const classify = (m) => {
  const payload = btn(m).action;
  if (payload === 'CONFIRM') return 'confirm';
  if (payload === 'CANCEL' || payload === 'CANCEL_REQUEST') return 'cancel_request';
  if (payload === 'RESCHEDULE') return 'reschedule_request';
  if (payload === 'STOP' || payload === 'OPT_OUT') return 'opt_out';
  // Follow-up buttons: when the doctor wants the patient back (FU_WEEK, FU_MONTH, ..., FU_NONE).
  if (/^FU_[A-Z_]+$/.test(payload)) return 'followup_choice';
  // An emoji reaction to one of our messages, or a WhatsApp system notice, is not a question for staff.
  if (['reaction', 'system', 'unsupported', 'ephemeral'].includes(m.type)) return 'ignored';
  if (!['text', 'button', 'interactive'].includes(m.type)) return 'media';
  const rawText = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
  if (THUMBS.test(rawText)) return 'confirm';
  const t = norm(rawText);
  if (!t) return 'unknown';
  if (EMERGENCY.test(t) || EMERGENCY.test(rawText.toLowerCase())) return 'emergency';
  // DPDP data requests (2026-11-24)
  if (/^(please )?(delete|erase|remove) (all )?(my )?(data|details|information|info)( please)?$|^(naa|na|mera|meri) (data|details) (delete|teesey|hatao|hata do)/.test(t)) return 'data_erasure';
  if (/^(my data|show my data|send my data|what data do you have( about me)?|(naa|na|mera) data)( please)?$/.test(t)) return 'data_access';
  if (OPT_OUT.includes(t)) return 'opt_out';
  if (OPT_IN.includes(t)) return 'opt_in';
  if (CONFIRM.includes(t)) return 'confirm';
  if (/\bresched|change (the )?(time|date|slot)|another (time|day|slot)|postpone|prepone|move my appointment/.test(t)) return 'reschedule_request';
  if (/\bcancel|can ?not come|can't come|cannot attend|won't come|not coming/.test(t)) return 'cancel_request';
  if (/\b(human|agent|person|receptionist|staff|call me|talk to|speak to|help)\b/.test(t)) return 'human';
  return 'unknown';
};
const input = $input.first().json;
const msgs = (input.messages || []).map((m) => ({
  id: m.id, from: m.from, timestamp: m.timestamp, type: m.type, phone_number_id: m.phone_number_id || null,
  text: (m.text?.body || m.button?.text || m.interactive?.button_reply?.title || '').slice(0, 2000) || null,
  button_payload: m.button?.payload || m.interactive?.button_reply?.id || null,
  button_appointment_id: btn(m).appointment_id,
  classification: classify(m),
}));
return [{ json: { messages: msgs } }];
` },

inboundReplies: { mode: 'runOnceForAllItems', js: String.raw`
// One engine call per fixed acknowledgement. Free text only inside the 24h service window (checked in DB).
// Each reply goes out from the SAME clinic's number the patient wrote to, in that clinic's environment.
const r = $('Record Inbound & Apply').first().json.result || {};
const out = [];
for (const x of (r.results || [])) {
  if (x.duplicate || x.ignored || !x.reply_key || !x.reply_text || !x.clinic_id) continue;
  out.push({ json: { clinic_id: x.clinic_id, patient_phone: x.from, message_kind: 'text', reply_key: x.reply_key, text_body: x.reply_text,
                     message_type: 'service_reply', idempotency_key: 'reply:' + x.id, environment: x.environment || 'DRY_RUN',
                     consent_status: true } });
}
return out;
` },

setupExtract: { mode: 'runOnceForAllItems', js: String.raw`
// WA-09: the admin token arrives in the Authorization header; the body names the clinic and the action.
const hook = $('Platform: WhatsApp Setup').first().json;
const b = (hook.body && typeof hook.body === 'object' && !Array.isArray(hook.body)) ? hook.body : {};
return [{ json: { source: 'platform', signature: (hook.headers || {})['authorization'] || '',
                  request: { clinic_slug: b.clinic_slug ?? null, clinic_id: b.clinic_id ?? null, action: b.action ?? null,
                             environment: b.environment ?? 'TEST_API', only: Array.isArray(b.only) ? b.only : undefined } } }];
` },

setupSplit: { mode: 'runOnceForAllItems', js: String.raw`
// One item per Meta call. Nothing to do → a single "empty" item, so the answer still reaches the caller.
const plan = $input.first().json.result;
const reqs = plan.requests || [];
if (!reqs.length) return [{ json: { kind: 'none', environment: plan.environment, method: 'GET', url: '', skip: true } }];
return reqs.map((r) => ({ json: { ...r, environment: plan.environment } }));
` },

setupCollect: { mode: 'runOnceForAllItems', js: String.raw`
// Pair every Meta answer with the call that produced it (same order), for wa.fn_whatsapp_setup_result.
const plan = $('Plan Meta Calls').first().json.result;
const calls = $('One Item Per Call').all().map((i) => i.json);
const answers = $input.all().map((i) => i.json || {});
const results = calls.filter((c) => !c.skip).map((c, i) => {
  const a = answers[i] || {};
  const body = (typeof a.body === 'string') ? (() => { try { return JSON.parse(a.body); } catch { return {}; } })() : (a.body || {});
  // a disabled LIVE node passes the call through unchanged: no statusCode → "no answer"
  return { kind: c.kind, name: c.name || null, template_id: c.template_id || null, status: Number(a.statusCode) || 0, body };
});
return [{ json: { clinic_id: plan.clinic_id, environment: plan.environment, action: plan.action, results } }];
` },

templateSyncSplit: { mode: 'runOnceForAllItems', js: String.raw`
// One item per WhatsApp account that still has templates waiting at Meta (none → nothing runs).
const r = $input.first().json.result || {};
return (r.targets || []).map((t) => ({ json: t }));
` },

templateSyncPayload: { mode: 'runOnceForEachItem', js: String.raw`
// Meta's template list for this account → wa.fn_sync_templates input. A failed call stores nothing.
const acc = $('One Item Per Account').item.json;
const r = $json || {};
const body = (typeof r.body === 'string') ? (() => { try { return JSON.parse(r.body); } catch { return {}; } })() : (r.body || {});
const ok = Number(r.statusCode) >= 200 && Number(r.statusCode) < 300 && Array.isArray(body.data);
return { json: { clinic_id: acc.clinic_id, environment: acc.environment, templates: ok ? body.data : [] } };
` },

inboundEmergency: { mode: 'runOnceForAllItems', js: String.raw`
// EMERGENCY words: start the staff alert (WA-23) right now, also at night (force), instead of waiting up to 10 minutes.
const r = $('Record Inbound & Apply').first().json.result || {};
return (r.results || []).some((x) => !x.duplicate && x.action === 'emergency') ? [{ json: { force: true } }] : [];
` },
inboundAiTurns: { mode: 'runOnceForAllItems', js: String.raw`
// Typed messages the AI receptionist answers (clinic has ai_receptionist.enabled): one WA-40 run per message.
const r = $('Record Inbound & Apply').first().json.result || {};
return (r.results || []).filter((x) => !x.duplicate && x.action === 'ai_turn' && x.inbound_id)
  .map((x) => ({ json: { inbound_id: x.inbound_id } }));
` },

// ───────────────────────────── WA-40 WhatsApp AI Receptionist ─────────────────────────────
// The database (wa.fn_ai_step) decides every step; these nodes only carry answers back to it.
aiStart: { mode: 'runOnceForAllItems', js: String.raw`
const i = $input.first().json || {};
return [{ json: { kind: 'start', inbound_id: i.inbound_id, execution_id: String($execution.id) } }];
` },

aiModelResult: { mode: 'runOnceForEachItem', js: String.raw`
// Claude's answer (or the HTTP error) goes back to the database unchanged.
const r = $json || {};
const body = (typeof r.body === 'string') ? (() => { try { return JSON.parse(r.body); } catch { return {}; } })() : (r.body || {});
return { json: { kind: 'model', execution_id: String($execution.id), status: Number(r.statusCode) || 0, body } };
` },

aiToolResult: { mode: 'runOnceForEachItem', js: String.raw`
// Cal.com's answer to a tool call (availability / book / cancel / reschedule).
const r = $json || {};
const body = (typeof r.body === 'string') ? (() => { try { return JSON.parse(r.body); } catch { return {}; } })() : (r.body || {});
return { json: { kind: 'http', execution_id: String($execution.id), status: Number(r.statusCode) || 0, body } };
` },

aiReplyInput: { mode: 'runOnceForEachItem', js: String.raw`
return { json: $json.result.reply };
` },

aiReplySent: { mode: 'runOnceForEachItem', js: String.raw`
return { json: { kind: 'sent', execution_id: String($execution.id), send_status: $json.status || null } };
` },

inboundCancelActions: { mode: 'runOnceForAllItems', js: String.raw`
// Patients who tapped "Cancel" on a reminder (clinic setting cancel_mode = auto): one item per booking to cancel.
const r = $('Record Inbound & Apply').first().json.result || {};
return (r.results || []).filter((x) => !x.duplicate && x.action === 'calcom_cancel' && x.appointment_id && x.clinic_id && x.inbound_id)
  .map((x) => ({ json: { clinic_id: x.clinic_id, appointment_id: x.appointment_id, inbound_id: x.inbound_id } }));
` },

inboundCancelOutcome: { mode: 'runOnceForEachItem', js: String.raw`
// Did Cal.com cancel the booking? (Its BOOKING_CANCELLED webhook then sends the cancellation message via WA-01.)
const t = $('Cancel Target').item.json.result || {};
const res = $json || {};
let ok = false, error = null;
if (!t.ok) { error = t.error || 'TARGET_NOT_AVAILABLE'; }
else {
  const sc = Number(res.statusCode);
  const b = (typeof res.body === 'string') ? (() => { try { return JSON.parse(res.body); } catch { return {}; } })() : (res.body || {});
  ok = sc >= 200 && sc < 300 && b.status === 'success';
  if (!ok) error = 'CALCOM_CANCEL_FAILED ' + (Number.isFinite(sc) ? sc : 'no response');
}
return { json: { inbound_id: t.inbound_id, ok, error } };
` },

inboundCancelReply: { mode: 'runOnceForEachItem', js: String.raw`
return { json: $json.result.reply };
` },

// ───────────────────────────── WA-04 Global Error Handler ─────────────────────────────
errorClassify: { mode: 'runOnceForAllItems', js: String.raw`
const e = $input.first().json;
const exec = e.execution || {}; const wf = e.workflow || {};
const err = exec.error || e.trigger?.error || {};
const msg = String(err.message || err.description || 'Unknown error');
const t = msg + ' ' + String(err.stack || '').slice(0, 500);
let cls = 'unknown', retry = false;
if (/ECONNREFUSED.*5432|postgres|database|relation .* does not exist|connection terminated|too many clients|deadlock/i.test(t)) { cls = 'database'; retry = true; }
else if (/\b401\b|unauthori[sz]ed|access token|OAuthException|\b190\b/i.test(t)) cls = 'authentication';
else if (/\b403\b|permission|forbidden/i.test(t)) cls = 'authorization';
else if (/\b429\b|rate limit|too many requests/i.test(t)) { cls = 'rate_limit'; retry = true; }
else if (/template|\b132\d{3}\b/i.test(t)) cls = 'template';
else if (/ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|network/i.test(t)) { cls = 'network'; retry = true; }
else if (/webhook|signature/i.test(t)) cls = 'webhook';
else if (/invalid|required|missing|validation/i.test(t)) cls = 'validation';
return [{ json: {
  workflow_name: wf.name || null, workflow_id: wf.id || null, node_name: exec.lastNodeExecuted || err.node?.name || null,
  execution_id: exec.id ? String(exec.id) : null, error_class: cls, error_code: err.httpCode || err.code || null,
  error_message: msg.slice(0, 1000), is_retryable: retry, context: { mode: exec.mode || null, url: exec.url || null },
} }];
` },

alertEmail: { mode: 'runOnceForAllItems', js: String.raw`
// One email per recipient: clinic staff get their own patient escalations, the platform operator gets the rest.
const r = $input.first().json.result || {};
return (r.batches || []).filter((b) => b.email_to).map((b) => {
  const lines = (b.alerts || []).map((a) => '[' + String(a.severity).toUpperCase() + '] ' + a.alert_type + ': ' + a.message +
    (a.context && Object.keys(a.context).length ? '  ' + JSON.stringify(a.context) : ''));
  const crit = (b.alerts || []).some((a) => a.severity === 'critical');
  const staffOnly = (b.alerts || []).every((a) => a.alert_type === 'patient_needs_staff');
  return { json: { to: b.email_to,
    subject: (crit ? 'CRITICAL - ' : '') + (staffOnly ? 'Patient messages need a reply: ' : 'WhatsApp automation: ') + b.count + ' alert(s)',
    text: lines.join('\n') + '\n\nNo patient data is included in alerts.' } };
});
` },

// ───────────────────────────── WA-00 Health Check ─────────────────────────────
healthEvaluate: { mode: 'runOnceForAllItems', js: String.raw`
const snap = $('Health Snapshot').first().json.result || {};
const meta = $input.first().json;
const issues = [...(snap.issues || [])];
const code = meta?.body?.error?.code ?? meta?.error?.code;
if (meta.statusCode === undefined && meta.error) issues.push('META_API_UNREACHABLE');
else if (meta.statusCode === 401 || code === 190 || code === 0) issues.push('META_TOKEN_INVALID_OR_EXPIRED');
else if (meta.statusCode && meta.statusCode >= 400) issues.push('META_API_ERROR_' + meta.statusCode);
return [{ json: { ok: issues.length === 0, issues, checked_at: snap.checked_at, environment: snap.environment,
                  summary: { pending_jobs: snap.pending_jobs, overdue: snap.pending_overdue, uncertain: snap.uncertain_messages,
                             open_failed_jobs: snap.open_failed_jobs, open_escalations: snap.open_escalations } } }];
` },

// ───────────────────────────── WA-30 Consultation Completion ─────────────────────────────
staffExtract: { mode: 'runOnceForAllItems', js: String.raw`
const hook = $('Staff: Consultation Completed').first().json;
const b = hook.body || {};
return [{ json: { source: 'staff', signature: (hook.headers || {})['authorization'] || '',
                  request: { booking_uid: b.booking_uid || null, appointment_id: b.appointment_id || null,
                             outcome: b.outcome || 'completed', completed_by: String(b.completed_by || 'staff').slice(0, 80) } } }];
` },

// ───────────────────────────── WA-06 Platform Admin API ─────────────────────────────
platformExtract: { mode: 'runOnceForAllItems', js: String.raw`
// The admin token arrives in the Authorization header; the body is the action.
const hook = $('Platform: Clinic Admin').first().json;
const b = (hook.body && typeof hook.body === 'object' && !Array.isArray(hook.body)) ? hook.body : {};
return [{ json: { source: 'platform', signature: (hook.headers || {})['authorization'] || '',
                  request: { ...b, actor: String(b.actor || 'platform_api').slice(0, 80) } } }];
` },

// ───────────────────────────── WA-07 Template Submission ─────────────────────────────
templateTarget: { mode: 'runOnceForAllItems', js: String.raw`
// Manual run = the pilot clinic's TEST number. Called as a sub-workflow, the caller passes
// { clinic_slug | clinic_id, environment, only?: [template names] }.
const i = $input.first().json || {};
const viaManual = !i.clinic_slug && !i.clinic_id;
return [{ json: { clinic_slug: viaManual ? 'pilot-clinic' : (i.clinic_slug || null), clinic_id: i.clinic_id || null,
                  environment: String(i.environment || 'TEST_API').toUpperCase(), only: Array.isArray(i.only) ? i.only : undefined } }];
` },

templateSplit: { mode: 'runOnceForAllItems', js: String.raw`
const r = $input.first().json.result || {};
if (!r.ok) throw new Error('Cannot submit templates: ' + (r.error || 'unknown') + '. Connect the clinic WhatsApp number first (platform action register_whatsapp).');
return (r.templates || []).map((t) => ({ json: { ...t, environment: r.environment } }));
` },

templateResult: { mode: 'runOnceForAllItems', js: String.raw`
// One Meta response per submitted template, in the same order (HTTP node keeps all items on one output).
const src = $('Split Templates').all();
return $input.all().map((it, i) => {
  const res = it.json || {};
  const t = src[i] ? src[i].json : {};
  const body = (typeof res.body === 'string') ? (() => { try { return JSON.parse(res.body); } catch { return {}; } })() : (res.body || {});
  const ok = Number(res.statusCode) >= 200 && Number(res.statusCode) < 300 && body.id;
  const e = body.error || res.error || {};
  return { json: { template_id: t.template_id, template_name: t.body?.name || null,
    meta_template_id: ok ? String(body.id) : null, status: ok ? (body.status || 'PENDING') : null,
    error: ok ? null : String(e.error_user_msg || e.error_user_title || e.message || ('HTTP ' + (res.statusCode ?? 'no response'))).slice(0, 400) } };
});
` },

// ───────────────────────────── shared small helpers ─────────────────────────────
passResult: { mode: 'runOnceForEachItem', js: String.raw`
return { json: $json.result ?? $json };
` },

forceEnv: { mode: 'runOnceForEachItem', js: String.raw`
// Use the DB context as engine input. A caller may only LOWER the environment (tests force DRY_RUN).
const ctx = { ...$json.result };
const req = $('Start').first().json.force_environment;
const rank = { DRY_RUN: 0, TEST_API: 1, LIVE: 2 };
if (req && rank[req] !== undefined && rank[req] < (rank[ctx.environment] ?? 0)) ctx.environment = req;
return { json: ctx };
` },


// ───────────────────────────── WA-24 Doctor Away ─────────────────────────────
doctorAwayExtract: { mode: 'runOnceForAllItems', js: String.raw`
// The desk/staff token arrives in the Authorization header; the body says which doctor and when.
const hook = $('Front Desk: Doctor Away').first().json;
const b = (hook.body && typeof hook.body === 'object' && !Array.isArray(hook.body)) ? hook.body : {};
const s = (v, n) => String(v ?? '').trim().slice(0, n);
return [{ json: { source: 'desk', signature: (hook.headers || {})['authorization'] || '',
  request: { doctor_key: s(b.doctor_key || b.doctor, 40), date: s(b.date, 10), from: s(b.from, 5), to: s(b.to, 5),
             reason: s(b.reason, 200), mode: s(b.mode, 10) || 'preview', actor: s(b.actor, 80) || 'front desk',
             block_calendar: b.block_calendar !== false } } }];
` },
doctorAwayRequest: { mode: 'runOnceForAllItems', js: String.raw`
// clinic_id comes from the verified token, never from the request body
return [{ json: { ...$('Extract Request').first().json.request, clinic_id: $('Verify Desk Token').first().json.result.clinic_id } }];
` },
doctorAwayPublic: { mode: 'runOnceForAllItems', js: String.raw`
// What the front desk may see: never the Cal.com key or the internal item list.
const r = { ...($('Plan').first().json.result || {}) };
delete r.items; delete r.calcom_api_key;
return [{ json: r }];
` },
doctorAwayCalendarPlan: { mode: 'runOnceForAllItems', js: String.raw`
// Turn "doctor away from..to on date" into Cal.com date overrides on the doctor's schedule.
// An override REPLACES that day's working hours, so we keep the hours outside the away window.
const plan = $('Plan').first().json.result;
const res = $input.first().json;
const body = res.body || res;
const list = Array.isArray(body?.data) ? body.data : [];
const sch = list.find((x) => x.isDefault) || list[0];
if (!sch) return [{ json: { patch: false, calendar_ok: false, calendar_message: 'Could not read the working hours in the booking calendar (status ' + (res.statusCode ?? '?') + '). Block the time in the booking calendar by hand.' } }];
const date = plan.date;
const dayName = new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const toMin = (t) => { const [h, m] = String(t).slice(0, 5).split(':').map(Number); return h * 60 + m; };
const fmt = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const existing = (sch.overrides || []).filter((o) => o.date === date);
const base = existing.length ? existing.map((o) => [toMin(o.startTime), toMin(o.endTime)])
  : (sch.availability || []).filter((a) => (a.days || []).includes(dayName)).map((a) => [toMin(a.startTime), toMin(a.endTime)]);
const af = toMin(plan.from), at = toMin(plan.to);
const keep = [];
for (const [s, e] of base) {
  if (e <= af || s >= at) { keep.push([s, e]); continue; }
  if (s < af) keep.push([s, af]);
  if (e > at) keep.push([at, e]);
}
const mine = keep.filter(([s, e]) => e > s).map(([s, e]) => ({ date, startTime: fmt(s), endTime: fmt(e) }));
const dayOff = mine.length === 0;
const overrides = (sch.overrides || []).filter((o) => o.date !== date).map((o) => ({ date: o.date, startTime: o.startTime, endTime: o.endTime }))
  .concat(dayOff ? [{ date, startTime: '00:00', endTime: '00:00' }] : mine);
const wasWorking = base.some(([s, e]) => e > af && s < at);
return [{ json: { patch: wasWorking, schedule_id: sch.id, overrides, calendar_ok: !wasWorking,
  calendar_message: wasWorking ? '' : 'The doctor was not working in that time anyway: calendar unchanged.',
  calendar_summary: dayOff ? 'whole day off' : 'working only ' + mine.map((m) => m.startTime + '-' + m.endTime).join(', ') } }];
` },
doctorAwayCalendarDone: { mode: 'runOnceForAllItems', js: String.raw`
// One summary of the calendar step, whichever way it went.
const req = $('Request Body').first().json;
let out = { calendar_ok: false, calendar_message: 'Calendar not blocked (switched off for this request).' };
if (req.block_calendar !== false && $('Calendar Plan').isExecuted) {
  const p = $('Calendar Plan').first().json;
  out = { calendar_ok: p.calendar_ok, calendar_message: p.calendar_message };
  if (p.patch && $('Block Time in Cal.com').isExecuted) {
    const r = $('Block Time in Cal.com').first().json;
    const ok = r.statusCode >= 200 && r.statusCode < 300 && (r.body?.status ?? 'success') === 'success';
    out = { calendar_ok: ok, calendar_message: ok ? 'Calendar blocked (' + p.calendar_summary + '). Nobody new can book this time.'
      : 'The booking calendar did not accept the block (status ' + r.statusCode + '). Block the time there by hand.' };
  }
}
return [{ json: out }];
` },
doctorAwaySplit: { mode: 'runOnceForAllItems', js: String.raw`
return ($('Plan').first().json.result.items || []).map((i) => ({ json: i }));
` },
doctorAwayCancelOutcome: { mode: 'runOnceForEachItem', js: String.raw`
// Cal.com answered (any status) or the request failed. "Already cancelled" counts as done.
const it = $('Split Appointments').item.json;
const r = $json;
const body = r.body || {};
const text = JSON.stringify(body).toLowerCase();
const ok = (r.statusCode >= 200 && r.statusCode < 300 && (body.status ?? 'success') === 'success') || /already (been )?cancel/.test(text);
return { json: { clinic_id: it.clinic_id, appointment_id: it.appointment_id, calcom_ok: ok,
                 calcom_error: ok ? null : String(r.statusCode ?? r.error?.message ?? 'no answer') + ' ' + text.slice(0, 200) } };
` },
doctorAwaySummary: { mode: 'runOnceForAllItems', js: String.raw`
// The answer for the front desk: what happened to each patient and who must be called.
const plan = { ...($('Plan').first().json.result || {}) };
delete plan.items; delete plan.calcom_api_key;
const cal = $('Calendar Done').first().json;
const byId = Object.fromEntries((plan.appointments || []).map((a) => [String(a.appointment_id), a]));
const results = $('Record Result').isExecuted ? $('Record Result').all().map((x) => x.json.result || {}) : [];
const appointments = results.map((r) => {
  const a = byId[String(r.appointment_id)] || {};
  return { appointment_id: r.appointment_id, time: a.time, patient: a.patient, phone: a.phone, outcome: r.outcome || 'error',
           whatsapp: r.send === true, message: r.message || r.error || '', call_them: r.send !== true };
});
return [{ json: { ok: true, mode: 'apply', label: plan.label, doctor: plan.doctor, date: plan.date, from: plan.from, to: plan.to,
  count: plan.count, ...cal, appointments, to_call: appointments.filter((a) => a.call_them).length,
  message: plan.count ? appointments.filter((a) => a.outcome === 'cancelled').length + ' of ' + plan.count + ' cancelled.' : plan.message } }];
` },
doctorAwayEngineInput: { mode: 'runOnceForEachItem', js: String.raw`
return { json: { ...$json.result.engine } };
` },

// ───────────────────────────── WA-25 Data Requests (DPDP) ─────────────────────────────
dataReqExtract: { mode: 'runOnceForAllItems', js: String.raw`
const hook = $('Front Desk: Data Request').first().json;
const b = (hook.body && typeof hook.body === 'object' && !Array.isArray(hook.body)) ? hook.body : {};
const s = (v, n) => String(v ?? '').trim().slice(0, n);
return [{ json: { source: 'desk', signature: (hook.headers || {})['authorization'] || '',
  request: { action: s(b.action, 20), request_id: s(b.request_id, 20), note: s(b.note, 500), actor: s(b.actor, 80) || 'front desk',
             phone: s(b.phone, 20), kind: s(b.kind, 30), source: s(b.source, 20) } } }];
` },
dataReqRequest: { mode: 'runOnceForAllItems', js: String.raw`
// clinic_id comes from the verified token, never from the request body
return [{ json: { ...$('Extract Request').first().json.request, clinic_id: $('Verify Desk Token').first().json.result.clinic_id } }];
` },

// ───────────────────────────── WA-26 Doctor Running Late ─────────────────────────────
lateExtract: { mode: 'runOnceForAllItems', js: String.raw`
const hook = $('Front Desk: Doctor Late').first().json;
const b = (hook.body && typeof hook.body === 'object' && !Array.isArray(hook.body)) ? hook.body : {};
const s = (v, n) => String(v ?? '').trim().slice(0, n);
return [{ json: { source: 'desk', signature: (hook.headers || {})['authorization'] || '',
  request: { doctor_key: s(b.doctor_key, 40), minutes: s(b.minutes, 3), mode: s(b.mode, 10) || 'preview', actor: s(b.actor, 80) || 'front desk' } } }];
` },
lateRequest: { mode: 'runOnceForAllItems', js: String.raw`
return [{ json: { ...$('Extract Request').first().json.request, clinic_id: $('Verify Desk Token').first().json.result.clinic_id } }];
` },
latePublic: { mode: 'runOnceForAllItems', js: String.raw`
// the front desk sees the list, not the message payloads
const r = { ...($('Plan').first().json.result || {}) };
r.messages = (r.sends || []).length; delete r.sends;
return [{ json: r }];
` },
lateSplit: { mode: 'runOnceForAllItems', js: String.raw`
return ($('Plan').first().json.result.sends || []).map((x) => ({ json: x }));
` },
missedEngineInput: { mode: 'runOnceForAllItems', js: String.raw`
const m = $('Record Completion').first().json.result.missed_message;
return m ? [{ json: m }] : [];
` },

// ───────────────────────────── WA-27 Voice Calls ─────────────────────────────
voiceCallIn: { mode: 'runOnceForAllItems', js: String.raw`
// OmniDimension post-call webhook. Only call_id + bot_id are trusted when an API key exists (the call is re-read from
// OmniDimension's API); without a key the body is stored as "not verified".
const b = $('OmniDimension: Call Ended').first().json.body || {};
return [{ json: { call_id: Number(b.call_id) || null, bot_id: Number(b.bot_id) || null, body: b } }];
` },
voicePickRow: { mode: 'runOnceForAllItems', js: String.raw`
const inp = $('Call Id').first().json;
const r = $input.first().json;
const row = (r.body && Array.isArray(r.body.call_log_data) && r.body.call_log_data[0]) || null;
if (r.statusCode >= 200 && r.statusCode < 300 && row && Number(row.id) === inp.call_id) return [{ json: { ...row, bot_id: inp.bot_id, _verified: true } }];
return [{ json: { ...inp.body, _verified: false } }];
` },
voiceWebhookOnly: { mode: 'runOnceForAllItems', js: String.raw`
return [{ json: { ...$('Call Id').first().json.body, _verified: false } }];
` },
voiceSyncRows: { mode: 'runOnceForAllItems', js: String.raw`
const api = $('Voice API (sync)').first().json.result;
const r = $input.first().json;
const rows = (r.body && Array.isArray(r.body.call_log_data)) ? r.body.call_log_data : [];
return rows.map((x) => ({ json: { ...x, bot_id: Number(api.agents[0]), _verified: true } }));
` },
};
