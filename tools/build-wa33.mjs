// Builds WA-33 "Staff: Escalation Done" (dashboard "Done" button, audit #6) from WA-30's token check.
//   node tools/build-wa33.mjs <exported WA-30 json> <out json>
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const src = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const w30 = Array.isArray(src) ? src[0] : src;
const pick = (n) => JSON.parse(JSON.stringify(w30.nodes.find((x) => x.name === n)));
const hook = pick('Staff: Consultation Completed');
hook.name = 'Staff: Escalation Done'; hook.parameters.path = 'wa/staff/escalation-done'; hook.webhookId = randomUUID(); hook.id = randomUUID();
const extract = pick('Extract Request'); extract.id = randomUUID();
extract.parameters.jsCode = "const hook = $('Staff: Escalation Done').first().json;\nconst b = hook.body || {};\n" +
  "return [{ json: { signature: (hook.headers || {})['authorization'] || '',\n  request: { escalation_id: String(b.escalation_id || ''), actor: String(b.actor || 'Dashboard').slice(0, 80) } } }];";
const verify = pick('Verify Staff Token'); verify.id = randomUUID();
const valid = pick('Token Valid?'); valid.id = randomUUID();
const reject = pick('Reject (401)'); reject.id = randomUUID();
const resolve = pick('Record Completion'); resolve.id = randomUUID(); resolve.name = 'Mark Done';
resolve.parameters.query = 'SELECT wa.fn_resolve_escalation($1::jsonb) AS result;';
resolve.parameters.options = { queryReplacement: "={{ [ JSON.stringify({ ...$('Extract Request').first().json.request, clinic_id: $('Verify Staff Token').first().json.result.clinic_id }) ] }}" };
const respond = pick('Respond'); respond.id = randomUUID();
respond.parameters.responseBody = '={{ $json.result }}';
respond.parameters.options = { responseCode: '={{ $json.result.ok ? 200 : 400 }}' };
const note = pick('About'); note.id = randomUUID();
note.parameters.content = '## WA-33 Staff: Escalation Done\nDashboard "Done" button on the "Needs a person" list.\n`POST /webhook/wa/staff/escalation-done`, header `Authorization: Bearer <desk token>`, body `{ "escalation_id": 123, "actor": "Dashboard: reception" }`.\nclinic_id comes from the verified token, never from the body. Calls wa.fn_resolve_escalation (db/011).';
const nodes = [note, hook, extract, verify, valid, reject, resolve, respond];
nodes.forEach((n, i) => { if (n !== note) n.position = [200 + i * 220, 300]; });
reject.position = [1300, 480];
const c = (to) => ({ main: [[{ node: to, type: 'main', index: 0 }]] });
const wf = { id: 'WA33EscDone00001', name: 'WA-33 Staff: Escalation Done', active: false, nodes,
  connections: { [hook.name]: c(extract.name), [extract.name]: c(verify.name), [verify.name]: c(valid.name),
    [valid.name]: { main: [[{ node: resolve.name, type: 'main', index: 0 }], [{ node: reject.name, type: 'main', index: 0 }]] },
    [resolve.name]: c(respond.name) },
  settings: { ...w30.settings }, pinData: {}, meta: w30.meta || {}, tags: [] };
writeFileSync(process.argv[3], JSON.stringify(wf, null, 2));
console.log('built', wf.name, nodes.length, 'nodes');
