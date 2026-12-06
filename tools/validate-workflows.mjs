// Offline validation of workflows/*.json against the n8n that is installed on this PC.
//   node tools/validate-workflows.mjs [path-to-n8n-node_modules]
// Default path = the npx cache folder that runs n8n 2.46.6 here.
// Checks: node type + version exist, n8n's own parameter-issue checker (NodeHelpers),
// credential types, connections, output indexes, expression syntax, Code syntax,
// unreachable nodes, and that no secrets / raw tokens are present.
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODS = process.argv[2] || process.env.N8N_MODULES ||
  'C:/Users/you/AppData/Local/npm-cache/_npx/a8a7eec953f1f314/node_modules';
const req = createRequire(path.join(MODS, 'noop.js'));
const { NodeHelpers } = req('n8n-workflow');
const nodeTypes = req('n8n-nodes-base/dist/types/nodes.json');
const credTypes = new Set(req('n8n-nodes-base/dist/types/credentials.json').map((c) => c.name));
const nbVersion = req('n8n-nodes-base/package.json').version;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const findDesc = (type, version) => {
  const short = type.replace(/^n8n-nodes-base\./, '');
  return nodeTypes.find((n) => n.name === short && (Array.isArray(n.version) ? n.version.includes(version) : n.version === version));
};
const TRIGGERS = ['n8n-nodes-base.webhook', 'n8n-nodes-base.manualTrigger', 'n8n-nodes-base.scheduleTrigger',
                  'n8n-nodes-base.executeWorkflowTrigger', 'n8n-nodes-base.errorTrigger'];
const SECRET_PATTERNS = [/EAA[A-Za-z0-9]{40,}/, /cal_live_[a-f0-9]{16,}/i, /Bearer\s+[A-Za-z0-9._-]{20,}/, /sk-[A-Za-z0-9]{20,}/];

function walkStrings(obj, fn, p = '') {
  if (typeof obj === 'string') return fn(obj, p);
  if (Array.isArray(obj)) return obj.forEach((v, i) => walkStrings(v, fn, `${p}[${i}]`));
  if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) walkStrings(v, fn, p ? `${p}.${k}` : k);
}
function expressionSegments(s) {
  const out = []; let i = 0;
  while ((i = s.indexOf('{{', i)) !== -1) { const j = s.indexOf('}}', i + 2); if (j === -1) { out.push(null); break; } out.push(s.slice(i + 2, j)); i = j + 2; }
  return out;
}

let totalIssues = 0; const report = [];
const files = readdirSync(path.join(ROOT, 'workflows')).filter((f) => /^WA-\d+\.json$/.test(f)).sort();
for (const f of files) {
  const wf = JSON.parse(readFileSync(path.join(ROOT, 'workflows', f), 'utf8'));
  const issues = [];
  const names = new Set(wf.nodes.map((n) => n.name));
  const incoming = new Map([...names].map((n) => [n, 0]));
  const raw = JSON.stringify(wf);
  for (const re of SECRET_PATTERNS) if (re.test(raw)) issues.push(`possible secret matching ${re}`);

  for (const n of wf.nodes) {
    const d = findDesc(n.type, n.typeVersion);
    if (!d) { issues.push(`${n.name}: node type ${n.type} v${n.typeVersion} not in n8n-nodes-base ${nbVersion}`); continue; }
    if (n.type === 'n8n-nodes-base.stickyNote') continue;
    // n8n's own parameter validation (same logic the editor uses for red warning badges)
    try {
      const params = NodeHelpers.getNodeParameters(d.properties, n.parameters, true, false, n, d);
      const pi = NodeHelpers.getNodeParametersIssues(d.properties, { ...n, parameters: params }, d);
      if (pi && pi.parameters) for (const [k, v] of Object.entries(pi.parameters)) issues.push(`${n.name}: parameter "${k}": ${[].concat(v).join('; ')}`);
      // unknown top-level parameter names (typos)
      const known = new Set(d.properties.map((p) => p.name));
      for (const k of Object.keys(n.parameters || {})) if (!known.has(k)) issues.push(`${n.name}: unknown parameter "${k}"`);
    } catch (e) { issues.push(`${n.name}: parameter check crashed: ${e.message}`); }
    // credentials
    for (const ct of Object.keys(n.credentials || {})) {
      if (!credTypes.has(ct)) issues.push(`${n.name}: unknown credential type ${ct}`);
      const allowed = (d.credentials || []).map((c) => c.name);
      const generic = n.type === 'n8n-nodes-base.httpRequest';
      if (!generic && !allowed.includes(ct)) issues.push(`${n.name}: credential ${ct} not accepted by node (accepts ${allowed.join(',')})`);
    }
    if (n.type === 'n8n-nodes-base.httpRequest') {
      const p = n.parameters;
      if (p.authentication === 'predefinedCredentialType' && !n.credentials?.[p.nodeCredentialType]) issues.push(`${n.name}: predefined credential ${p.nodeCredentialType} not attached`);
      if (p.authentication === 'genericCredentialType' && !n.credentials?.[p.genericAuthType]) issues.push(`${n.name}: generic credential ${p.genericAuthType} not attached`);
    }
    // expressions
    walkStrings(n.parameters, (s, p) => {
      if (!s.startsWith('=')) return;
      for (const seg of expressionSegments(s)) {
        if (seg === null) { issues.push(`${n.name}.${p}: unterminated {{`); continue; }
        try { new Function('$json', '$', '$execution', '$input', `"use strict"; return (${seg});`); }
        catch (e) { issues.push(`${n.name}.${p}: expression syntax: ${e.message} :: ${seg.slice(0, 120)}`); }
        for (const m of seg.matchAll(/\$\('([^']+)'\)/g)) if (!names.has(m[1])) issues.push(`${n.name}.${p}: references missing node "${m[1]}"`);
      }
    });
    if (n.type === 'n8n-nodes-base.postgres') {
      const q = n.parameters.options?.queryReplacement || '';
      if (expressionSegments(q.replace(/^=/, '')).length !== 1) issues.push(`${n.name}: queryReplacement must be ONE {{ }} expression (got ${expressionSegments(q).length})`);
    }
    if (n.type === 'n8n-nodes-base.code') {
      const js = n.parameters.jsCode || '';
      try { new AsyncFunction('$json', '$input', '$', '$execution', 'require', js); }
      catch (e) { issues.push(`${n.name}: Code syntax error: ${e.message}`); }
      for (const m of js.matchAll(/\$\('([^']+)'\)/g)) if (!names.has(m[1])) issues.push(`${n.name}: Code references missing node "${m[1]}"`);
      if (/require\(|process\.env|\$env/.test(js)) issues.push(`${n.name}: Code uses require/env (blocked by default in n8n 2.x)`);
    }
  }

  // connections + output counts
  for (const [from, c] of Object.entries(wf.connections)) {
    const n = wf.nodes.find((x) => x.name === from);
    if (!n) { issues.push(`connection from missing node ${from}`); continue; }
    let outputs = 1;
    if (n.type === 'n8n-nodes-base.if') outputs = 2;
    if (n.type === 'n8n-nodes-base.switch') outputs = n.parameters.numberOutputs;
    if (n.onError === 'continueErrorOutput') outputs += 1;
    if (c.main.length > outputs) issues.push(`${from}: uses output ${c.main.length - 1} but has only ${outputs}`);
    c.main.forEach((arr) => arr.forEach((t) => {
      if (!names.has(t.node)) issues.push(`${from} -> missing node ${t.node}`);
      else incoming.set(t.node, incoming.get(t.node) + 1);
    }));
    if (n.type === 'n8n-nodes-base.switch') for (let i = 0; i < outputs; i++) if (!c.main[i] || !c.main[i].length) issues.push(`${from}: switch output ${i} not connected`);
    if (n.type === 'n8n-nodes-base.if') for (let i = 0; i < 2; i++) if (!c.main[i] || !c.main[i].length) issues.push(`${from}: IF branch ${i ? 'false' : 'true'} not connected`);
  }
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.stickyNote' || TRIGGERS.includes(n.type)) continue;
    if (!incoming.get(n.name)) issues.push(`${n.name}: unreachable (no incoming connection)`);
  }
  if (!wf.nodes.some((n) => TRIGGERS.includes(n.type))) issues.push('no trigger node');
  // every webhook needs a Respond node because responseMode=responseNode
  for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.webhook')) {
    if (n.parameters.responseMode === 'responseNode' && !wf.nodes.some((x) => x.type === 'n8n-nodes-base.respondToWebhook')) issues.push(`${n.name}: responseNode mode without Respond node`);
  }
  totalIssues += issues.length;
  report.push({ file: f, name: wf.name, nodes: wf.nodes.length, issues });
}

for (const r of report) {
  console.log(`${r.issues.length ? 'FAIL' : 'PASS'}  ${r.file.padEnd(10)} ${String(r.nodes).padStart(3)} nodes  ${r.name}`);
  for (const i of r.issues) console.log('      - ' + i);
}
console.log(`\nValidated ${report.length} workflows against n8n-nodes-base ${nbVersion}: ${totalIssues} issue(s).`);
process.exit(totalIssues ? 1 : 0);
