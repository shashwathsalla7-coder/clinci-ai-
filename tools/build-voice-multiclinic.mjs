// Builds Priya's two calendar workflows FOR ALL CLINICS (2026-12-03) from the live pilot-only ones.
//   node tools/build-voice-multiclinic.mjs <dir with UuPkGejHy0cBkOqs.json + 8SsRnNn2TW7kXhXr.json> <out dir>
// New workflows (the old ones stay as they are until Priya is switched over):
//   WA-41 Voice Calendar (all clinics)        POST /webhook/wa/voice/calendar        (caller_info, availability, booking)
//   WA-42 Voice Booking Changes (all clinics) POST /webhook/wa/voice/booking-change  (find, cancel, reschedule)
// Each Priya sends clinic_slug (fixed tool parameter). "Load Clinic" (wa.fn_voice_clinic, db/012) gives that
// clinic's doctors, Priya's own lines and the calendar key; the Dr Ravi / Dr Ram copies of every calendar step
// become ONE step that works for any doctor of any clinic.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const [, , IN, OUT] = process.argv;
mkdirSync(OUT, { recursive: true });
const load = (id) => JSON.parse(readFileSync(path.join(IN, id + '.json'), 'utf8'));
const must = (cond, msg) => { if (!cond) throw new Error('build stopped: ' + msg); };
const swap = (s, from, to, what) => { must(s.includes(from), what + ' not found'); return s.split(from).join(to); };
const AUTH = "={{ $('Load Clinic').first().json.result.auth || '' }}";

const CLINIC_PREAMBLE = (hookName) => `
// MULTI_CLINIC (2026-12-03): this clinic's doctors, Priya's own lines and the calendar key come from the database
// (Load Clinic -> wa.fn_voice_clinic). Nothing about one clinic is written in this code any more.
let CLINIC = $('Load Clinic').first().json.result;
if (typeof CLINIC === 'string') { try { CLINIC = JSON.parse(CLINIC); } catch (e) { CLINIC = null; } }
if (!CLINIC || CLINIC.ok !== true) {
  return [{ json: { ok: false, error: (CLINIC && CLINIC.error) || 'CLINIC_NOT_FOUND', httpStatus: 400,
    message: (CLINIC && CLINIC.message) || 'This clinic is not set up for calls. Say sorry and that the clinic team will call them back.' } }];
}
const WEBHOOK_ITEM = $('${hookName}').first().json;
`;

function loadClinicNode(hook, template, position) {
  return {
    id: randomUUID(), name: 'Load Clinic', type: 'n8n-nodes-base.postgres', typeVersion: template.typeVersion,
    position, credentials: template.credentials, alwaysOutputData: true,
    parameters: { operation: 'executeQuery', query: 'SELECT wa.fn_voice_clinic($1::jsonb) AS result;',
      options: { queryReplacement: "={{ [ JSON.stringify({ clinic_slug: String((($json.body || {}).clinic_slug ?? ($json.query || {}).clinic_slug) ?? '').trim(), doctor: String((($json.body || {}).doctor_id ?? ($json.body || {}).doctor ?? ($json.query || {}).doctor_id) ?? '') }) ] }}" } },
  };
}
function oneStepFor(node, newName) {   // the Dr Ram copy becomes the step for every doctor
  const n = JSON.parse(JSON.stringify(node));
  n.id = randomUUID(); n.name = newName;
  delete n.credentials;
  n.parameters.authentication = 'none'; delete n.parameters.genericAuthType; delete n.parameters.nodeCredentialType;
  n.parameters.sendHeaders = true;
  n.parameters.headerParameters = { parameters: [...(n.parameters.headerParameters?.parameters || []).filter((h) => h.name !== 'Authorization'),
    { name: 'Authorization', value: AUTH }] };
  return n;
}
function rewireSwitch(w, sw) {   // drop the "ram_*" rules, make "ravi_x" -> any doctor "_x"
  const rules = sw.parameters.rules.values; const main = w.connections[sw.name].main;
  const keep = []; const outs = [];
  rules.forEach((r, i) => {
    const c = r.conditions.conditions[0]; const v = c.rightValue;
    if (v.startsWith('ram_')) return;
    const r2 = JSON.parse(JSON.stringify(r));
    if (v.startsWith('ravi_')) {
      const rest = v.slice('ravi_'.length);
      r2.conditions.conditions[0].rightValue = '_' + rest;
      r2.conditions.conditions[0].operator = { type: 'string', operation: 'endsWith' };
      r2.outputKey = rest;
    }
    keep.push(r2);
    outs.push((main[i] || []).map((x) => ({ ...x, node: x.node.replace(/ — Dr Ravi$/, '') })));
  });
  sw.parameters.rules.values = keep; w.connections[sw.name].main = outs;
}
function finish(w, id, name, hookPath) {
  w.id = id; w.name = name; w.active = false; w.versionId = randomUUID(); delete w.activeVersionId; delete w.shared; w.tags = [];
  w.settings = { ...w.settings, saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' };
  const hook = w.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
  hook.parameters.path = hookPath; hook.webhookId = randomUUID(); hook.id = randomUUID();
  const left = JSON.stringify(w.nodes.filter((n) => n.type.endsWith('code') || n.type.endsWith('httpRequest')).map((n) => n.parameters));
  must(!/7242057|1000001|918000000000|pilot-clinic/.test(left), name + ': a pilot-only value is still in the code');
  must(!w.nodes.some((n) => /— Dr R(avi|am)$/.test(n.name)), name + ': a per-doctor step is left');
  return w;
}

// ---------------------------------------------------------------- WA-41 calendar
{
  const w = load('UuPkGejHy0cBkOqs');
  const hook = w.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
  const pg = w.nodes.find((n) => n.name === 'Look Up Caller');
  const v = w.nodes.find((n) => n.name === 'Validate & Route');
  let c = v.parameters.jsCode;
  c = swap(c, 'const root = $json ?? {};', 'const root = WEBHOOK_ITEM ?? {};', 'calendar: root');
  c = CLINIC_PREAMBLE(hook.name) + c;
  c = swap(c, 'const AGENT_LINES = ["918000000000"];', 'const AGENT_LINES = (CLINIC.agent_lines || []).map(String);', 'calendar: AGENT_LINES');
  c = swap(c, 'clinic_slug: "pilot-clinic"', 'clinic_slug: CLINIC.clinic_slug', 'calendar: clinic_slug');
  c = c.replace(/const doctors = \{\n  ravi: \{[\s\S]*?\n\};/, 'const doctors = CLINIC.doctors || {};   // this clinic\'s active doctors (db)');
  must(c.includes("const doctors = CLINIC.doctors || {};"), 'calendar: doctors block');
  c = swap(c, '.replace(/[^a-z]/g, "");', '.replace(/[^a-z0-9_]/g, "");', 'calendar: doctor normalising');
  c = swap(c, 'message: "Please select Dr Ravi or Dr Ram.",', 'message: "Please select " + Object.values(doctors).map((d) => d.doctor_name).join(" or ") + ".",', 'calendar: invalid doctor message');
  c = swap(c, 'valid_doctors: ["ravi", "ram"]', 'valid_doctors: Object.keys(doctors)', 'calendar: valid doctors');
  c = swap(c, 'const emailRequired = !["ram"].includes(doctorId);   // EMAIL_OPTIONAL', 'const emailRequired = doctor.email_required === true;   // per doctor (db/012)', 'calendar: email rule');
  c = swap(c, 'eventTypeId: doctor.eventTypeId,', 'eventTypeId: doctor.eventTypeId,\n    calcom_whatsapp_field: doctor.whatsapp_field !== false,\n    clinic_slug: CLINIC.clinic_slug,', 'calendar: return');
  v.parameters.jsCode = c;

  // one Availability + one Book step for every doctor
  const avail = oneStepFor(w.nodes.find((n) => n.name === 'Availability — Dr Ram'), 'Availability');
  const book = oneStepFor(w.nodes.find((n) => n.name === 'Book — Dr Ram'), 'Book');
  book.parameters.jsonBody = swap(book.parameters.jsonBody, '...($json.patient_phone_e164 ? { bookingFieldsResponses:',
    '...($json.patient_phone_e164 && $json.calcom_whatsapp_field !== false ? { bookingFieldsResponses:', 'calendar: booking fields');
  w.nodes = w.nodes.filter((n) => !/^(Availability|Book) — Dr R(avi|am)$/.test(n.name)).concat(avail, book);
  for (const k of Object.keys(w.connections)) if (/^(Availability|Book) — Dr R(avi|am)$/.test(k)) delete w.connections[k];
  w.connections.Availability = { main: [[{ node: 'Explain Result', type: 'main', index: 0 }]] };
  w.connections.Book = { main: [[{ node: 'Explain Result', type: 'main', index: 0 }]] };

  // route by action only
  const sw = w.nodes.find((n) => n.type.endsWith('switch'));
  const base = sw.parameters.rules.values[0];
  const rule = (val) => { const r = JSON.parse(JSON.stringify(base)); const k = r.conditions.conditions[0];
    k.leftValue = "={{ $json.ok ? $json.action : 'invalid' }}"; k.rightValue = val; k.id = randomUUID(); r.outputKey = val; return r; };
  sw.parameters.rules.values = [rule('check_availability'), rule('book_appointment'), rule('invalid')];
  w.connections[sw.name] = { main: [[{ node: 'Availability', type: 'main', index: 0 }], [{ node: 'Book', type: 'main', index: 0 }], [{ node: 'Respond to Webhook', type: 'main', index: 0 }]] };

  // Load Clinic right after the webhook
  w.nodes.push(loadClinicNode(hook, pg, [hook.position[0] + 110, hook.position[1] + 180]));
  w.connections[hook.name] = { main: [[{ node: 'Load Clinic', type: 'main', index: 0 }]] };
  w.connections['Load Clinic'] = { main: [[{ node: v.name, type: 'main', index: 0 }]] };
  avail.position = [avail.position[0], avail.position[1]]; book.position = [book.position[0], book.position[1] + 40];

  writeFileSync(path.join(OUT, 'WA-41.json'), JSON.stringify(finish(w, 'WA41VoiceCalAll1', 'WA-41 Voice Calendar (all clinics)', 'wa/voice/calendar'), null, 2));
}

// ---------------------------------------------------------------- WA-42 cancel / reschedule
{
  const w = load('8SsRnNn2TW7kXhXr');
  const hook = w.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
  const v = w.nodes.find((n) => n.name === 'Validate Input');
  let c = v.parameters.jsCode;
  c = swap(c, 'const incoming = $input.first()?.json ?? {};', CLINIC_PREAMBLE(hook.name) + 'const incoming = WEBHOOK_ITEM ?? {};', 'changes: incoming');
  c = swap(c, "const doctorInput = norm(pick('doctor_id', 'doctorId', 'doctor', 'doctor_name', 'doctorName')).replace(/[^a-z]/g, '');",
    "const doctorInput = norm(pick('doctor_id', 'doctorId', 'doctor', 'doctor_name', 'doctorName')).replace(/^(dr_?|doctor_?)/, '').replace(/[^a-z0-9_]/g, '');", 'changes: doctorInput');
  c = swap(c, "const doctor_id = doctorInput.includes('ravi') ? 'ravi' : doctorInput.includes('ram') ? 'ram' : '';",
    "const doctors = Object.fromEntries(Object.entries(CLINIC.doctors || {}).map(([k, d]) => [k, { name: d.doctor_name, eventTypeId: d.eventTypeId }]));   // this clinic's doctors (db)\n" +
    "const doctor_id = doctors[doctorInput] ? doctorInput : (Object.keys(doctors).find((k) => doctorInput.includes(k)) || '');", 'changes: doctor_id');
  c = c.replace(/const doctors = \{\n  ravi: \{ name: 'Dr\. Ravi', eventTypeId: 7242057 \},\n  ram: \{ name: 'Dr\. Ram', eventTypeId: 1000001 \}\n\};\n/, '');
  must(!c.includes('7242057'), 'changes: old doctors block');
  c = swap(c, 'const AGENT_LINES = ["918000000000"];', 'const AGENT_LINES = (CLINIC.agent_lines || []).map(String);', 'changes: AGENT_LINES');
  c = swap(c, "errors.push('doctor_id must be ravi or ram.');", "errors.push('doctor_id must be one of: ' + Object.keys(doctors).join(', ') + '.');", 'changes: doctor error');
  c = c.replace('// Standalone cancellation/rescheduling endpoint for Dr. Ravi and Dr. Ram.\n// Auth fields are configured directly in each HTTP Request node (no dynamic API-key expression).\n',
    '// Cancel / reschedule for ANY clinic (WA-42). The calendar key comes from Load Clinic.\n');
  v.parameters.jsCode = c;

  // per-doctor calendar steps -> one step each
  const pairs = ['Find Upcoming Bookings', 'Get Booking', 'Cancel Appointment', 'Check New Slot Availability', 'Reschedule Appointment'];
  const made = [];
  for (const base of pairs) {
    const n = oneStepFor(w.nodes.find((x) => x.name === base + ' — Dr Ram'), base);
    const s = JSON.stringify(n.parameters)
      .split("eventTypeId=1000001' + ").join("eventTypeId=' + $json.eventTypeId + ")
      .split('"value":"1000001"').join('"value":"={{ $(\'Validate Input\').first().json.eventTypeId }}"');
    n.parameters = JSON.parse(s);
    made.push(n);
    const ramConn = w.connections[base + ' — Dr Ram'];
    if (ramConn) w.connections[base] = ramConn;
    delete w.connections[base + ' — Dr Ram']; delete w.connections[base + ' — Dr Ravi'];
  }
  w.nodes = w.nodes.filter((n) => !/ — Dr R(avi|am)$/.test(n.name)).concat(made);
  for (const sw of w.nodes.filter((n) => n.type.endsWith('switch'))) rewireSwitch(w, sw);

  const pg = { typeVersion: 2.6, credentials: { postgres: { id: 'a5ewCFSaKx5iFavw', name: 'WA Postgres (whatsapp_automation).' } } };
  w.nodes.push(loadClinicNode(hook, pg, [hook.position[0] + 110, hook.position[1] + 180]));
  w.connections[hook.name] = { main: [[{ node: 'Load Clinic', type: 'main', index: 0 }]] };
  w.connections['Load Clinic'] = { main: [[{ node: v.name, type: 'main', index: 0 }]] };

  writeFileSync(path.join(OUT, 'WA-42.json'), JSON.stringify(finish(w, 'WA42VoiceChgAll1', 'WA-42 Voice Booking Changes (all clinics)', 'wa/voice/booking-change'), null, 2));
}
console.log('built WA-41 + WA-42 in ' + OUT);
