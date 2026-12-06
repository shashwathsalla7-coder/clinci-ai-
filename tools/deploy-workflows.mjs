// Imports workflows/*.json into n8n through the public REST API, in dependency order.
//
//   $env:N8N_API_KEY = "<paste in YOUR terminal, never in chat>"
//   node tools/deploy-workflows.mjs --dry-run      # show the plan, change nothing
//   node tools/deploy-workflows.mjs                # create missing WA-xx workflows
//
// Safety:
//   - Only creates workflows whose name starts with "WA-". Existing names are SKIPPED, never overwritten.
//   - Never activates anything. You activate after tests pass.
//   - Credential IDs come from deploy/credentials.json (IDs only, no secrets).
//   - Writes deploy/deployed.json (key -> workflow id) for later runs.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '') + '/api/v1';
const KEY = process.env.N8N_API_KEY;
const DRY = process.argv.includes('--dry-run');
if (!KEY && !DRY) { console.error('Set N8N_API_KEY in this terminal first (n8n → Settings → n8n API → Create an API key).'); process.exit(2); }

const manifest = JSON.parse(readFileSync(path.join(ROOT, 'workflows', 'manifest.json'), 'utf8')).workflows;
const credFile = path.join(ROOT, 'deploy', 'credentials.json');
const credMap = existsSync(credFile) ? JSON.parse(readFileSync(credFile, 'utf8')) : {};
const deployedFile = path.join(ROOT, 'deploy', 'deployed.json');
const deployed = existsSync(deployedFile) ? JSON.parse(readFileSync(deployedFile, 'utf8')) : {};

async function api(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { 'X-N8N-API-KEY': KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
                                    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

// dependency order: callees (and the error workflow WA-04) first
const byKey = Object.fromEntries(manifest.map((m) => [m.key, m]));
const order = []; const seen = new Set();
const visit = (k, stack = []) => {
  if (seen.has(k)) return; if (stack.includes(k)) throw new Error('cycle: ' + [...stack, k].join(' -> '));
  for (const dep of byKey[k].calls) if (dep !== k) visit(dep, [...stack, k]);
  seen.add(k); order.push(k);
};
visit('WA-04'); for (const m of manifest) visit(m.key);

const existing = new Map();
if (!DRY || KEY) {
  let cursor; do {
    const page = await api('GET', '/workflows?limit=250' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    for (const w of page.data || []) existing.set(w.name, w.id);
    cursor = page.nextCursor;
  } while (cursor);
}

const missingCreds = new Set();
const ids = { ...deployed };
for (const k of order) {
  const m = byKey[k];
  if (existing.has(m.name)) { ids[k] = existing.get(m.name); console.log(`SKIP    ${k}  "${m.name}" already exists (id ${ids[k]}) — not modified`); continue; }
  let text = readFileSync(path.join(ROOT, 'workflows', m.file), 'utf8');
  for (const dep of m.calls) {
    if (!ids[dep]) { if (DRY) { ids[dep] = `<id of ${dep}>`; } else throw new Error(`${k} needs ${dep} which has no id yet`); }
    text = text.split(`__WF_${dep}__`).join(ids[dep]);
  }
  const wf = JSON.parse(text);
  for (const n of wf.nodes) for (const [type, c] of Object.entries(n.credentials || {})) {
    const id = credMap[c.id];
    if (id) c.id = id; else { missingCreds.add(`${c.id} (${c.name})`); delete c.id; }
  }
  const body = { name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: {
    executionOrder: 'v1', timezone: wf.settings.timezone, callerPolicy: wf.settings.callerPolicy,
    saveManualExecutions: true, saveExecutionProgress: false,
    ...(wf.settings.errorWorkflow && ids['WA-04'] ? { errorWorkflow: ids['WA-04'] } : {}) } };
  if (DRY) { console.log(`PLAN    ${k}  create "${m.name}" (${wf.nodes.length} nodes)`); ids[k] = ids[k] || `<new ${k}>`; continue; }
  const created = await api('POST', '/workflows', body);
  ids[k] = created.id;
  console.log(`CREATE  ${k}  "${m.name}" → id ${created.id} (inactive)`);
}
if (!DRY) { mkdirSync(path.dirname(deployedFile), { recursive: true }); writeFileSync(deployedFile, JSON.stringify(ids, null, 2) + '\n'); }
if (missingCreds.size) {
  console.log('\nCredentials not mapped in deploy/credentials.json (select them in the n8n editor, or add their IDs and re-run on a clean import):');
  for (const c of missingCreds) console.log('  - ' + c);
}
console.log('\nNothing was activated. Next: docs/RUNBOOK.md → "Activate in this order".');
