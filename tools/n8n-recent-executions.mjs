// Read-only: lists recent n8n executions (id, status, mode, time, workflow) straight from ~/.n8n/database.sqlite.
// Usage: node tools/n8n-recent-executions.mjs [minutes=60] [nameFilter]
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
const mins = Number(process.argv[2] || 60); const filter = process.argv[3] || '';
const db = new DatabaseSync(path.join(process.env.USERPROFILE || process.env.HOME, '.n8n', 'database.sqlite'), { readOnly: true });
const rows = db.prepare(`SELECT e.id, w.name, e.status, e.mode, e.startedAt FROM execution_entity e JOIN workflow_entity w ON w.id = e.workflowId
  WHERE e.startedAt > datetime('now', ?) AND w.name LIKE ? ORDER BY e.id DESC LIMIT 400`).all(`-${mins} minutes`, `%${filter}%`);
const by = {};
for (const r of rows) { const k = r.name.slice(0, 44) + ' | ' + r.status; by[k] = (by[k] || 0) + 1; }
for (const [k, v] of Object.entries(by).sort()) console.log(String(v).padStart(4), k);
console.log('--- non-success:');
for (const r of rows.filter((x) => x.status !== 'success').slice(0, 15)) console.log(r.id, r.status, r.mode, r.startedAt, r.name.slice(0, 44));
console.log('--- last 5:'); for (const r of rows.slice(0, 5)) console.log(r.id, r.status, r.startedAt, r.name.slice(0, 44));
