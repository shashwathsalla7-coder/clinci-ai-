// Add or change a dashboard user. Run it in YOUR terminal: it asks for the password (not shown while typing).
//   node dashboard/add-user.mjs <username> <owner|reception|viewer>
//   node dashboard/add-user.mjs --remove <username>
//   node dashboard/add-user.mjs --list
// owner: everything · reception: everything incl. "Doctor away" · viewer: can only look.
import { loadUsers, saveUsers, setPassword, ROLES } from './auth.mjs';
import { readFileSync } from 'node:fs';

const [a, b, c] = process.argv.slice(2);
const users = loadUsers();
if (a === '--list') { for (const [n, u] of Object.entries(users)) console.log(n.padEnd(20), u.role); process.exit(0); }
if (a === '--remove') { delete users[b]; saveUsers(users); console.log('removed', b); process.exit(0); }
if (!a || !ROLES.includes(b)) { console.error('usage: node dashboard/add-user.mjs <username> <' + ROLES.join('|') + '>'); process.exit(1); }

// --password-file <file> is only for automated tests on this computer
const fileIdx = process.argv.indexOf('--password-file');
let password;
if (fileIdx > 0) password = readFileSync(process.argv[fileIdx + 1], 'utf8').trim();
else {
  const [p1, p2] = await askTwice(['Password for ' + a + ' (at least 10 characters): ', 'Type it again: ']);
  if (p1 !== p2) { console.error('The two passwords are different. Nothing saved. Run the command again.'); process.exit(1); }
  password = p1;
}
try { saveUsers(setPassword(users, a.toLowerCase(), password, b)); console.log('saved user ' + a + ' (' + b + ')'); }
catch (e) { console.error(e.message); process.exit(1); }

// Reads the answers with ONE listener (no stop/start between them), hidden while typing.
// Enter may arrive as "\r", "\n" or "\r\n": an empty line right after an answer is ignored.
function askTwice(prompts) {
  return new Promise((resolve) => {
    const stdin = process.stdin, answers = []; let s = '', lastWasEnd = false;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.setEncoding('utf8'); stdin.resume();
    process.stdout.write(prompts[0]);
    stdin.on('data', (ch) => {
      for (const k of ch) {
        if (k === '\u0003') { process.stdout.write('\n'); process.exit(1); }
        if (k === '\r' || k === '\n') {
          if (s === '' && lastWasEnd) continue;           // the "\n" of a "\r\n"
          answers.push(s); s = ''; lastWasEnd = true; process.stdout.write('\n');
          if (answers.length === prompts.length) { if (stdin.isTTY) stdin.setRawMode(false); stdin.pause(); return resolve(answers); }
          process.stdout.write(prompts[answers.length]);
          continue;
        }
        lastWasEnd = false;
        if (k === '\u007f' || k === '\b') s = s.slice(0, -1); else s += k;
      }
    });
  });
}
