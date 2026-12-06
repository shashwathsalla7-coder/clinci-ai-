// Clinic onboarding form (2026-11-27). Plain JS. Answers are saved in this browser as you type and sent to the
// server only when the clinic presses "Send". The private link (?k=...) is the only key.
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const K = new URLSearchParams(location.search).get('k') || '';
  const STORE = 'onboard:' + K.slice(0, 12);
  const DAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
  const blankDoc = () => ({ spoken: '', full: '', pronounce: '', specialty: '', languages: '', slot: '', fee_new: '', fee_follow: '', follow_days: '', mobile: '', hours: {} });
  let F = { clinic: {}, doctors: [blankDoc()], hours: {}, services: [{}, {}, {}], rules: {}, whatsapp: { followup: 'default', feedback: true, style: 'professional' },
    voice: { name: 'Priya', languages: ['Telugu', 'English'] }, emergency: {}, faq: { custom: [{}, {}, {}] }, logins: [{ role: 'Owner' }, { role: 'Reception' }],
    privacy: {}, agree: {}, signoff: {} };
  let step = 0;
  const get = (p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), F);
  const set = (p, v) => { const ks = p.split('.'); let o = F; ks.slice(0, -1).forEach((k) => { o[k] ??= {}; o = o[k]; }); o[ks.at(-1)] = v; save(); };
  let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(F)); $('#saved').textContent = 'Saved on this device'; } catch { /* private mode */ } }, 300); };

  // ---------- field builders
  const field = (p, label, o = {}) => {
    const v = get(p) ?? '', id = 'f_' + p.replace(/\W/g, '_');
    const input = o.type === 'textarea' ? `<textarea id="${id}" data-p="${p}" placeholder="${esc(o.ph || '')}">${esc(v)}</textarea>`
      : `<input id="${id}" data-p="${p}" type="${o.type || 'text'}" value="${esc(v)}" placeholder="${esc(o.ph || '')}" ${o.type === 'tel' ? 'inputmode="tel"' : ''}>`;
    return `<div class="f ${o.req ? 'req' : ''}" data-req="${o.req ? p : ''}"><label for="${id}">${label}</label>${o.hint ? `<span class="hint">${o.hint}</span>` : ''}${input}</div>`;
  };
  const radios = (p, label, opts, hint) => `<div class="f"><label>${label}</label>${hint ? `<span class="hint">${hint}</span>` : ''}<div class="opts">${opts.map(([val, t]) =>
    `<label><input type="radio" name="${p}" data-p="${p}" value="${val}" ${String(get(p)) === String(val) ? 'checked' : ''}> ${t}</label>`).join('')}</div></div>`;
  const checks = (p, label, opts) => `<div class="f"><label>${label}</label><div class="opts">${opts.map((t) =>
    `<label><input type="checkbox" data-list="${p}" value="${t}" ${(get(p) || []).includes(t) ? 'checked' : ''}> ${t}</label>`).join('')}</div></div>`;
  const hours = (p) => `<div class="hours">${DAYS.map(([k, n]) => `<span>${n}</span><input data-p="${p}.${k}" value="${esc(get(p + '.' + k) || '')}" placeholder="9:00 AM - 1:00 PM, 4:00 PM - 8:00 PM  or  Closed">`).join('')}</div>`;
  const agree = (k, text) => `<label><input type="checkbox" data-agree="${k}" ${F.agree[k] ? 'checked' : ''}> ${text}</label>`;

  // ---------- the steps
  const STEPS = [
    ['Clinic', () => `<h2>1. Clinic details</h2><p class="lead">How patients know your clinic.</p>
      ${field('clinic.name', 'Clinic name', { req: 1, hint: 'Exactly as patients should hear it.' })}
      ${field('clinic.pronounce', 'How should the AI pronounce it?', { ph: 'e.g. Ruh-vee Raam Clinic' })}
      ${field('clinic.address', 'Full address with PIN', { type: 'textarea', req: 1 })}
      ${field('clinic.landmark', 'Landmark', { ph: 'e.g. Opposite ABC Mall' })}
      ${field('clinic.maps', 'Google Maps link', { type: 'url', ph: 'https://maps.app.goo.gl/...' })}
      ${field('clinic.phone', 'Clinic phone number shown to patients', { type: 'tel', req: 1 })}
      ${field('clinic.email', 'Clinic email', { type: 'email' })}
      ${field('clinic.website', 'Website (if any)', { type: 'url' })}
      ${field('clinic.review_link', 'Google review link', { type: 'url', hint: 'Sent to patients 2 days after their visit to ask for a review.' })}
      ${field('clinic.type', 'Clinic type / specialty', { ph: 'e.g. General medicine, Dental, Paediatrics' })}`],
    ['Doctors', () => `<h2>2. Doctors</h2><p class="lead">One block per doctor. We create each doctor's booking calendar from these timings, so please be exact.</p>
      ${F.doctors.map((d, i) => `<div class="group"><h3>Doctor ${i + 1}${i ? `<button class="btn small" data-deldoc="${i}">Remove</button>` : ''}</h3>
        ${field(`doctors.${i}.spoken`, 'Name as the AI says it', { req: i === 0, ph: 'e.g. Dr Ravi' })}
        ${field(`doctors.${i}.full`, 'Full name and qualifications', { ph: 'e.g. Dr Ravi Kumar, MBBS, MD' })}
        ${field(`doctors.${i}.pronounce`, 'Pronunciation (if tricky)')}
        ${field(`doctors.${i}.specialty`, 'Specialty')}
        ${field(`doctors.${i}.languages`, 'Languages the doctor speaks', { ph: 'Telugu, English, Hindi' })}
        ${field(`doctors.${i}.slot`, 'Length of one appointment', { ph: 'e.g. 15 min' })}
        <div class="row2"><div>${field(`doctors.${i}.fee_new`, 'New patient fee (Rs)', { type: 'number' })}</div><div>${field(`doctors.${i}.fee_follow`, 'Follow-up fee (Rs)', { type: 'number' })}</div></div>
        ${field(`doctors.${i}.follow_days`, 'Follow-up fee valid for', { ph: 'e.g. 7 days' })}
        ${field(`doctors.${i}.mobile`, "Doctor's mobile", { type: 'tel', hint: 'For their dashboard login and alerts only. Never given to patients.' })}
        <div class="f"><label>This doctor's timings (only if different from the clinic's)</label>${hours(`doctors.${i}.hours`)}</div></div>`).join('')}
      ${F.doctors.length < 6 ? '<button class="btn" id="adddoc">+ Add another doctor</button>' : ''}`],
    ['Timings', () => `<h2>3. Timings and holidays</h2><p class="lead">Write "Closed" for days off.</p>
      <div class="f req" data-req="hours"><label>Clinic timings</label>${hours('hours')}</div>
      ${field('holidays', 'Holidays and closures known in advance', { type: 'textarea' })}
      ${field('advance_days', 'How far ahead can patients book?', { ph: 'e.g. 30 days' })}
      ${field('sameday_cutoff', 'Latest time for a same-day booking', { ph: 'e.g. up to 1 hour before closing' })}
      <div class="built"><b>Already built in:</b> if a doctor must leave suddenly or is running late, reception presses one button on the dashboard. Patients get a WhatsApp, and the AI tells callers the same news.</div>`],
    ['Fees', () => `<h2>4. Services, fees and payment</h2><p class="lead">The AI only quotes fees you write here.</p>
      <div class="f"><label>Services</label><span class="hint">Name, fee in Rs, notes (time, preparation, booking needed?)</span>
        ${F.services.map((s, i) => `<div class="row3"><input data-p="services.${i}.name" value="${esc(s.name || '')}" placeholder="Service"><input data-p="services.${i}.fee" value="${esc(s.fee || '')}" placeholder="Fee" inputmode="numeric"><input data-p="services.${i}.notes" value="${esc(s.notes || '')}" placeholder="Notes"></div>`).join('')}
        <button class="btn small" id="addsvc">+ Add a service</button></div>
      ${field('not_offered', 'Services you do NOT offer', { hint: 'So the AI can say no politely.', ph: 'e.g. no X-ray, no surgery' })}
      ${field('payment', 'Payment methods', { ph: 'Cash, UPI, Card' })}
      ${field('insurance', 'Insurance or cashless accepted? Which companies?')}
      ${field('tele', 'Video or phone consultation? Fee and how it works')}`],
    ['Rules', () => `<h2>5. Appointment rules</h2>
      ${field('rules.walkin', 'Walk-ins allowed without booking?', { ph: 'e.g. Yes, but booked patients go first' })}
      ${field('rules.arrive', 'How early should patients arrive, and why?', { ph: 'e.g. 10 min, for registration and BP check' })}
      ${field('rules.bring', 'What patients should bring', { ph: 'e.g. old prescriptions, reports, ID' })}
      ${field('rules.late', 'Late arrival: grace time and what happens after')}
      ${field('rules.cancel', 'Cancellation: how much notice you would like')}
      ${field('rules.noshow', 'No-show rule (if any)')}
      ${field('rules.family', 'Can a family member book for a child or parent?')}
      ${field('rules.children', 'Children: must a parent or guardian come?')}
      <div class="built"><b>Already built in, tick to agree:</b>
        ${agree('live_calendar', 'The AI only offers free times from the live calendar, and only says "booked" after the calendar confirms it.')}
        ${agree('no_double', 'Double booking is impossible.')}
        ${agree('phone_id', 'Patients are recognised by the number they call or message from. No date of birth or ID is asked on the phone.')}
        ${agree('own_booking', 'A booking can only be changed from the number it was made with. Someone else must call from their own number.')}
        ${agree('consent', 'Patients are asked "Can we send the details on WhatsApp?" before any WhatsApp (required by law).')}</div>`],
    ['WhatsApp', () => `<h2>6. WhatsApp</h2>
      ${field('whatsapp.number', "Number for the clinic's official WhatsApp", { type: 'tel', req: 1, hint: 'A number not used in the normal WhatsApp app. We register it for you.' })}
      ${field('whatsapp.display_name', 'Name patients see on WhatsApp', { ph: 'usually the clinic name' })}
      ${field('whatsapp.meta_owner', "Who owns the clinic's Facebook / Meta business account? (name, email)")}
      ${radios('whatsapp.style', 'Message style', [['professional', 'Professional (Dear Ravi, ...)'], ['friendly', 'Friendly (Hello Ravi 👋 ...)']])}
      ${field('whatsapp.staff_numbers', 'Staff WhatsApp numbers for alerts', { req: 1, hint: 'Who gets an instant message when a patient needs a person or writes an emergency word. Separate with commas.' })}
      ${radios('whatsapp.followup', 'Follow-up message after the visit', [['default', 'Yes, 2 hours after'], ['hours', 'Yes, after a different time'], ['no', 'No']])}
      ${get('whatsapp.followup') === 'hours' ? field('whatsapp.followup_hours', 'After how many hours?', { type: 'number' }) : ''}
      ${radios('whatsapp.feedback', 'Ask for feedback and a Google review 2 days after the visit?', [['true', 'Yes'], ['false', 'No']])}
      <div class="built"><b>Already built in:</b> booking confirmation, reminders 1 day and 2 hours before, Confirm / Move / Cancel buttons, doctor-late and doctor-away notices, missed-appointment message, STOP to unsubscribe. No messages between 9 PM and 8 AM except urgent ones.</div>`],
    ['Phone AI', () => `<h2>7. AI phone receptionist</h2>
      ${field('voice.name', 'Receptionist name', { ph: 'Priya' })}
      ${field('voice.greeting', 'Greeting', { type: 'textarea', ph: 'Namaskaram, {clinic}, Priya maatladutunnanu. Ela help cheyyagalanu?' })}
      ${checks('voice.languages', 'Languages to support', ['Telugu', 'English', 'Hindi', 'Tamil', 'Kannada', 'Urdu'])}
      ${radios('voice.forward_mode', 'When should calls go to the AI?', [['all', 'All calls'], ['busy', 'When busy or not answered'], ['after_hours', 'Only after clinic hours']])}
      ${field('voice.forward_number', 'Clinic number that will forward to the AI', { type: 'tel' })}
      ${field('voice.transfer', 'Number to transfer to when a caller asks for a person, and the hours it is answered')}
      ${field('voice.never_say', 'Words or topics the AI must never use')}
      <div class="built"><b>Already built in:</b> times are said in English ("9:30 AM"); the AI follows the caller's language; it never gives medical advice, never reads reports, never changes medicines; every call is saved with a transcript on your dashboard.</div>`],
    ['Safety', () => `<h2>8. Emergency and safety</h2>
      <div class="built"><b>Already built in, tick to agree:</b>
        ${agree('emergency', 'Emergency words (chest pain, cannot breathe, fainting, heavy bleeding, accident, poison, self-harm and more, in Telugu, Hindi and English) stop booking at once; the patient is told to call 108 (ambulance) or 112 and go to the nearest emergency hospital.')}
        ${agree('alert', 'Clinic staff get an instant WhatsApp alert, even at night, and it shows in red on the dashboard.')}
        ${agree('no_diagnosis', 'The AI never diagnoses, never says "it is nothing serious", and never suggests medicines.')}</div>
      ${field('emergency.hospital', 'Nearest emergency hospital: name')}
      ${field('emergency.hospital_contact', 'Its address and phone')}
      ${field('emergency.handles', 'Does your clinic handle any emergencies itself? Which?')}`],
    ['FAQs', () => `<h2>9. Questions patients often ask</h2><p class="lead">Short answers in your own words. The AI answers only from these; anything else goes to your team.</p>
      ${field('faq.parking', 'Is there parking? Two-wheeler / car?')}
      ${field('faq.floor', 'Which floor? Is there a lift / wheelchair access?')}
      ${field('faq.pharmacy', 'Do you have a pharmacy? Timings?')}
      ${field('faq.labs', 'Where should patients do blood tests / scans? Home collection?')}
      ${field('faq.reports', 'How do patients get their reports, and how long do they take?')}
      ${field('faq.certificate', 'Can patients get a medical / sick-leave certificate?')}
      ${field('faq.refill', 'Can a prescription be renewed without a visit?')}
      ${field('faq.waiting', 'Usual waiting time')}
      ${(F.faq.custom || []).map((x, i) => `<div class="row2"><input data-p="faq.custom.${i}.q" value="${esc(x.q || '')}" placeholder="Your own question ${i + 1}"><input data-p="faq.custom.${i}.a" value="${esc(x.a || '')}" placeholder="Answer"></div>`).join('')}`],
    ['Logins', () => `<h2>10. Dashboard logins and privacy</h2><p class="lead">Each person gets their own login. Only the owner sees money. Doctors see the full calendar and can mark themselves late or away.</p>
      ${F.logins.map((l, i) => `<div class="row3"><input data-p="logins.${i}.name" value="${esc(l.name || '')}" placeholder="Name"><select data-p="logins.${i}.role" style="padding:9px 11px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink);font:15px Figtree,sans-serif">${['Owner', 'Reception', 'Doctor'].map((r) => `<option ${l.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select><input data-p="logins.${i}.mobile" value="${esc(l.mobile || '')}" placeholder="Mobile" inputmode="tel"></div>`).join('')}
      <button class="btn small" id="addlogin">+ Add a person</button>
      <div style="height:16px"></div>
      ${field('privacy.grievance_name', "Grievance contact for patients' privacy questions (name)", { hint: "Required by India's DPDP Act. Shown in your privacy notice." })}
      ${field('privacy.grievance_contact', 'Their email and phone')}`],
    ['Send', () => {
      const miss = missing();
      return `<h2>11. Check and send</h2>
      ${miss.length ? `<div class="note bad"><b>Please fill in:</b> ${miss.map((m) => esc(m[1])).join(', ')}.</div>` : '<div class="note good">Everything needed is filled in.</div>'}
      <dl class="review">
        <dt>Clinic</dt><dd>${esc(F.clinic.name || '-')}, ${esc(F.clinic.phone || '-')}</dd>
        <dt>Doctors</dt><dd>${esc(F.doctors.filter((d) => d.spoken).map((d) => d.spoken + (d.fee_new ? ' (Rs ' + d.fee_new + ')' : '')).join(', ') || '-')}</dd>
        <dt>Timings</dt><dd>${esc(DAYS.map(([k, n]) => n.slice(0, 3) + ': ' + (F.hours[k] || '-')).join('\n'))}</dd>
        <dt>WhatsApp number</dt><dd>${esc(F.whatsapp.number || '-')}</dd>
        <dt>Receptionist</dt><dd>${esc(F.voice.name || 'Priya')} · ${esc((F.voice.languages || []).join(', ') || '-')}</dd>
      </dl>
      ${field('signoff.name', 'Your name (clinic owner)', { req: 1 })}
      <div class="built">${agree('confirm', 'I confirm these details are correct, and I agree to the built-in rules.')}</div>
      <button class="btn primary" id="send" ${miss.length ? 'disabled' : ''}>Send to set up my clinic</button><div id="sendmsg" style="margin-top:12px"></div>`;
    }],
  ];
  const REQUIRED = [['clinic.name', 'clinic name'], ['clinic.address', 'address'], ['clinic.phone', 'clinic phone'], ['doctors.0.spoken', 'doctor 1 name'],
    ['hours', 'clinic timings'], ['whatsapp.number', 'WhatsApp number'], ['whatsapp.staff_numbers', 'staff alert numbers'], ['signoff.name', 'your name'], ['agree.confirm', 'the confirmation tick']];
  const filled = (p) => p === 'hours' ? DAYS.some(([k]) => String(F.hours[k] || '').trim()) : String(get(p) ?? '').trim() !== '' && get(p) !== false;
  const missing = () => REQUIRED.filter(([p]) => !filled(p));

  // ---------- render + events
  function render() {
    $('#app').innerHTML = `<div class="steps">${STEPS.map(([n], i) => `<button data-step="${i}" ${i === step ? 'aria-current="step"' : ''}>${i + 1}. ${n}</button>`).join('')}</div>
      <div class="card">${STEPS[step][1]()}</div>`;
    $('#nav').hidden = false; $('#back').disabled = step === 0; $('#next').hidden = step === STEPS.length - 1;
    window.scrollTo({ top: 0 });
  }
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.p) set(t.dataset.p, t.type === 'radio' ? (t.value === 'true' ? true : t.value === 'false' ? false : t.value) : t.value);
    if (t.dataset.list) { const cur = new Set(get(t.dataset.list) || []); t.checked ? cur.add(t.value) : cur.delete(t.value); set(t.dataset.list, [...cur]); }
    if (t.dataset.agree) { F.agree[t.dataset.agree] = t.checked; save(); if (t.dataset.agree === 'confirm') render(); }
    if (t.name === 'whatsapp.followup') render();
    const f = t.closest('.f'); if (f) f.classList.remove('err');
  });
  document.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT' && e.target.dataset.p) set(e.target.dataset.p, e.target.value); });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.step) { step = Number(b.dataset.step); return render(); }
    if (b.id === 'next') { step = Math.min(STEPS.length - 1, step + 1); return render(); }
    if (b.id === 'back') { step = Math.max(0, step - 1); return render(); }
    if (b.id === 'adddoc') { F.doctors.push(blankDoc()); save(); return render(); }
    if (b.dataset.deldoc) { F.doctors.splice(Number(b.dataset.deldoc), 1); save(); return render(); }
    if (b.id === 'addsvc') { F.services.push({}); save(); return render(); }
    if (b.id === 'addlogin') { F.logins.push({ role: 'Reception' }); save(); return render(); }
    if (b.id === 'send') {
      b.disabled = true; b.textContent = 'Sending…';
      const r = await fetch('/api/onboard/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ k: K, form: F }) })
        .then((x) => x.json()).catch(() => ({ ok: false, error: 'Could not reach the server. Your answers are saved on this device; try again.' }));
      if (r.ok) { $('#app').innerHTML = `<div class="card"><h2>Thank you!</h2><p class="lead">We received your clinic's details and will set everything up. We will call you to plan a test day. You can open this link again to correct anything until your clinic is set up.</p></div>`; $('#nav').hidden = true; }
      else { $('#sendmsg').innerHTML = `<div class="note bad">${esc(r.error || 'Could not send.')}</div>`; b.disabled = false; b.textContent = 'Send to set up my clinic'; }
    }
  });

  // ---------- start
  (async () => {
    if (!K) { $('#app').innerHTML = '<div class="card"><h2>Link needed</h2><p class="lead">Please open the onboarding link you received.</p></div>'; return; }
    const r = await fetch('/api/onboard/check?k=' + encodeURIComponent(K)).then((x) => x.json()).catch(() => ({ ok: false, error: 'Could not reach the server.' }));
    if (!r.ok) { $('#app').innerHTML = `<div class="card"><h2>Link not valid</h2><p class="lead">${esc(r.error)}</p></div>`; return; }
    if (r.already === 'applied') { $('#app').innerHTML = '<div class="card"><h2>Your clinic is set up</h2><p class="lead">Please contact us for any changes.</p></div>'; return; }
    let local = null; try { local = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { /* none */ }
    if (local) F = { ...F, ...local }; else if (r.saved_form) F = { ...F, ...r.saved_form };
    $('#who').textContent = `Onboarding for ${r.label}. Your answers are saved on this device as you type; press "Send" at the end.`;
    render();
  })();
})();
