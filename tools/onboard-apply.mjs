// Turns a filled online onboarding form into a working clinic setup (2026-11-27).
//   node tools/onboard-apply.mjs <submission.json> [--dry]
// Uses only the existing, audited platform actions (wa.fn_platform_action):
//   onboard_clinic (clinic + doctors, starts in safe DRY_RUN) → update_clinic_profile → set_clinic_setting
//   (ai_receptionist knowledge for the WhatsApp chat assistant, feedback, followup, staff_whatsapp_numbers).
// Re-running is safe: an existing clinic is updated, not duplicated.
// Writes <slug>-voice-knowledge.md (the phone receptionist's clinic knowledge) and prints a JSON result with the
// go-live checklist of the steps that still need a person (calendar per doctor, WhatsApp number at Meta, phone
// forwarding, logins). Nothing is sent to patients: a new clinic stays in DRY_RUN until authorize_live.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
const t = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const has = (v) => t(v) !== '';

export const slugify = (s) => t(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'clinic';
export const doctorKey = (spoken, used) => {
  let k = t(spoken).toLowerCase().replace(/^(dr\.?|doctor)\s+/, '').split(/\s+/)[0].replace(/[^a-z]/g, '').slice(0, 20) || 'doctor';
  let n = 2, base = k; while (used.has(k)) k = base + n++;
  used.add(k); return k;
};
export const normPhone = (s) => { const d = String(s ?? '').replace(/\D/g, ''); return d.length === 10 ? '91' + d : d.length === 12 && d.startsWith('91') ? d : ''; };

// What the WhatsApp chat assistant (and the phone receptionist) may say, built only from the form.
export function knowledge(f) {
  const c = f.clinic || {}, r = f.rules || {}, q = f.faq || {}, e = f.emergency || {};
  const docs = (f.doctors || []).filter((d) => has(d.spoken));
  const lines = (arr) => arr.filter(Boolean).join('\n');
  const hoursOf = (h) => DAYS.map(([k, n]) => `${n}: ${t(h?.[k]) || 'not given'}`).join('; ');
  const timings = lines([
    `Clinic: ${hoursOf(f.hours)}.`,
    ...docs.filter((d) => DAYS.some(([k]) => has(d.hours?.[k]))).map((d) =>
      `${t(d.spoken)}: ${DAYS.filter(([k]) => has(d.hours?.[k])).map(([k, n]) => `${n}: ${t(d.hours[k])}`).join('; ')} (other days: the clinic timings).`),
    has(f.holidays) && `Holidays / closures: ${t(f.holidays)}.`,
    has(f.advance_days) && `Patients can book up to ${t(f.advance_days)} ahead.`,
    has(f.sameday_cutoff) && `Same-day booking: ${t(f.sameday_cutoff)}.`,
  ]);
  const fees = lines([
    ...docs.map((d) => [`${t(d.spoken)}${has(d.specialty) ? ' (' + t(d.specialty) + ')' : ''}:`,
      has(d.fee_new) && `new patient Rs ${t(d.fee_new)}`, has(d.fee_follow) && `follow-up Rs ${t(d.fee_follow)}${has(d.follow_days) ? ' within ' + t(d.follow_days) : ''}`,
      has(d.slot) && `appointment about ${t(d.slot)}`].filter(Boolean).join(' ')),
    ...(f.services || []).filter((s) => has(s.name)).map((s) => `${t(s.name)}${has(s.fee) ? ': Rs ' + t(s.fee) : ''}${has(s.notes) ? ' (' + t(s.notes) + ')' : ''}`),
    has(f.payment) && `Payment: ${t(f.payment)}.`,
    has(f.insurance) && `Insurance: ${t(f.insurance)}.`,
    has(f.tele) && `Video / phone consultation: ${t(f.tele)}.`,
  ]);
  const services = lines([
    (f.services || []).filter((s) => has(s.name)).length && `Services: ${(f.services || []).filter((s) => has(s.name)).map((s) => t(s.name)).join(', ')}.`,
    has(f.not_offered) && `Not offered here: ${t(f.not_offered)}.`,
    docs.length && `Doctors: ${docs.map((d) => [t(d.spoken), has(d.full) && t(d.full), has(d.specialty) && t(d.specialty), has(d.languages) && 'speaks ' + t(d.languages)].filter(Boolean).join(', ')).join(' | ')}.`,
  ]);
  const qa = [
    ['Can I walk in without booking?', r.walkin], ['How early should I come?', r.arrive], ['What should I bring?', r.bring],
    ['I am running late. Will I still be seen?', r.late], ['How do I cancel, and how much notice?', r.cancel], ['What if I miss my appointment?', r.noshow],
    ['Can a family member book for me?', r.family], ['Must a parent come with a child?', r.children],
    ['Is there parking?', q.parking], ['Which floor? Lift / wheelchair access?', q.floor], ['Is there a pharmacy?', q.pharmacy],
    ['Where can I do blood tests / scans?', q.labs], ['How do I get my reports?', q.reports], ['Can I get a medical certificate?', q.certificate],
    ['Can my prescription be renewed without a visit?', q.refill], ['How long is the waiting time?', q.waiting],
    ...((q.custom || []).map((x) => [x?.q, x?.a])),
  ].filter(([qq, a]) => has(qq) && has(a));
  const faqs = qa.map(([qq, a]) => `Q: ${t(qq)}\nA: ${t(a)}`).join('\n');
  const other = lines([
    has(c.type) && `Clinic type: ${t(c.type)}.`,
    has(c.address) && `Address: ${t(c.address)}${has(c.landmark) ? ' (landmark: ' + t(c.landmark) + ')' : ''}.`,
    has(c.website) && `Website: ${t(c.website)}.`,
    has(e.hospital) && `Nearest emergency hospital: ${t(e.hospital)}${has(e.hospital_contact) ? ', ' + t(e.hospital_contact) : ''}.`,
    has(e.handles) && `Emergencies the clinic handles itself: ${t(e.handles)}.`,
    has(f.voice?.never_say) && `Never say or discuss: ${t(f.voice.never_say)}.`,
  ]);
  return { timings, fees, services, faqs, other };
}

// The plan: every platform action, in order, plus what still needs a person.
export function buildPlan(f) {
  const errors = [];
  const c = f.clinic || {}, w = f.whatsapp || {}, v = f.voice || {};
  if (!has(c.name)) errors.push('Clinic name is missing.');
  const docs = (f.doctors || []).filter((d) => has(d.spoken));
  if (!docs.length) errors.push('At least one doctor is needed.');
  if (!DAYS.some(([k]) => has(f.hours?.[k]))) errors.push('Clinic timings are missing.');
  const slug = slugify(f.slug || c.name);
  const used = new Set();
  const doctors = docs.map((d) => ({ doctor_key: doctorKey(d.spoken, used), display_name: t(d.spoken).replace(/^dr\.?\s*/i, 'Dr ') }));
  const k = knowledge(f);
  const staff = String(w.staff_numbers || '').split(/[,;\n]+/).map(normPhone).filter(Boolean);
  const followup = w.followup === 'no' ? { enabled: false, delay_hours: 2, min_interval_days: 7 }
    : { enabled: true, delay_hours: w.followup === 'hours' && Number(w.followup_hours) > 0 ? Math.min(72, Number(w.followup_hours)) : 2, min_interval_days: 7 };
  const steps = [
    { action: 'onboard_clinic', clinic_slug: slug, clinic_name: t(c.name), clinic_phone_display: t(c.phone), contact_email: t(c.email),
      clinic_maps_url: t(c.maps), message_style: w.style === 'friendly' ? 'friendly' : 'professional', timezone: 'Asia/Kolkata', doctors },
    { action: 'update_clinic_profile', clinic_slug: slug, clinic_name: t(c.name), clinic_phone_display: t(c.phone), contact_email: t(c.email),
      clinic_maps_url: t(c.maps), message_style: w.style === 'friendly' ? 'friendly' : 'professional' },
    { action: 'set_clinic_setting', clinic_slug: slug, setting_key: 'ai_receptionist',
      setting_value: { assistant_name: t(v.name) || 'Priya', knowledge: k, max_days_ahead: Math.min(180, parseInt(f.advance_days, 10) || 60) } },
    { action: 'set_clinic_setting', clinic_slug: slug, setting_key: 'feedback',
      setting_value: { link: t(c.review_link), enabled: !!w.feedback && has(c.review_link), delay_hours: 48, min_interval_days: 30 } },
    { action: 'set_clinic_setting', clinic_slug: slug, setting_key: 'followup', setting_value: followup },
    { action: 'set_clinic_setting', clinic_slug: slug, setting_key: 'staff_whatsapp_numbers', setting_value: staff },
  ];
  const todo = [
    ...doctors.map((d, i) => `Create the booking calendar for ${d.display_name} (${t(docs[i].slot) || 'appointment length?'}, timings from the form) and link it: platform action add_doctor / calcom_event_type_id for doctor_key "${d.doctor_key}".`),
    `Register the clinic WhatsApp number ${t(w.number) || '(missing)'} at Meta with display name "${t(w.display_name) || t(c.name)}" (owner: ${t(w.meta_owner) || 'not given'}), then platform action register_whatsapp and submit templates (WA-07).`,
    `Phone receptionist: create the agent "${t(v.name) || 'Priya'}" with the voice knowledge file, languages ${(v.languages || []).join(', ') || 'not given'}; set call forwarding (${t(v.forward_mode) || 'not given'}) from ${t(v.forward_number) || '(number missing)'}; transfer number ${t(v.transfer) || 'not given'}.`,
    `Dashboard logins: ${(f.logins || []).filter((x) => has(x.name)).map((x) => `${t(x.name)} (${t(x.role)})`).join(', ') || 'none listed'}.`,
    `Privacy notice: grievance contact ${t(f.privacy?.grievance_name) || '(missing)'}, ${t(f.privacy?.grievance_contact) || '(missing)'}.`,
    staff.length ? null : 'No valid staff WhatsApp number for alerts (10-digit mobile).',
    'Test day with the clinic, then authorize_live.',
  ].filter(Boolean);
  const unagreed = Object.entries(f.agree || {}).filter(([, ok]) => !ok).map(([key]) => key);
  if (unagreed.length) todo.unshift(`The clinic did not tick these built-in rules: ${unagreed.join(', ')}. Talk to them before going live.`);
  return { ok: !errors.length, errors, slug, doctors, steps, todo, knowledge: k };
}

// Clinic knowledge for the phone receptionist (pasted into its knowledge base).
export function voiceKnowledge(f, plan) {
  const c = f.clinic || {}, v = f.voice || {}, k = plan.knowledge;
  const sec = (h, body) => (has(body) ? `## ${h}\n${body}\n` : '');
  return [`# ${t(c.name)}: clinic knowledge for the phone receptionist`,
    `Receptionist name: ${t(v.name) || 'Priya'}. Greeting: ${t(v.greeting) || `Namaskaram, ${t(c.name)}, ${t(v.name) || 'Priya'} maatladutunnanu. Ela help cheyyagalanu?`}`,
    has(c.pronounce) ? `Say the clinic name as: ${t(c.pronounce)}.` : '',
    (f.doctors || []).filter((d) => has(d.pronounce)).map((d) => `Say ${t(d.spoken)} as: ${t(d.pronounce)}.`).join(' '),
    `Languages: ${(v.languages || []).join(', ') || 'Telugu, English'}. Follow the caller's language. Say times in English (9:30 AM).`,
    '', sec('Timings', k.timings), sec('Doctors and services', k.services), sec('Fees and payment', k.fees), sec('Questions and answers', k.faqs), sec('Other', k.other),
    '## Safety (always)', 'Emergency words (chest pain, cannot breathe, fainting, heavy bleeding, accident, poison, self-harm): stop booking, tell the caller to call 108 (ambulance) or 112 and go to the nearest emergency hospital. Never diagnose, never suggest medicines, never read reports. Only offer times the calendar returns; only say booked after the calendar confirms.',
  ].filter((x) => x !== null).join('\n');
}

// ---------------------------------------------------------------- run
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const [file, flag] = process.argv.slice(2);
  const sub = JSON.parse(readFileSync(file, 'utf8'));
  const form = sub.form || sub;
  const plan = buildPlan(form);
  const out = { ok: plan.ok, slug: plan.slug, errors: plan.errors, results: [], todo: plan.todo };
  if (!plan.ok || flag === '--dry') { out.steps = plan.steps; console.log(JSON.stringify(out)); process.exit(plan.ok ? 0 : 1); }
  const sql = (q, json) => spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'j=' + json],
    { input: q, encoding: 'utf8' });
  for (const step of plan.steps) {
    const r = sql("SELECT wa.fn_platform_action(:'j'::jsonb)::text;\n", JSON.stringify({ ...step, actor: 'Onboarding form' }));
    let res; try { res = JSON.parse(r.stdout.trim()); } catch { res = { ok: false, error: (r.stderr || r.stdout || 'no answer').trim().slice(0, 300) }; }
    // the first run creates the clinic; a re-run finds it and only updates
    if (step.action === 'onboard_clinic' && res.error === 'CLINIC_EXISTS') res = { ok: true, existed: true, clinic_id: res.clinic_id };
    delete res.staff_api_token;   // shown once; not needed by this flow (the dashboard uses its own login)
    out.results.push({ action: step.action, setting_key: step.setting_key, ok: !!res.ok, ...(res.ok ? { clinic_id: res.clinic_id, existed: res.existed } : { error: res.error, detail: res.detail }) });
    if (step.action === 'onboard_clinic' && !res.ok) { out.ok = false; break; }
  }
  out.ok = out.results.every((x) => x.ok);
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'onboarding', 'out');
  mkdirSync(dir, { recursive: true });
  const vk = path.join(dir, plan.slug + '-voice-knowledge.md');
  writeFileSync(vk, voiceKnowledge(form, plan));
  out.voice_knowledge_file = vk;
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}
