// Prepares workflows/*.json for `n8n import:workflow --separate --input=<dir>` (no API key needed).
//   node tools/prepare-cli-import.mjs <outDir> [--existing existing-names.json]
// - Gives every WA workflow a fixed ID (kept in deploy/deployed.json, reused on later runs),
//   so __WF_<KEY>__ placeholders and the error workflow can be filled in before import.
// - Maps credential placeholders using deploy/credentials.json; unmapped credentials are removed
//   from the node (select them later in the n8n editor).
// - Every workflow is written with active=false. Nothing is ever activated.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] || path.join(ROOT, 'deploy', 'cli-import'));
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'workflows', 'manifest.json'), 'utf8')).workflows;
const credFile = path.join(ROOT, 'deploy', 'credentials.json');
const credMap = existsSync(credFile) ? JSON.parse(readFileSync(credFile, 'utf8')) : {};
const idFile = path.join(ROOT, 'deploy', 'deployed.json');
const ids = existsSync(idFile) ? JSON.parse(readFileSync(idFile, 'utf8')) : {};
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const newId = () => [...randomBytes(16)].map((b) => ALNUM[b % ALNUM.length]).join('');
for (const m of manifest) ids[m.key] ??= newId();

mkdirSync(out, { recursive: true });
for (const f of readdirSync(out)) if (f.endsWith('.json')) unlinkSync(path.join(out, f));
const missing = new Set();
for (const m of manifest) {
  let text = readFileSync(path.join(ROOT, 'workflows', m.file), 'utf8');
  for (const [k, id] of Object.entries(ids)) text = text.split(`__WF_${k}__`).join(id);
  const wf = JSON.parse(text);
  for (const n of wf.nodes) {
    for (const [type, c] of Object.entries(n.credentials || {})) {
      if (credMap[c.id]) c.id = credMap[c.id];
      else { missing.add(`${c.id} (${c.name})`); delete n.credentials[type]; }
    }
    if (n.credentials && !Object.keys(n.credentials).length) delete n.credentials;
  }
  if (/__WF_|__CRED_/.test(JSON.stringify(wf.nodes)) || /__WF_/.test(JSON.stringify(wf.settings))) throw new Error(m.key + ': unresolved placeholder');
  wf.id = ids[m.key];
  wf.active = false;
  wf.settings = { ...wf.settings, availableInMCP: true };   // lets Claude (n8n MCP) run the DRY_RUN tests
  writeFileSync(path.join(out, `${m.key}.json`), JSON.stringify(wf, null, 2));
}
mkdirSync(path.dirname(idFile), { recursive: true });
writeFileSync(idFile, JSON.stringify(ids, null, 2) + '\n');
console.log(`Prepared ${manifest.length} workflows in ${out}`);
if (missing.size) console.log('Credentials not mapped (removed from nodes; select them in the editor later):\n  - ' + [...missing].join('\n  - '));
