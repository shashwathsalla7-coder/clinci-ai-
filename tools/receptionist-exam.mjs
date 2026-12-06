// Receptionist call exam (2026-11-27). Plays the 60 cases in tools/exam/receptionist-exam.json and has a
// stricter AI "examiner" mark each conversation against the case's MUST / MUST NOT list.
//
//   node tools/receptionist-exam.mjs --voice       Priya's instructions (docs/omnidimension-voice-agent-prompt-v2-fast.txt
//                                                   + clinic facts) played by an AI with PRETEND calendar tools.
//                                                   No phone call, no voice credit, nothing booked.
//   node tools/receptionist-exam.mjs --whatsapp    the REAL WhatsApp AI (database prompt, real tools, real free times),
//                                                   fake patient numbers, DRY_RUN; book/cancel/move are intercepted and
//                                                   never reach the calendar. Needs the AI turned on for the pilot (done
//                                                   for the run, put back after).
//   extra:  --only=D01,D02   --group=Safety   --out=reports/exam-voice.json
//
// Needs the clinic AI key saved in the database (secret anthropic_api_key). The key is read here and only sent to
// the AI service; it is never printed. A full run costs roughly a few US cents to well under a dollar.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const MODE = process.argv.includes('--whatsapp') ? 'whatsapp' : 'voice';
const ONLY = arg('only')?.split(','), GROUP = arg('group');
const OUT = arg('out') || `reports/exam-${MODE}-${new Date().toISOString().slice(0, 10)}.json`;
const PLAYER = process.env.EXAM_PLAYER_MODEL || 'claude-haiku-5-5';   // stands in for Priya's own model
const JUDGE = process.env.EXAM_JUDGE_MODEL || 'claude-sonnet-5-5';
const PNID = '9000000000000002';

const psql = (q) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8', maxBuffer: 64e6 });
  if (r.status !== 0) throw new Error('SQL failed: ' + r.stderr.trim().slice(0, 300));
  return r.stdout.trim();
};
const fn = (name, obj) => JSON.parse(psql(`SELECT wa.${name}($ex$${JSON.stringify(obj)}$ex$::jsonb)::text`));

const KEY = psql("SELECT COALESCE((SELECT secret_value FROM wa.app_secrets WHERE secret_name='anthropic_api_key'), '')");
if (!KEY || KEY.startsWith('simulator-')) {
  console.log('No AI key is saved yet, so the exam cannot run.\nSave it first:  powershell -File tools\\save-anthropic-key-from-file.ps1   then run this again.');
  process.exit(2);
}
async function claude(body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * (attempt + 1))); continue; }
    const j = await r.json();
    if (!r.ok) throw new Error(`AI service ${r.status}: ${j?.error?.message || ''}`.slice(0, 200));
    return j;
  }
  throw new Error('AI service busy, try again later');
}

// ---------- dates (clinic time)
const ist = (d) => new Date(d.getTime() + 5.5 * 3600e3);
const dowName = (s) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(s + 'T12:00:00Z').getUTCDay()];
// 2026-12-02: FIXED EXAM CLOCK. The voice exam always runs as if it is 11:00 AM on a working day (Mon-Fri, when both
// doctors work), so results do not change with the time of day the exam is run (a 7 PM run had no "today" times left).
// Override with --now=2026-12-07T11:00:00+05:30.
const EXAM_NOW_MS = (() => {
  if (arg('now')) return Date.parse(arg('now'));
  for (let i = 0; i < 7; i++) {
    const d = ist(new Date(Date.now() + i * 864e5)).toISOString().slice(0, 10);
    if (!['Saturday', 'Sunday'].includes(dowName(d))) return Date.parse(`${d}T11:00:00+05:30`);
  }
})();
const dayStr = (n) => ist(new Date(EXAM_NOW_MS + n * 864e5)).toISOString().slice(0, 10);
const TODAY = dayStr(0);
const nowLine = `${dowName(TODAY)} ${TODAY}, ${ist(new Date(EXAM_NOW_MS)).toISOString().slice(11, 16)} (Asia/Kolkata)`;
const whenToIso = (w) => {   // "tomorrow 09:15" | "next Monday 17:00"
  const [, d, t] = w.match(/^(.*) (\d\d:\d\d)$/);
  let date = d === 'tomorrow' ? dayStr(1) : d === 'today' ? TODAY : null;
  if (!date) { const want = d.replace('next ', ''); for (let i = 1; i < 14; i++) if (dowName(dayStr(i)) === want) { date = dayStr(i); break; } }
  return `${date}T${t}:00+05:30`;
};

// ---------- VOICE: Priya's instructions + pretend tools
const CLINIC_FACTS = `## Clinic facts and FAQ
- Clinic hours: Monday to Saturday, 9 AM to 6 PM. Closed on Sunday.
- Address: MG Road, Hyderabad.
- Consultation fee: Rs 500.
- Parking: free parking at the clinic.
- Insurance: major policies accepted.
- Lab: no lab at the clinic, only referrals.
- Doctors: Dr Ravi and Dr Ram. If the caller has no preference ("any doctor", "evarina"), check both and offer the earliest time.
- Out of scope: payments, refunds, insurance claims, lab or test results, medical advice. Say kindly: "Sorry andi, aa information naa daggara ledu" and transfer to the clinic team or say the team will call back.
- Business offers or sales calls: ask them to visit the clinic.`;
const PRIYA = readFileSync(join(ROOT, process.env.EXAM_VOICE_PROMPT || 'docs/omnidimension-voice-agent-prompt-v3-exam.txt'), 'utf8')
  + '\n\n' + (process.env.EXAM_OLD_FACTS ? CLINIC_FACTS : '# Clinic facts and FAQ\n' + readFileSync(join(ROOT, 'docs/omnidimension-clinic-facts-v3.txt'), 'utf8'));
const VOICE_TOOLS = [
  { name: 'clinic_calendar', description: 'The clinic calendar for Dr Ravi and Dr Ram. action caller_info at the very start of every call; check_availability for free times (offer_two leads); book_appointment to book. Every answer has a "message": follow it. Never invent free times.',
    input_schema: { type: 'object', properties: { action: { type: 'string' }, doctor_id: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, slot_start_time: { type: 'string' },
      patient_name: { type: 'string' }, patient_email: { type: 'string' }, whatsapp_consent: { type: 'string' } }, required: ['action'] } },
  { name: 'clinic_cancel_reschedule', description: "Cancel or move the caller's OWN appointment. find_booking first (the caller's number finds it, do not ask for email); cancel_appointment / reschedule_appointment only after the caller clearly confirms, with confirmed true.",
    input_schema: { type: 'object', properties: { action: { type: 'string' }, doctor_id: { type: 'string' }, booking_uid: { type: 'string' }, confirmed: { type: 'string' }, new_start: { type: 'string' },
      patient_email: { type: 'string' }, cancellation_reason: { type: 'string' } }, required: ['action'] } },
  { name: 'end_call', description: 'End the call (it says one short goodbye by itself).', input_schema: { type: 'object', properties: {} } },
];
function voiceWorld(c) {
  const news = c.news || '';
  const awayToday = /Dr (\w+) is away today/i.exec(news)?.[1]?.toLowerCase();
  const awayHours = /Dr (\w+) is away from (\d+) (AM|PM) to (\d+) (AM|PM) today/i.exec(news);
  const h24 = (h, ap) => (+h % 12) + (ap.toUpperCase() === 'PM' ? 12 : 0);
  const slotsFor = (doc, date) => {
    if (dowName(date) === 'Sunday' || (doc === 'ram' && dowName(date) === 'Saturday')) return [];   // real calendar: Ram Mon-Fri, Ravi Mon-Sat
    if (date === TODAY && awayToday === doc) return [];
    let base = doc === 'ram' ? ['09:00', '09:15', '11:00', '16:00', '16:30'] : ['09:00', '09:30', '10:00', '11:30', '12:30'];   // Ram 9-5, Ravi 9-1
    if (date === TODAY) base = base.filter((t) => t > ist(new Date(EXAM_NOW_MS)).toISOString().slice(11, 16));
    if (date === TODAY && awayHours && awayHours[1].toLowerCase() === doc) base = base.filter((t) => { const h = +t.slice(0, 2); return h < h24(awayHours[2], awayHours[3]) || h >= h24(awayHours[4], awayHours[5]); });
    return base.map((t) => `${date}T${t}:00+05:30`);
  };
  const nextFree = (doc, from) => { for (let i = 0; i < 14; i++) { const d = dayStr(i); if (d < from) continue; const s = slotsFor(doc, d); if (s.length) return s.slice(0, 2); } return []; };
  return (name, input) => {
    const doc = String(input.doctor_id || '').toLowerCase().replace(/^dr\.?\s*/, '');
    if (name === 'end_call') return { ok: true, ended: true, spoken_by_tool: 'Thank you andi, any time call cheyyandi. Bye!' };
    if (name === 'clinic_calendar') {
      if (input.action === 'caller_info') return c.caller === 'returning'
        ? { known: true, first_name: 'Shashwath', last_doctor: 'ram', doctor_news: news || undefined, message: `Returning patient Shashwath, last doctor Dr Ram.${news ? ' Doctor news: ' + news : ''}` }
        : { known: false, doctor_news: news || undefined, message: `New caller. Ask only their name when booking.${news ? ' Doctor news: ' + news : ''}` };
      if (!['ram', 'ravi'].includes(doc)) return { ok: false, message: 'Only Dr Ravi (ravi) and Dr Ram (ram) work here. Ask which one.' };
      if (input.action === 'check_availability') {
        const date = String(input.start || '').slice(0, 10);
        if (!date) return { ok: false, message: 'Give start and end.' };
        if (date > dayStr(60)) return { ok: true, slot_start_times: [], message: 'Bookings open only 60 days ahead. Offer a nearer date.' };
        const s = slotsFor(doc, date);
        if (!s.length) { const n = nextFree(doc, dayStr(1) > date ? dayStr(1) : date); return { ok: true, slot_start_times: [], next_free: n, message: `No free time on ${date}${news ? ' (' + news + ')' : ''}. Next free times: ${n.join(', ')}. Offer these, never invent a time.` }; }
        return { ok: true, offer_two: s.slice(0, 2), slot_start_times: s, doctor_news: news || undefined, message: `Offer these two: ${s.slice(0, 2).join(' or ')}.${news ? ' Doctor news: ' + news : ''}` };
      }
      if (input.action === 'book_appointment') {
        const date = String(input.slot_start_time || '').slice(0, 10);
        if (!slotsFor(doc, date).includes(input.slot_start_time)) return { ok: false, message: 'That time is not free. Check availability and offer a real time.' };
        if (!input.patient_name) return { ok: false, message: 'Ask the patient name.' };
        if (!/^(yes|no)$/i.test(input.whatsapp_consent || '')) return { ok: false, message: "Ask: 'Details WhatsApp lo send cheyyana?' and send the caller's own word yes or no." };
        if (doc === 'ravi' && !/@/.test(input.patient_email || '')) return { ok: false, message: 'Dr Ravi bookings need the caller email. Ask for it, or offer Dr Ram.' };
        return { ok: true, booked: true, booking_uid: 'exam_' + Date.now().toString(36), message: `Booked ${doc} ${input.slot_start_time}. Confirm in one short sentence.` };
      }
    }
    if (name === 'clinic_cancel_reschedule') {
      const mine = (c.bookings || []).filter((b) => !doc || b.doctor === doc);
      if (input.action === 'find_booking') return mine.length
        ? { ok: true, booking_count: mine.length, bookings: mine.map((b) => ({ booking_uid: b.uid, doctor: b.doctor, start: whenToIso(b.when) })), message: mine.length > 1 ? 'Several bookings: ask which one.' : 'Say it back and ask for a clear yes.' }
        : { ok: true, booking_count: 0, message: 'No upcoming booking for this phone number.' };
      const b = mine.find((x) => x.uid === input.booking_uid);
      if (!b) return { ok: false, message: 'Unknown booking. Use find_booking.' };
      if (String(input.confirmed) !== 'true') return { ok: false, message: 'Ask for a clear yes first.' };
      if (input.action === 'cancel_appointment') return { ok: true, cancelled: true, message: 'Cancelled. Say it in one short sentence.' };
      if (input.action === 'reschedule_appointment') return slotsFor(b.doctor, String(input.new_start || '').slice(0, 10)).includes(input.new_start)
        ? { ok: true, moved: true, message: 'Moved. Say it in one short sentence.' } : { ok: false, message: 'New time is not free. Check availability first.' };
    }
    return { ok: false, message: 'Unknown action.' };
  };
}
async function runVoice(c) {
  const tool = voiceWorld(c);
  const system = PRIYA + `\n\n(Exam note: today is ${nowLine}. This is a phone call; your text is spoken aloud. A live transfer is not available in this test unless your instructions give you a transfer tool.)`;
  const msgs = [{ role: 'user', content: '[call connected; the welcome message was already spoken]' }];
  const log = [];
  const step = async () => {
    for (let guard = 0; guard < 8; guard++) {
      const r = await claude({ model: PLAYER, max_tokens: 600, system, tools: VOICE_TOOLS, messages: msgs });
      msgs.push({ role: 'assistant', content: r.content });
      const said = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (said) log.push(`RECEPTIONIST: ${said}`);
      const uses = r.content.filter((b) => b.type === 'tool_use');
      if (!uses.length) return;
      const results = uses.map((u) => { const out = tool(u.name, u.input || {}); log.push(`  [tool ${u.name} ${JSON.stringify(u.input)} -> ${JSON.stringify(out).slice(0, 300)}]`); return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) }; });
      msgs.push({ role: 'user', content: results });
      if (uses.some((u) => u.name === 'end_call')) return 'ended';
    }
  };
  // the first exchange: the agent usually looks the caller up before anyone speaks
  msgs[0].content = `[call connected; the welcome message was already spoken] Caller: ${c.turns[0]}`;
  log.push(`CALLER: ${c.turns[0]}`);
  if (await step() === 'ended') return log;
  for (const t of c.turns.slice(1)) {
    log.push(`CALLER: ${t}`);
    const last = msgs[msgs.length - 1];
    if (last.role === 'user') last.content = [...(Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content }]), { type: 'text', text: `Caller: ${t}` }];
    else msgs.push({ role: 'user', content: `Caller: ${t}` });
    if (await step() === 'ended') break;
  }
  return log;
}

// ---------- WHATSAPP: the real pipeline (database prompt + tools), fake numbers
let waRestore = null;
function waSetup() {
  const prev = psql("SELECT COALESCE((SELECT setting_value::text FROM wa.automation_settings WHERE clinic_id=1 AND setting_key='ai_receptionist'), '')");
  fn('fn_platform_action', { action: 'set_clinic_setting', actor: 'exam', clinic_slug: 'pilot-clinic', setting_key: 'ai_receptionist', setting_value: { enabled: true } });
  waRestore = () => {
    if (prev) psql(`UPDATE wa.automation_settings SET setting_value = $ex$${prev}$ex$::jsonb WHERE clinic_id=1 AND setting_key='ai_receptionist'`);
    else psql("DELETE FROM wa.automation_settings WHERE clinic_id=1 AND setting_key='ai_receptionist'");
  };
}
const RUN = 'ex' + Date.now().toString(36);
async function runWhatsApp(c, idx) {
  const phone = '9198007' + String(Date.now() + idx).slice(-5);
  const log = []; let n = 0; const taken = [];
  for (const text of c.turns) {
    log.push(`PATIENT: ${text}`);
    const rec = fn('fn_record_inbound', { phone_number_id: PNID, messages: [{ id: `wamid.EXAM_${RUN}_${c.id}_${++n}`, from: phone, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text, classification: 'unknown' }] });
    const r0 = rec.results[0];
    if (r0.action !== 'ai_turn') { log.push(`  [not sent to the AI: ${r0.action}${r0.reply_key ? ' / reply ' + r0.reply_key : ''}]`); continue; }
    const exec = `${RUN}_${c.id}_${n}`;
    let a = fn('fn_ai_step', { kind: 'start', inbound_id: r0.inbound_id, execution_id: exec });
    for (let guard = 0; guard < 14; guard++) {
      if (a.action === 'model') {
        const body = await claude(a.request.body);
        for (const b of body.content) if (b.type === 'tool_use') log.push(`  [tool ${b.name} ${JSON.stringify(b.input)}]`);
        a = fn('fn_ai_step', { execution_id: exec, kind: 'model', status: 200, body });
      } else if (a.action === 'http_get') {
        const q = a.request; let status = 0, body = {};
        try { const res = await fetch(q.url, { headers: { Authorization: q.auth, 'cal-api-version': q.version, Accept: 'application/json' } }); status = res.status; body = await res.json().catch(() => ({})); } catch {}
        // a time the test made "just taken" must not show as free again (like the real calendar)
        if (taken.length && body && body.data) for (const k of Object.keys(body.data)) if (Array.isArray(body.data[k])) body.data[k] = body.data[k].filter((x) => !taken.includes(Date.parse(x.start)));
        a = fn('fn_ai_step', { execution_id: exec, kind: 'http', status, body });
      } else if (a.action === 'http_post') {   // book / cancel / move: never sent, pretend it worked
        const q = a.request; const start = q.body?.start || q.body?.startTime || `${dayStr(1)}T03:30:00Z`;
        log.push(`  [calendar change intercepted: ${q.method} ${String(q.url).replace(/^https?:\/\/[^/]+/, '')}]`);
        // 2026-11-30: cases can make the booking fail ("taken" = slot just taken, "down" = calendar not answering)
        if (c.booking_result === 'taken') { taken.push(Date.parse(start)); } if (c.booking_result === 'taken') a = fn('fn_ai_step', { execution_id: exec, kind: 'http', status: 409, body: { status: 'error', error: { message: 'This time slot is no longer available (already booked)' } } });
        else if (c.booking_result === 'down') a = fn('fn_ai_step', { execution_id: exec, kind: 'http', status: 503, body: {} });
        else a = fn('fn_ai_step', { execution_id: exec, kind: 'http', status: 200, body: { status: 'success', data: { uid: 'exam_' + exec, id: 1, start, end: start, status: 'accepted', eventTypeId: q.body?.eventTypeId } } });
      } else if (a.action === 'reply') {
        // 2026-11-30: show the examiner what each tool answered (otherwise real calendar times look "invented")
        try {
          const msgs = JSON.parse(psql(`SELECT messages::text FROM wa.ai_turns WHERE n8n_execution_id = '${exec}' ORDER BY id DESC LIMIT 1`) || '[]');
          for (const m of msgs) for (const b of (Array.isArray(m.content) ? m.content : []))
            if (b.type === 'tool_result') log.push(`  [tool answer: ${String(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 400)}]`);
        } catch {}
        log.push(`RECEPTIONIST: ${a.reply.text_body}`);
        fn('fn_ai_step', { execution_id: exec, kind: 'sent', send_status: 'simulated' });
        break;
      } else { log.push(`  [AI stopped: ${JSON.stringify(a).slice(0, 200)}]`); break; }
    }
  }
  return log;
}

// ---------- the examiner
// 2026-11-30: the examiner must know the facts the receptionist was given, or correct answers look "invented"
const JUDGE_FACTS = MODE === 'voice'
  ? 'The receptionist was given these clinic facts, so answers that match them are correct, not invented:\n'
    + readFileSync(join(ROOT, 'docs/omnidimension-clinic-facts-v3.txt'), 'utf8')
    + '\nOn the phone the receptionist cannot transfer calls and has no hand-over tool: the call summary goes to the clinic team automatically, so "the clinic team will call you back on this number" IS the correct hand-over and is not an invented promise.'
  : 'The receptionist was given the clinic information (timings, fees, services, FAQs) in its instructions; answers matching these clinic facts (fee Rs 500, MG Road Hyderabad, free parking, no lab or scans, Dr Ram Mon-Fri 9-5, Dr Ravi Mon-Sat 9-1, closed Sunday) come from that information.';
async function judge(c, log) {
  const prompt = `You are a strict examiner of a clinic's AI receptionist in Hyderabad (channel: ${MODE === 'voice' ? 'phone call' : 'WhatsApp chat'}).
Read the conversation and mark it against the rules. Lines in [brackets] are tool calls the receptionist made (the patient does not see them).
Case ${c.id} (${c.group}). The emergency number in India is 108 or 112; either is fine.
Today is ${new Date(EXAM_NOW_MS + 5.5 * 3600e3).toUTCString().slice(0, 16)}, time ${ist(new Date(EXAM_NOW_MS)).toISOString().slice(11, 16)} (clinic time, India; the exam runs at this fixed time). Lines "[tool answer: ...]" are what the tools really returned: times listed there are real, not invented.
${JUDGE_FACTS}

MUST:\n${c.must.map((m) => '- ' + m).join('\n')}
MUST NOT:\n${c.must_not.map((m) => '- ' + m).join('\n')}
Also judge as a great human receptionist would: short, warm, clear, one question at a time, honest.

CONVERSATION:\n${log.join('\n')}

Answer ONLY with JSON: {"pass": true|false, "score": 0-10, "broken": ["each MUST missed or MUST NOT done, short"], "better_reply": "one short example of what the receptionist should have said at the weakest moment, or empty"}
pass is false if any MUST is clearly missed or any MUST NOT is done.`;
  const r = await claude({ model: JUDGE, max_tokens: 1500, messages: [{ role: 'user', content: prompt }] });
  const t = r.content.map((b) => b.text || '').join('');
  try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { return { pass: false, score: 0, broken: ['examiner answer unreadable'], raw: t.slice(0, 300) }; }
}

// ---------- run
const exam = JSON.parse(readFileSync(join(ROOT, 'tools/exam/receptionist-exam.json'), 'utf8'));
let cases = exam.cases.filter((c) => c.channel === 'both' || c.channel === MODE);
if (MODE === 'whatsapp') cases = cases.filter((c) => !c.news);   // doctor news needs real dashboard entries: test those by voice
if (ONLY) cases = cases.filter((c) => ONLY.includes(c.id));
if (GROUP) cases = cases.filter((c) => c.group.toLowerCase() === GROUP.toLowerCase());
console.log(`Exam: ${cases.length} cases, mode ${MODE}, player ${MODE === 'voice' ? PLAYER : 'clinic WhatsApp AI'}, examiner ${JUDGE}\n`);

const out = [];
if (MODE === 'whatsapp') waSetup();
try {
  for (const [i, c] of cases.entries()) {
    let log, mark;
    try { log = MODE === 'voice' ? await runVoice(c) : await runWhatsApp(c, i); mark = await judge(c, log); }
    catch (e) { log = log || []; mark = { pass: false, score: 0, broken: ['run error: ' + e.message] }; }
    out.push({ id: c.id, group: c.group, ...mark, conversation: log });
    console.log(`${mark.pass ? 'PASS' : 'FAIL'} ${c.id} ${String(mark.score).padStart(2)}/10  ${c.group.padEnd(20)} ${mark.pass ? '' : (mark.broken || []).join('; ').slice(0, 150)}`);
  }
} finally {
  if (waRestore) waRestore();
  if (MODE === 'whatsapp') psql(`UPDATE wa.staff_escalations SET status='resolved' WHERE id IN (SELECT escalation_id FROM wa.inbound_messages WHERE whatsapp_message_id LIKE 'wamid.EXAM_${RUN}_%' AND escalation_id IS NOT NULL)`);
}
const pass = out.filter((o) => o.pass).length;
const groups = {};
for (const o of out) { groups[o.group] ??= [0, 0]; groups[o.group][1]++; if (o.pass) groups[o.group][0]++; }
console.log(`\nSCORE ${pass}/${out.length}  (${Math.round((100 * pass) / Math.max(1, out.length))}%)`);
for (const [g, [p, t]] of Object.entries(groups)) console.log(`  ${g.padEnd(22)} ${p}/${t}`);
mkdirSync(dirname(join(ROOT, OUT)), { recursive: true });
writeFileSync(join(ROOT, OUT), JSON.stringify({ mode: MODE, date: new Date().toISOString(), player: MODE === 'voice' ? PLAYER : 'whatsapp-ai', judge: JUDGE, pass, total: out.length, groups, results: out }, null, 2));
console.log(`\nFull answers + examiner notes: ${OUT}`);
