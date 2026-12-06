// Clinic Front Desk v2 (2026-11-25). Plain JS, no libraries. Every value from the server is escaped before display.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
const S = { me: null, view: store.get('view', 'today'), days: Number(store.get('days', 7)), doctor: store.get('doctor', 'all'), weekStart: null, cache: {} };
const api = async (p, opt) => {
  const r = await fetch(p, opt);
  if (r.status === 401) { location.reload(); throw new Error('signed out'); }
  const j = await r.json().catch(() => ({}));
  return { ...j, _ok: r.ok, _status: r.status };
};
const post = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// ---- clinic look (2026-11-25): each clinic sets its own name, logo and colour (owner, Settings → Clinic look)
const initials = (s) => String(s || '').replace(/^(dr\.?|doctor)\s+/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '+';
const hexLum = (h) => { const [r, g, b] = [1, 3, 5].map((i) => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const clinicName = () => (S.brand?.name || S.dbName || 'Clinic');
function applyBrand(b) {
  S.brand = b;
  const root = document.documentElement.style, a = /^#[0-9a-f]{6}$/i.test(b.accent || '') ? b.accent : '#0e7c74';
  root.setProperty('--brand-base', a);
  root.setProperty('--brand-ink-base', hexLum(a) > 0.36 ? '#0b1412' : '#ffffff');
  document.title = clinicName() + ' front desk';
  const fav = b.logo || 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="${a}"/><text x="32" y="41" font-family="Arial" font-size="26" font-weight="700" text-anchor="middle" fill="${hexLum(a) > 0.36 ? '#0b1412' : '#fff'}">${esc(initials(clinicName()))}</text></svg>`);
  let l = document.querySelector('link[rel="icon"]'); if (!l) { l = document.createElement('link'); l.rel = 'icon'; document.head.appendChild(l); } l.href = fav;
  if (!store.get('theme', '') && b.theme !== 'auto') document.documentElement.dataset.theme = b.theme;
  const m = $('#clinicMark'); if (m) m.innerHTML = brandMark();
}
const brandMark = () => `${S.brand?.logo ? `<img class="mark" src="${esc(S.brand.logo)}" alt="">` : `<span class="mark">${esc(initials(clinicName()))}</span>`}
  <span class="clinic-t"><b>${esc(clinicName())}</b><span>${esc(S.brand?.tagline || 'Front desk')}</span></span>`;

// ---- privacy mode: hide patient names and numbers when the waiting room can see the screen
S.privacy = store.get('privacy', '') === '1';
const P = (name) => (S.privacy && name ? `<span class="pn" title="Name hidden">${esc(initials(name))}</span>` : esc(name || ''));
const PH = (phone) => (S.privacy && phone ? '••••• ' + esc(String(phone).slice(-4)) : esc(phone || ''));
// 2026-12-01 (audit #24): free text (call summaries, transcripts, patient messages) in Privacy mode: the patient's own
// name words, any word before a respect word (garu / ji, also in Telugu and Hindi script), phone numbers and emails are hidden.
const reEsc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PT = (text, ...names) => {
  let t = String(text || '');
  if (!S.privacy || !t) return esc(t);
  const words = names.flatMap((n) => String(n || '').replace(/^(dr\.?|doctor)\s+/i, '').split(/\s+/))
    .filter((w) => w.length >= 3 && !/^(new|caller|unknown|patient|deleted)$/i.test(w));
  for (const w of words) t = t.replace(new RegExp('(^|[^\\p{L}])' + reEsc(w) + '(?=[^\\p{L}]|$)', 'giu'), '$1••');
  const notNames = /^(हाँ|हां|हा|haan|han|ha|sare|ok|okay|thank|thanks|అవును|సరే|अच्छा|ठीक|doctor|dr)$/i;   // "हाँ जी" = "yes ji", not a name
  t = t.replace(/([^\s,.!?:;"']+)(\s+)(garu|gaaru|ji|గారు|గారూ|जी)(?=[\s,.!?:;]|$)/giu, (m, w, sp, r) => (notNames.test(w) ? m : '••' + sp + r));
  t = t.replace(/(patient,?\s+)[A-Z][a-z]+(\s+[A-Z][a-z]+)?(?=,)/g, '$1••');
  t = t.replace(/\+?\d[\d\s-]{8,}\d/g, '•••••').replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, '•••@•••');
  return esc(t);
};
const toast = (t) => { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 3200); };
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const dayName = (d, o = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-IN', { ...o, timeZone: 'UTC' });
const mins = (hm) => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const dur = (s) => (s == null ? '—' : s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's');
const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
const isStaff = () => ['owner', 'reception'].includes(S.me.role);
const canAct = () => isStaff() || (S.me.role === 'doctor' && !!S.me.doctor_key);

const ICON = {
  today: '<path d="M3 12h4l3 8 4-16 3 8h4"/>', calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
  calls: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
  messages: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 21l1.9-5.4A8 8 0 1 1 21 12z"/>', alerts: '<path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  business: '<path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/>', team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4-6"/>',
  privacy: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>', plus: '<path d="M12 5v14M5 12h14"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8 14.5a5 5 0 0 0 8 0M9 9.5h.01M15 9.5h.01"/>', meh: '<circle cx="12" cy="12" r="9"/><path d="M8.5 15h7M9 9.5h.01M15 9.5h.01"/>',
  frown: '<circle cx="12" cy="12" r="9"/><path d="M8 16.5a5 5 0 0 1 8 0M9 9.5h.01M15 9.5h.01"/>', check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  hourglass: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9"/>', bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', eyeoff: '<path d="M3 3l18 18M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3 3.9M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>', steth: '<path d="M6 3v6a5 5 0 0 0 10 0V3M11 14v2a5 5 0 0 0 10 0v-2"/><circle cx="21" cy="12" r="2"/>',
  onboard: '<path d="M12 5v14M5 12h14"/><rect x="3" y="3" width="18" height="18" rx="4"/>',
  away: '<path d="M10 17l5-5-5-5M15 12H3M21 3v18"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>', moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k] || ''}</svg>`;
const OUTCOME = { booked: ['Booked', 'mint'], cancelled: ['Cancelled', 'saffron'], rescheduled: ['Moved', 'sky'], enquiry: ['Question', ''], transferred: ['To staff', 'sky'], emergency: ['Emergency', 'coral'], none: ['No answer', ''] };
const SENT = { Positive: ['Positive', 'mint'], Neutral: ['Neutral', ''], Negative: ['Negative', 'coral'] };
const STATUS = { confirmed: ['Booked', 'sky'], completed: ['Done', 'mint'], no_show: ['Did not come', 'coral'], cancelled: ['Cancelled', ''] };
const MSGTYPE = { appointment_confirmation: 'Booking confirmed', appointment_reminder_24h: '24-hour reminder', appointment_reminder_2h: '2-hour reminder', reminder_24h: '24-hour reminder', reminder_2h: '2-hour reminder',
  appointment_cancelled: 'Cancelled notice', appointment_rescheduled: 'Moved notice', post_visit_followup: 'After-visit message', feedback_request: 'Feedback request', followup_reminder: 'Follow-up reminder',
  followup_last_call: 'Follow-up last call', service_reply: 'Reply to patient', staff_patient_needs_help: 'Staff alert', staff_call_list: 'Staff call list',
  doctor_unavailable: 'Doctor away notice', doctor_running_late: 'Doctor late notice', clinic_closed: 'Clinic closed notice', appointment_missed: 'Missed appointment' };
const tag = (pair, fallback) => { const [t, c] = pair || [fallback || '—', '']; return `<span class="tag ${c}">${esc(t)}</span>`; };

// ---- charts (plain HTML/CSS: readable, themed, with the numbers always written next to the bars)
const hbars = (rows) => { const max = Math.max(1, ...rows.map((r) => r.n));
  return '<div class="hb">' + rows.map((r) => `<div class="hb-row"><span>${esc(r.label)}</span><div class="hb-track"><i style="width:${(r.n / max) * 100}%;background:var(--${r.color || 'sky'})"></i></div><b class="num">${r.n}</b></div>`).join('') + '</div>'; };
const stack = (parts) => { const tot = parts.reduce((a, p) => a + p.n, 0) || 1;
  return `<div class="stack" role="img" aria-label="${esc(parts.map((p) => p.label + ' ' + p.n).join(', '))}">${parts.filter((p) => p.n).map((p) => `<i style="width:${(p.n / tot) * 100}%;background:var(--${p.color})" title="${esc(p.label)}: ${p.n}"></i>`).join('')}</div>
    <div class="legend" style="margin-top:10px">${parts.map((p) => `<span><i style="background:var(--${p.color})"></i>${esc(p.label)} <b class="num">${p.n}</b></span>`).join('')}</div>`; };
const colBars = (rows, keys, labelOf) => { const max = Math.max(1, ...rows.map((r) => keys.reduce((a, k) => a + (r[k.key] || 0), 0)));
  return `<div class="cbars">${rows.map((r) => `<div class="cb" data-tip="${esc(labelOf(r) + ': ' + keys.map((k) => k.label + ' ' + (r[k.key] || 0)).join(', '))}">${keys.map((k) => `<i style="height:${((r[k.key] || 0) / max) * 100}%;background:var(--${k.color})"></i>`).join('')}</div>`).join('')}</div>
    <div class="cb-axis"><span>${esc(labelOf(rows[0] || {}))}</span><span>${esc(labelOf(rows[rows.length - 1] || {}))}</span></div>
    ${keys.length > 1 ? `<div class="legend" style="margin-top:8px">${keys.map((k) => `<span><i style="background:var(--${k.color})"></i>${esc(k.label)}</span>`).join('')}</div>` : ''}`; };

// ---- pictures: donut rings, a gauge and icon tiles (SVG, themed; numbers always written in the legend)
const ring = (parts, big, small) => { const tot = parts.reduce((a, p) => a + p.n, 0), r = 52, C = 2 * Math.PI * r; let off = 0;
  const segs = parts.filter((p) => p.n).map((p) => { const len = (p.n / tot) * C, gap = parts.filter((x) => x.n).length > 1 ? 3 : 0;
    const s = `<circle r="${r}" cx="66" cy="66" fill="none" stroke="var(--${p.color})" stroke-width="18" stroke-linecap="butt" stroke-dasharray="${Math.max(0.1, len - gap)} ${C}" stroke-dashoffset="${-off}" transform="rotate(-90 66 66)"><title>${esc(p.label)}: ${p.n}</title></circle>`; off += len; return s; }).join('');
  return `<div class="ring"><svg viewBox="0 0 132 132" role="img" aria-label="${esc(parts.map((p) => p.label + ' ' + p.n).join(', '))}">
      <circle r="${r}" cx="66" cy="66" fill="none" stroke="var(--grey-soft)" stroke-width="18"/>${segs}
      <text x="66" y="68" class="ring-big">${esc(big)}</text><text x="66" y="88" class="ring-small">${esc(small)}</text></svg>
    <div class="ring-legend">${parts.map((p) => `<div><i style="background:var(--${p.color})"></i><span>${esc(p.label)}</span><b class="num">${p.n}</b><em>${tot ? Math.round((p.n / tot) * 100) + '%' : ''}</em></div>`).join('')}</div></div>`; };
const gauge = (pct, color, big, small) => { const p = Math.max(0, Math.min(100, pct)), L = Math.PI * 54;
  return `<svg class="gauge" viewBox="0 0 132 80" role="img" aria-label="${esc(big + ' ' + small)}"><path d="M12 72a54 54 0 0 1 108 0" fill="none" stroke="var(--grey-soft)" stroke-width="14" stroke-linecap="round"/>
    <path d="M12 72a54 54 0 0 1 108 0" fill="none" stroke="var(--${color})" stroke-width="14" stroke-linecap="round" stroke-dasharray="${(p / 100) * L} ${L}"/>
    <text x="66" y="62" class="ring-big">${esc(big)}</text><text x="66" y="78" class="ring-small">${esc(small)}</text></svg>`; };
const tile = (ico, color, label, big, sub, cls = '') => `<div class="${cls}"><span class="ico" style="--c:var(--${color})">${icon(ico)}</span><small>${esc(label)}</small><b>${big}</b><i>${sub}</i></div>`;
const FACE = { Positive: ['smile', 'mint'], Neutral: ['meh', 'ink-3'], Negative: ['frown', 'coral'] };
const face = (s) => { const [k, c] = FACE[s] || ['meh', 'ink-3']; return `<span class="face" style="--c:var(--${c})" title="${esc(s || 'Unknown')}">${icon(k)}</span>`; };

// ---- live: every view refreshes itself every 20 seconds while the page is open (not while a window is open on top)
let lastLoad = Date.now();
const markLoaded = () => { lastLoad = Date.now(); const l = $('#live'); if (l) l.classList.remove('stale'); };
setInterval(() => {
  const l = $('#live'); if (!l || !S.me) return;
  const sec = Math.round((Date.now() - lastLoad) / 1000);
  l.querySelector('span').textContent = sec < 5 ? 'Live, just updated' : 'Live, updated ' + sec + 's ago';
  if (sec > 90) l.classList.add('stale');
}, 1000);
setInterval(() => { if (S.me && !document.hidden && !document.querySelector('dialog')) refresh(); }, 20000);

// ================= shell =================
function views() {
  const v = [['today', 'Today'], ['calendar', 'Calendar'], ['calls', 'Calls']];
  if (S.me.role !== 'doctor') v.push(['messages', 'Messages']);
  v.push(['alerts', 'Alerts']);
  if (S.me.role === 'owner') v.push(['business', 'Business'], ['team', 'Team']);
  if (isStaff()) v.push(['privacy', 'Privacy']);
  if (S.me.role === 'owner') v.push(['settings', 'Clinic look'], ['onboard', 'New clinics']);
  return v;
}
const PHONE_TABS = ['today', 'calendar', 'calls', 'alerts'];   // the rest sit under "More" on a phone
function moreSheet() {
  const rest = views().filter(([k]) => !PHONE_TABS.includes(k));
  const d = dialog('More', `<div class="more-list">${rest.map(([k, t]) => `<button class="btn" data-more="${k}">${icon(k)}<span>${t}</span></button>`).join('')}
    <button class="btn" data-more-act="theme">${icon('moon')}<span>Light or dark</span></button><button class="btn" data-more-act="out">${icon('away')}<span>Sign out (${esc(S.me.user)})</span></button></div>`);
  d.querySelectorAll('[data-more]').forEach((b) => { b.onclick = () => { d.close(); go(b.dataset.more); }; });
  d.querySelector('[data-more-act="theme"]').onclick = () => $('#themeBtn').click();
  d.querySelector('[data-more-act="out"]').onclick = () => $('#logoutBtn').click();
}
function shell() {
  const v = views();
  if (!v.some(([k]) => k === S.view)) S.view = 'today';
  const roleName = { owner: S.me.doctor_key ? 'Owner and doctor' : 'Owner', reception: 'Reception', doctor: 'Doctor', viewer: 'View only' }[S.me.role];
  $('#app').innerHTML = `<div class="shell">
    <aside class="side" aria-label="Sections">
      <div class="clinic" id="clinicMark">${brandMark()}</div>
      <nav class="nav">${v.map(([k, t]) => `<button data-view="${k}" class="${PHONE_TABS.includes(k) ? '' : 'not-phone'}">${icon(k)}<span>${t}</span>${k === 'alerts' ? '<span class="count" id="alertCount" hidden></span>' : ''}</button>`).join('')}
        <button class="phone-only" id="moreBtn" aria-label="More sections">${icon('more')}<span>More</span></button></nav>
      <div class="side-foot"><div class="who"><span class="avatar">${esc(initials(S.me.user))}</span><span><b>${esc(S.me.user)}</b>${esc(roleName)}</span></div>
        <div class="row"><button class="btn small" id="themeBtn" title="Light or dark" aria-label="Light or dark">${icon('moon')}</button><button class="btn small" id="logoutBtn">Sign out</button></div></div>
    </aside>
    <div class="main">
      <header class="top"><div class="top-in"><h1 id="title"></h1><span class="date" id="date"></span><span class="live" id="live"><i></i><span>Live</span></span>
        <div class="actions"><button class="btn icon-btn" id="privBtn" aria-pressed="${S.privacy}" title="Hide patient names (when patients can see the screen)" aria-label="Hide patient names">${icon(S.privacy ? 'eyeoff' : 'eye')}</button>
        ${isStaff() ? `<button class="btn primary" data-act="walkin">${icon('plus')}<span>Walk-in</span></button>` : ''}
        ${canAct() ? `<button class="btn warn" data-act="late">${icon('clock')}<span>Running late</span></button><button class="btn" data-act="away">${icon('away')}<span>${S.me.role === 'doctor' ? 'I have to leave' : 'Doctor away'}</span></button>` : ''}</div></div></header>
      <main class="content" id="view" aria-live="polite"></main>
    </div></div>`;
  $('.nav').onclick = (e) => { const b = e.target.closest('button[data-view]'); if (b) go(b.dataset.view); };
  $('.actions').onclick = (e) => { const b = e.target.closest('[data-act]'); if (!b) return; ({ walkin: walkIn, late: runningLate, away: doctorAway })[b.dataset.act](); };
  $('#moreBtn').onclick = moreSheet;
  $('#privBtn').onclick = (e) => { S.privacy = !S.privacy; store.set('privacy', S.privacy ? '1' : '0'); const b = e.currentTarget;
    b.setAttribute('aria-pressed', String(S.privacy)); b.innerHTML = icon(S.privacy ? 'eyeoff' : 'eye'); toast(S.privacy ? 'Patient names hidden' : 'Patient names shown'); refresh(); };
  $('#logoutBtn').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.reload(); };
  $('#themeBtn').onclick = () => { const dark = getComputedStyle(document.documentElement).colorScheme === 'dark'; const n = dark ? 'light' : 'dark'; document.documentElement.dataset.theme = n; store.set('theme', n); };
  $('#date').textContent = dayName(istToday(), { weekday: 'long', day: 'numeric', month: 'long' });
  go(S.view);
}
const VIEWS = () => ({ today: viewToday, calendar: viewCalendar, calls: viewCalls, messages: viewMessages, alerts: viewAlerts, business: viewBusiness, team: viewTeam, privacy: viewPrivacy, settings: viewSettings, onboard: viewOnboard });
function refresh() { if (['team', 'privacy', 'settings', 'onboard'].includes(S.view)) return; const y = window.scrollY; VIEWS()[S.view]().then(() => { markLoaded(); window.scrollTo(0, y); }).catch(() => {}); }
function go(v) {
  S.view = v; store.set('view', v);
  document.querySelectorAll('.nav button').forEach((b) => { if (b.dataset.view === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  const titles = { today: 'Today', calendar: 'Calendar', calls: 'Calls', messages: 'WhatsApp messages', alerts: 'Alerts and changes', business: 'Business', team: 'Team and logins', privacy: 'Privacy requests', settings: 'Clinic look', onboard: 'New clinics' };
  $('#title').textContent = titles[v];
  $('#view').innerHTML = '<div class="empty">Loading…</div>';
  $('#view').onclick = null;
  VIEWS()[v]().then(markLoaded).catch((e) => {
    if (e.message !== 'signed out') $('#view').innerHTML = `<div class="note bad">Could not load: ${esc(e.message)}. Is Docker (the database) running?</div>`;
  });
}
const periodSeg = (vals = [1, 7, 30, 90]) => `<div class="seg" role="group" aria-label="Period">${vals.map((d) => `<button data-days="${d}" aria-pressed="${S.days === d}">${d === 1 ? 'Today' : d + ' days'}</button>`).join('')}</div>`;
const bindPeriod = (root, rerun) => root.querySelectorAll('[data-days]').forEach((b) => { b.onclick = () => { S.days = Number(b.dataset.days); store.set('days', S.days); rerun(); }; });
const todayData = async () => (S.cache.today ||= await api('/api/v2/today'));

// ================= Today =================
async function viewToday() {
  const d = await api('/api/v2/today');
  S.cache.today = d;
  if (S.dbName !== d.clinic.clinic_name) { S.dbName = d.clinic.clinic_name; applyBrand(S.brand); }
  const k = d.kpi;
  const cnt = $('#alertCount'); if (cnt) { cnt.hidden = !k.emergencies_open; cnt.textContent = k.emergencies_open; }
  const left = d.appointments.filter((a) => a.status === 'confirmed' && mins(a.start_hm) >= mins(d.now)).length;
  const late = d.events.filter((e) => e.action === 'doctor_running_late');
  // the clinic-day rail: 8:00 → 20:00, widened to fit any appointment outside it
  let from = 8 * 60, to = 20 * 60;
  d.appointments.forEach((a) => { from = Math.min(from, Math.floor(mins(a.start_hm) / 60) * 60); to = Math.max(to, Math.ceil(mins(a.end_hm) / 60) * 60); });
  from = Math.max(from, 6 * 60); to = Math.min(to, 22 * 60);   // clinic hours only; anything outside sits at the edge
  const span = to - from, hours = []; for (let m = from; m < to; m += 60) hours.push(m);
  const pct = (m) => ((Math.min(Math.max(m, from), to - 15) - from) / span) * 100;
  const lane = (doc) => {
    const list = d.appointments.filter((a) => a.doctor_key === doc.doctor_key);
    return `<div class="rail-lane"><div class="rail-doc"><b>${esc(doc.display_name)}</b><span>${list.filter((a) => a.status !== 'cancelled').length} today, ${list.filter((a) => a.status === 'completed').length} done</span></div>
      <div class="rail-track" style="background-size:${100 / (span / 60)}% 100%">
      ${list.map((a) => `<button class="pill ${esc(a.status)}" data-appt="${a.appointment_id}" style="left:${pct(mins(a.start_hm))}%;width:max(34px, ${pct(mins(a.end_hm)) - pct(mins(a.start_hm))}%)"
         title="${esc(a.start_hm)}"><b>${P(a.first_name || 'Patient')}</b><span>${esc(a.start_hm)}${a.by_ai ? ' · AI' : ''}</span></button>`).join('')}
      </div></div>`;
  };
  const nowM = mins(d.now);
  const waiting = d.callbacks.slice(0, 5);
  // "Now and next" for each doctor: who is in the room, who is next, how many are still to come
  const hr = Math.floor(nowM / 60), hello = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const nn = (doc) => {
    const list = d.appointments.filter((a) => a.doctor_key === doc.doctor_key && a.status === 'confirmed').sort((a, b) => mins(a.start_hm) - mins(b.start_hm));
    const cur = list.find((a) => mins(a.start_hm) <= nowM && mins(a.end_hm) > nowM);
    const next = list.find((a) => mins(a.start_hm) > nowM);
    const rest = list.filter((a) => mins(a.start_hm) > nowM).length;
    const lateBy = late.filter((e) => !e.details?.doctor_key || e.details.doctor_key === doc.doctor_key).map((e) => e.details?.minutes)[0];
    const inM = next ? mins(next.start_hm) - nowM : null;
    return `<article class="nn" data-doc="${esc(doc.doctor_key)}">
      <header><span class="doc-av">${esc(initials(doc.display_name))}</span><div><b>${esc(doc.display_name)}</b>
        <span class="${cur ? 'st busy' : 'st free'}">${cur ? 'With a patient' : 'Free now'}</span>${lateBy ? `<span class="st late">${esc(lateBy)} min late</span>` : ''}</div></header>
      <div class="nn-row"><small>Now</small>${cur ? `<button class="nn-p" data-appt="${cur.appointment_id}"><b>${P(cur.patient || cur.first_name || 'Patient')}</b><span>${esc(cur.start_hm)} to ${esc(cur.end_hm)}</span></button>` : '<span class="nn-empty">No one booked right now</span>'}</div>
      <div class="nn-row"><small>Next</small>${next ? `<button class="nn-p" data-appt="${next.appointment_id}"><b>${P(next.patient || next.first_name || 'Patient')}</b><span>${esc(next.start_hm)}${inM != null ? ', in ' + (inM < 60 ? inM + ' min' : Math.floor(inM / 60) + ' h ' + (inM % 60 ? (inM % 60) + ' min' : '')) : ''}</span></button>` : '<span class="nn-empty">Nobody else booked today</span>'}</div>
      <footer>${rest} still to come today</footer></article>`;
  };
  $('#view').innerHTML = `
    <div class="hello"><div><h2>${hello}${S.me.user ? ', ' + esc(S.me.user) : ''}</h2><p>${k.appointments ? `${k.appointments} patients today, ${left} still to come.` : 'No patients booked today yet.'}${k.emergencies_open ? ` <b class="warn-t">${k.emergencies_open} emergency message${k.emergencies_open > 1 ? 's need' : ' needs'} a call.</b>` : ''}</p></div></div>
    <div class="nn-grid">${d.doctors.map(nn).join('')}</div>
    <div class="strip tiles">
      ${tile('calendar', 'sky', 'Appointments today', k.appointments, `${left} still to come`)}
      ${tile('calls', 'mint', 'Calls Priya answered', k.calls_today, `${k.booked_by_ai_today} booked`)}
      ${tile('hourglass', 'saffron-dot', 'Waiting for a call back', k.callbacks_open, 'patients', k.callbacks_open ? 'alert' : '')}
      ${tile('alerts', 'coral', 'Emergencies', k.emergencies_open, 'last 2 days', k.emergencies_open ? 'alert' : '')}
    </div>
    ${late.length ? `<div class="note warn">${late.map((e) => `Doctor running about ${esc(e.details?.minutes)} min late (told ${esc(e.details?.messages ?? 0)} patients at ${esc(e.at)}).`).join('<br>')}</div>` : ''}
    <section class="panel"><div class="panel-h"><h2>Clinic day</h2><div class="end"><span class="muted" style="font-size:13px">Tap a patient to mark the visit</span></div></div>
      <div class="panel-b rail"><div class="rail-inner">
        <div class="rail-hours" style="grid-template-columns:repeat(${hours.length},1fr)">${hours.map((m) => `<span>${String(m / 60).padStart(2, '0')}:00</span>`).join('')}</div>
        <div style="position:relative">${d.doctors.map(lane).join('') || '<div class="empty">No doctors set up.</div>'}
          ${nowM >= from && nowM <= to ? `<div class="now" data-t="${esc(d.now)}" style="left:calc(128px + (100% - 128px) * ${pct(nowM) / 100})"></div>` : ''}</div>
      </div>
      <div class="legend" style="margin-top:12px"><span><i style="background:var(--sky)"></i>Booked</span><span><i style="background:var(--mint)"></i>Done</span><span><i style="background:var(--coral)"></i>Did not come</span><span><i style="background:var(--ink-3)"></i>Cancelled</span></div></div></section>
    <div class="cols">
      <section class="panel"><div class="panel-h"><h2>Needs a person</h2>${d.callbacks.length > 5 ? `<div class="end"><span class="muted" style="font-size:13px">${d.callbacks.length - 5} more</span></div>` : ''}</div>
        <div class="panel-b list">${waiting.map((c) => `<div class="item"><span class="dot ${c.reason === 'emergency' ? 'coral' : 'saffron'}"></span>
          <div><div class="t">${P(c.patient)} ${c.reason === 'emergency' ? '<span class="tag coral">Emergency</span>' : ''}</div>
          <div class="s">waiting ${c.waiting_min < 60 ? c.waiting_min + ' min' : Math.round(c.waiting_min / 60) + ' h'}${c.text ? ' · ' + PT(c.text.slice(0, 60), c.patient, c.who) : ''}</div></div>
          <span style="display:flex;gap:6px">${c.phone ? `<a class="btn small" href="tel:+${esc(c.phone)}">Call</a>` : ''}${['owner', 'reception'].includes(S.me.role) ? `<button class="btn small ghost" data-done="${esc(c.id)}" title="Mark as handled">Done</button>` : ''}</span></div>`).join('') || '<div class="empty">Nobody is waiting.</div>'}</div></section>
      <section class="panel"><div class="panel-h"><h2>Latest calls</h2><div class="end"><button class="btn small ghost" data-goto="calls">See all</button></div></div>
        <div class="panel-b list">${d.calls.slice(0, 5).map((c) => `<div class="item" style="cursor:pointer" data-call="${c.call_id}">${face(c.sentiment)}
          <div><div class="t">${P(c.who)}</div><div class="s">${esc(c.at)} · ${dur(c.duration_s)}</div></div>
          ${tag(OUTCOME[c.outcome], c.outcome)}</div>`).join('') || '<div class="empty">No calls yet today.</div>'}</div></section>
    </div>
    <div class="cols even">
      <section class="panel"><div class="panel-h"><h2>Today so far</h2></div><div class="panel-b">
        ${k.appointments + k.cancelled ? ring([{ label: 'Done', n: k.done, color: 'mint' }, { label: 'Still to come', n: d.appointments.filter((a) => a.status === 'confirmed').length, color: 'sky' },
                 { label: 'Did not come', n: k.no_show, color: 'coral' }, { label: 'Cancelled', n: k.cancelled, color: 'ink-3' }], String(k.appointments), 'patients today') : '<div class="empty">No appointments today.</div>'}</div></section>
      <section class="panel"><div class="panel-h"><h2>Calls by hour</h2></div><div class="panel-b">
        ${d.calls_by_hour.some((x) => x.n) ? colBars(d.calls_by_hour, [{ key: 'n', label: 'Calls', color: 'sky' }], (r) => (r.h != null ? String(r.h).padStart(2, '0') + ':00' : '')) : '<div class="empty">No calls yet today.</div>'}</div></section>
    </div>`;
  $('#view').onclick = async (e) => {
    // 2026-12-01 (audit #6): "Done" on the Needs-a-person list closes that patient's request
    const dn = e.target.closest('[data-done]');
    if (dn) {
      dn.disabled = true;
      const r = await post('/api/escalation-done', { escalation_id: dn.dataset.done });
      if (r._ok && r.ok !== false) { toast('Marked as done.'); return go('today'); }
      dn.disabled = false; return toast(r.error || 'Could not mark it done. Try again.');
    }
    const p = e.target.closest('[data-appt]'); if (p) return apptDrawer(d.appointments.find((a) => String(a.appointment_id) === p.dataset.appt));
    const c = e.target.closest('[data-call]'); if (c && S.me.role !== 'viewer') return callDrawer(c.dataset.call);
    const g = e.target.closest('[data-goto]'); if (g) go(g.dataset.goto);
  };
}

// ================= Calendar =================
async function viewCalendar() {
  S.weekStart = S.weekStart || istToday();
  const doc = S.me.role === 'doctor' ? (S.docCal || S.me.doctor_key) : S.doctor;
  const [d, t] = await Promise.all([api(`/api/v2/calendar?days=7&start=${S.weekStart}&doctor=${encodeURIComponent(doc)}`), todayData()]);
  const cap = d.capacity;
  const days = [...Array(7)].map((_, i) => addDays(S.weekStart, i));
  const from = 8 * 60, to = 20 * 60, H = 56;
  const top = (hm) => ((Math.min(Math.max(mins(hm), from), to) - from) / 60) * H;
  $('#view').innerHTML = `
    ${S.me.role !== 'owner' ? '' : `<section class="panel"><div class="panel-h"><h2>Phone receptionist minutes</h2><p>How long Priya can keep answering at the current balance and the calls of the last two weeks.</p></div>
      <div class="panel-b">${cap.known ? `<div class="capacity">
        <div class="center">${gauge(Math.min(100, cap.minutes_left / 3), cap.days_left != null && cap.days_left < 5 ? 'coral' : 'mint', String(cap.minutes_left), 'minutes left')}</div>
        <div><small>About this many calls</small><b>${cap.calls_left}</b><small>at ${cap.avg_call_min} min a call</small></div>
        <div><small>Lasts about</small><b>${cap.days_left == null ? '—' : cap.days_left + ' days'}</b><small>${cap.calls_per_day} calls a day lately</small></div>
        <div><small>Last checked</small><b style="font-size:15px">${esc(new Date(cap.checked_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</b></div></div>
        ${cap.days_left != null && cap.days_left < 5 ? '<div class="note bad" style="margin-top:10px">Minutes are running out. Top up the voice balance so calls keep being answered.</div>' : ''}`
        : '<div class="note">Not connected yet. Once the voice service key is saved, this shows minutes left, calls left and days left.</div>'}</div></section>`}
    <section class="panel"><div class="panel-h"><h2>${esc(dayName(days[0], { day: 'numeric', month: 'long' }))} to ${esc(dayName(days[6], { day: 'numeric', month: 'long' }))}</h2>
      <div class="end">${true ? `<select id="calDoc" class="btn" aria-label="Doctor"><option value="all">All doctors</option>${(t.all_doctors || t.doctors).map((x) => `<option value="${esc(x.doctor_key)}" ${x.doctor_key === doc ? 'selected' : ''}>${esc(x.display_name)}</option>`).join('')}</select>` : ''}
        <button class="btn small" id="prevW" aria-label="Previous week">‹</button><button class="btn small" id="todayW">This week</button><button class="btn small" id="nextW" aria-label="Next week">›</button></div>
      <p>${d.appointments.filter((a) => a.status !== 'cancelled').length} appointments in these 7 days. Tap one for details.</p></div>
      <div class="panel-b scroll"><div class="week">
        <div class="head"></div>${days.map((x) => `<div class="head ${x === istToday() ? 'today' : ''}">${esc(dayName(x, { weekday: 'short' }))}<b>${esc(dayName(x, { day: 'numeric', month: 'short' }))}</b>
          <span class="muted">${d.appointments.filter((a) => a.day === x && a.status !== 'cancelled').length} booked</span></div>`).join('')}
        <div class="hours">${[...Array((to - from) / 60)].map((_, i) => `<div>${String(from / 60 + i).padStart(2, '0')}:00</div>`).join('')}</div>
        ${days.map((x) => `<div class="day" style="height:${((to - from) / 60) * H}px">${d.appointments.filter((a) => a.day === x).map((a) => `<div class="appt ${esc(a.status)}" data-appt="${a.appointment_id}" role="button" tabindex="0"
          style="top:${top(a.start_hm)}px;height:${Math.max(22, top(a.end_hm) - top(a.start_hm) - 2)}px" title="${esc(a.start_hm)}"><b>${esc(a.start_hm)}</b> ${P(a.patient || '')}${doc === 'all' ? ` <span class="muted">${esc(a.doctor || '')}</span>` : ''}</div>`).join('')}</div>`).join('')}
      </div></div></section>`;
  const cd = $('#calDoc'); if (cd) cd.onchange = () => { if (S.me.role === 'doctor') S.docCal = cd.value; else { S.doctor = cd.value; store.set('doctor', S.doctor); } viewCalendar(); };
  $('#prevW').onclick = () => { S.weekStart = addDays(S.weekStart, -7); viewCalendar(); };
  $('#nextW').onclick = () => { S.weekStart = addDays(S.weekStart, 7); viewCalendar(); };
  $('#todayW').onclick = () => { S.weekStart = istToday(); viewCalendar(); };
  $('#view').onclick = (e) => { const p = e.target.closest('[data-appt]'); if (p) apptDrawer(d.appointments.find((a) => String(a.appointment_id) === p.dataset.appt)); };
}

// ================= Calls =================
async function viewCalls() {
  const f = S.cache.callFilter || (S.cache.callFilter = { outcome: '', sentiment: '' });
  const d = await api(`/api/v2/calls?days=${S.days}&outcome=${f.outcome}&sentiment=${f.sentiment}`);
  const s = d.stats, tot = s.positive + s.neutral + s.negative || 1, max = Math.max(1, ...d.by_day.map((x) => x.calls));
  $('#view').innerHTML = `
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">${periodSeg()}
      <select id="fOut" class="btn" aria-label="Result"><option value="">All results</option>${Object.entries(OUTCOME).map(([k, [t]]) => `<option value="${k}" ${f.outcome === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <select id="fSent" class="btn" aria-label="Response"><option value="">All responses</option>${['Positive', 'Neutral', 'Negative'].map((x) => `<option ${f.sentiment === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
    <div class="strip tiles">
      ${tile('calls', 'sky', 'Calls', s.total, `${s.not_connected} not connected`)}
      ${S.me.role === 'owner' ? tile('clock', 'sky', 'Minutes used', Math.round(s.seconds / 6) / 10, s.cost_usd != null ? '≈ ' + inr(Math.round(s.cost_usd * 88)) : 'this period') : tile('messages', 'sky', 'Questions answered', s.enquiry, 'no booking needed')}
      ${tile('hourglass', 'sky', 'Average call', dur(s.avg_s), 'per call')}
      ${tile('check', 'mint', 'Booked by Priya', s.booked, `${s.booked_under_minute} in under 1 minute`, 'good')}
      ${tile('calendar', 'saffron-dot', 'Cancelled / moved', `${s.cancelled} / ${s.rescheduled}`, 'by phone')}
      ${tile('alerts', 'coral', 'Emergencies', s.emergency, 'told to call 108', s.emergency ? 'alert' : '')}
    </div>
    <div class="cols three">
      <section class="panel"><div class="panel-h"><h2>Booking rate</h2><p>Calls that ended with a booking.</p></div><div class="panel-b center">
        ${gauge(s.total ? (s.booked / s.total) * 100 : 0, 'mint', (s.total ? Math.round((s.booked / s.total) * 100) : 0) + '%', `${s.booked} of ${s.total} calls`)}
        ${d.capacity?.known ? gauge(Math.min(100, d.capacity.minutes_left / 3), d.capacity.days_left != null && d.capacity.days_left < 5 ? 'coral' : 'sky', String(d.capacity.minutes_left), 'minutes left') : ''}</div></section>
      <section class="panel"><div class="panel-h"><h2>How callers felt</h2><p>The tone of each call.</p></div><div class="panel-b">
        ${s.total ? ring([{ label: 'Positive', n: s.positive, color: 'mint' }, { label: 'Neutral', n: s.neutral, color: 'ink-3' }, { label: 'Negative', n: s.negative, color: 'coral' }],
          Math.round((s.positive / tot) * 100) + '%', 'happy') : '<div class="empty">No calls in this period.</div>'}</div></section>
      <section class="panel"><div class="panel-h"><h2>What callers needed</h2><p>The result of each call.</p></div><div class="panel-b">
        ${s.total ? ring([{ label: 'Booked', n: s.booked, color: 'mint' }, { label: 'Question', n: s.enquiry, color: 'sky' }, { label: 'Moved', n: s.rescheduled, color: 'brand' },
               { label: 'Cancelled', n: s.cancelled, color: 'saffron-dot' }, { label: 'To staff', n: s.transferred, color: 'ink-2' }, { label: 'Emergency', n: s.emergency, color: 'coral' },
               { label: 'Not connected', n: s.not_connected, color: 'ink-3' }].filter((p) => p.n), String(s.total), 'calls') : '<div class="empty">No calls in this period.</div>'}</div></section>
    </div>
    <section class="panel"><div class="panel-h"><h2>Calls per day</h2></div><div class="panel-b"><div class="bars">${d.by_day.map((x) => `<div style="height:${(x.calls / max) * 100}%" data-tip="${esc(dayName(x.day))}: ${x.calls} calls"></div>`).join('')}</div>
      <div class="cb-axis"><span>${esc(d.by_day[0] ? dayName(d.by_day[0].day) : '')}</span><span>${esc(d.by_day.length ? dayName(d.by_day[d.by_day.length - 1].day) : '')}</span></div>${capacityLine(d.capacity)}</div></section>
    <section class="panel"><div class="panel-h"><h2>Every call</h2><p>${S.me.role === 'viewer' ? 'Your login shows the list only.' : 'Tap a call to read what was said.'}</p></div><div class="panel-b scroll"><table>
      <thead><tr><th>When</th><th>Caller</th><th>Length</th><th>Result</th><th>Response</th><th>Summary</th></tr></thead><tbody>
      ${d.list.map((c) => `<tr class="click" data-call="${c.call_id}"><td class="num">${esc(c.at)}</td><td>${P(c.who)}${c.direction === 'outbound' ? ' <span class="tag">Outgoing</span>' : ''}</td>
        <td class="num">${dur(c.duration_s)}</td><td>${tag(OUTCOME[c.outcome], c.outcome)}</td><td>${face(c.sentiment)}</td><td class="muted">${PT((c.summary || '').slice(0, 90), c.who)}</td></tr>`).join('')
        || '<tr><td colspan="6" class="empty">No calls in this period.</td></tr>'}</tbody></table></div></section>`;
  bindPeriod($('#view'), viewCalls);
  $('#fOut').onchange = (e) => { f.outcome = e.target.value; viewCalls(); };
  $('#fSent').onchange = (e) => { f.sentiment = e.target.value; viewCalls(); };
  $('#view').onclick = (e) => { const c = e.target.closest('[data-call]'); if (c && S.me.role !== 'viewer') callDrawer(c.dataset.call); };
}
const capacityLine = (cap) => (cap?.known ? `<div class="note" style="margin-top:14px">About <b>${cap.minutes_left} minutes</b> left, roughly <b>${cap.calls_left} calls</b>${cap.days_left != null ? `, about <b>${cap.days_left} days</b> at the current rate` : ''}.</div>` : '');

// ================= Messages =================
async function viewMessages() {
  const d = await api(`/api/v2/messages?days=${S.days}`);
  const notices = d.list.filter((m) => ['doctor_running_late', 'doctor_unavailable', 'clinic_closed', 'appointment_missed'].includes(m.message_type));
  const tot = d.by_type.reduce((a, t) => ({ sent: a.sent + t.n - t.held, del: a.del + t.delivered, read: a.read + t.read, failed: a.failed + t.failed }), { sent: 0, del: 0, read: 0, failed: 0 });
  $('#view').innerHTML = `<div>${periodSeg()}</div>
    <div class="strip tiles">
      ${tile('messages', 'sky', 'WhatsApps sent', tot.sent, 'this period')}
      ${tile('check', 'mint', 'Delivered', tot.del, tot.sent ? Math.round((tot.del / tot.sent) * 100) + '% of sent' : '—')}
      ${tile('smile', 'mint', 'Read by patient', tot.read, tot.sent ? Math.round((tot.read / tot.sent) * 100) + '% of sent' : '—', 'good')}
      ${tile('alerts', 'coral', 'Failed', tot.failed, 'need a phone call', tot.failed ? 'alert' : '')}
    </div>
    <section class="panel"><div class="panel-h"><h2>Did patients get them?</h2><p>Out of every WhatsApp sent in this period.</p></div><div class="panel-b">
      ${tot.sent ? ring([{ label: 'Read', n: tot.read, color: 'mint' }, { label: 'Delivered, not read yet', n: Math.max(0, tot.del - tot.read), color: 'sky' },
        { label: 'Sent, not delivered yet', n: Math.max(0, tot.sent - tot.del - tot.failed), color: 'ink-3' }, { label: 'Failed', n: tot.failed, color: 'coral' }],
        Math.round((tot.read / tot.sent) * 100) + '%', 'read') : '<div class="empty">No WhatsApps sent in this period.</div>'}</div></section>
    <section class="panel"><div class="panel-h"><h2>By kind</h2><p>Delivered and read come back from WhatsApp. Held means not sent on purpose (test mode or no consent).</p></div>
      <div class="panel-b scroll"><table><thead><tr><th>Message</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Failed</th><th>Held</th></tr></thead><tbody>
      ${d.by_type.map((t) => `<tr><td>${esc(MSGTYPE[t.message_type] || t.message_type)}</td><td class="num">${t.n - t.held}</td><td class="num">${t.delivered}</td><td class="num">${t.read}</td>
        <td class="num">${t.failed ? `<span class="tag coral">${t.failed}</span>` : 0}</td><td class="num muted">${t.held}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No messages in this period.</td></tr>'}</tbody></table></div></section>
    <section class="panel"><div class="panel-h"><h2>Late, away and missed notices</h2><p>Sent when a doctor was late or away, the clinic closed, or a patient did not come.</p></div>
      <div class="panel-b scroll">${msgTable(notices) || '<div class="empty">None in this period.</div>'}</div></section>
    <section class="panel"><div class="panel-h"><h2>All messages</h2></div><div class="panel-b scroll">${msgTable(d.list) || '<div class="empty">None.</div>'}</div></section>`;
  bindPeriod($('#view'), viewMessages);
}
const MSTAT = { read: ['Read', 'mint'], delivered: ['Delivered', 'mint'], sent: ['Sent', 'sky'], accepted: ['Sent', 'sky'], failed: ['Failed', 'coral'], blocked: ['Held', ''], dry_run: ['Practice', ''] };
const msgTable = (rows) => (rows.length ? `<table><thead><tr><th>When</th><th>Message</th><th>Patient</th><th>Status</th></tr></thead><tbody>${rows.map((m) => `<tr><td class="num">${esc(m.at)}</td>
  <td>${esc(MSGTYPE[m.message_type] || m.message_type)}</td><td>${P(m.patient || '')} <span class="muted">ending ${esc(m.last4 || '')}</span></td><td>${tag(MSTAT[m.message_status], m.message_status)}</td></tr>`).join('')}</tbody></table>` : '');

// ================= Alerts =================
async function viewAlerts() {
  const tab = S.cache.alertTab || (S.cache.alertTab = 'emergency');
  const d = await api('/api/v2/events?days=30');
  const tabs = [['emergency', 'Emergencies', d.emergencies.length], ['late', 'Doctor late', d.late.length], ['away', 'Away or closed', d.away.length], ['cancelled', 'Cancelled', d.cancelled.length], ['rescheduled', 'Moved', d.rescheduled.length]];
  const body = {
    emergency: () => (d.emergencies.length ? `<table><thead><tr><th>When</th><th>Patient</th><th>What they wrote</th><th></th></tr></thead><tbody>${d.emergencies.map((e) => `<tr><td class="num">${esc(e.at)}</td>
      <td>${P(e.patient)}<br><span class="muted">${e.phone ? '+' + PH(e.phone) : ''}</span></td><td>${PT(e.text || '', e.patient)}</td><td style="white-space:nowrap">${e.status === 'open' ? '<span class="tag coral">Open</span>' : '<span class="tag">Closed</span>'}${e.phone ? ` <a class="btn small" href="tel:+${esc(e.phone)}">Call</a>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<div class="empty">No emergency messages in the last 30 days.</div>'),
    late: () => (d.late.length ? `<table><thead><tr><th>When</th><th>Doctor</th><th>Late by</th><th>Patients told</th><th>By</th></tr></thead><tbody>${d.late.map((e) => `<tr><td class="num">${esc(e.at)}</td><td>${esc(e.doctor)}</td>
      <td><span class="tag saffron">${esc(e.minutes)} min</span></td><td class="num">${esc(e.messages)} of ${esc(e.patients)}</td><td class="muted">${esc(e.actor)}</td></tr>`).join('')}</tbody></table>
      <div class="note" style="margin-top:12px">Average delay <b>${Math.round(d.late.reduce((a, e) => a + (e.minutes || 0), 0) / d.late.length)} min</b> over ${d.late.length} time${d.late.length > 1 ? 's' : ''}.</div>` : '<div class="empty">No late days in the last 30 days.</div>'),
    away: () => (d.away.length ? `<table><thead><tr><th>When</th><th>What</th><th>Time off</th><th>Cancelled</th><th>By</th></tr></thead><tbody>${d.away.map((e) => `<tr><td class="num">${esc(e.at)}</td>
      <td>${e.action === 'clinic_closed' ? '<span class="tag coral">Clinic closed</span>' : esc(e.doctor) + ' away'}</td><td>${esc(e.date)} ${esc(e.from_t || '')} to ${esc(e.to_t || '')}</td><td class="num">${esc(e.appointments)}</td><td class="muted">${esc(e.actor)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">Nothing in the last 30 days.</div>'),
    cancelled: () => changed(d.cancelled), rescheduled: () => changed(d.rescheduled),
  };
  $('#view').innerHTML = `<div class="strip tiles">
      ${tile('alerts', 'coral', 'Emergencies', d.emergencies.length, `${d.emergencies.filter((e) => e.status === 'open').length} still open`, d.emergencies.some((e) => e.status === 'open') ? 'alert' : '')}
      ${tile('clock', 'saffron-dot', 'Doctor late', d.late.length, d.late.length ? 'about ' + Math.round(d.late.reduce((a, e) => a + (e.minutes || 0), 0) / d.late.length) + ' min on average' : 'times')}
      ${tile('away', 'sky', 'Away or closed', d.away.length, 'times')}
      ${tile('x', 'ink-3', 'Cancelled', d.cancelled.length, 'appointments')}
      ${tile('calendar', 'brand', 'Moved', d.rescheduled.length, 'appointments')}
    </div><p class="muted" style="margin:-4px 0 0;font-size:13px">Last 30 days. Tap a tab for the list.</p>
    <div class="seg" role="tablist">${tabs.map(([k, t, n]) => `<button role="tab" data-tab="${k}" aria-pressed="${k === tab}">${t}${n ? ` <span class="muted">${n}</span>` : ''}</button>`).join('')}</div>
    <section class="panel"><div class="panel-b scroll">${body[tab]()}</div></section>`;
  $('#view').querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { S.cache.alertTab = b.dataset.tab; viewAlerts(); }; });
}
const WHY = { doctor_away_cancel: 'Doctor away or clinic closed', button_cancel_request: 'Patient tapped Cancel', patient_erased: 'Data deleted' };
const changed = (rows) => (rows.length ? `<table><thead><tr><th>Changed</th><th>Was booked for</th><th>Doctor</th><th>Patient</th><th>Why</th></tr></thead><tbody>${rows.map((x) => `<tr><td class="num">${esc(x.changed_at)}</td>
  <td>${esc(x.was_at)}</td><td>${esc(x.doctor || '')}</td><td>${P(x.patient)} <span class="muted">ending ${esc(x.last4 || '')}</span></td><td class="muted">${esc(WHY[x.why] || 'Patient, phone or calendar')}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">Nothing in the last 30 days.</div>');

// ================= Business (owner) =================
async function viewBusiness() {
  const b = await api(`/api/v2/business?days=${Math.max(7, S.days)}`);
  const max = Math.max(1, ...b.series.map((x) => x.revenue));
  const g = (v) => (v == null ? '<i>no earlier data</i>' : `<i style="color:var(${v >= 0 ? '--mint' : '--coral'})">${v >= 0 ? 'up' : 'down'} ${Math.abs(v)}% on the period before</i>`);
  $('#view').innerHTML = `<div>${periodSeg([7, 30, 90])}</div>
    <div class="strip tiles">
      ${tile('business', 'mint', 'Revenue from visits', inr(b.revenue), g(b.growth_pct))}
      ${tile('check', 'sky', 'Visits done', b.visits, `${b.no_shows} did not come`)}
      ${tile('calendar', 'sky', 'New bookings', b.bookings, g(b.bookings_growth_pct))}
      ${tile('bolt', 'mint', 'Value from automation', inr(b.ai_value), `${b.ai_booked} booked, ${b.ai_saved} saved by Priya`, 'good')}
      ${tile('calls', 'saffron-dot', 'Automation cost', inr(b.cost), `voice ${inr(b.voice_cost)}, WhatsApp ${inr(b.whatsapp_cost)}`)}
      ${tile('smile', 'mint', 'Return', b.roi_x == null ? '—' : b.roi_x + '×', 'value divided by cost', 'good')}
    </div>
    <div class="cols even">
      <section class="panel"><div class="panel-h"><h2>Where bookings came from</h2></div><div class="panel-b">
        ${b.bookings ? ring([{ label: 'Priya on the phone', n: b.ai_booked, color: 'sky' }, { label: 'Other ways', n: Math.max(0, b.bookings - b.ai_booked), color: 'orange' }], Math.round((b.ai_booked / b.bookings) * 100) + '%', 'by Priya') : '<div class="empty">No bookings in this period.</div>'}</div></section>
      <section class="panel"><div class="panel-h"><h2>Did patients come?</h2></div><div class="panel-b">
        ${b.visits + b.no_shows ? ring([{ label: 'Came', n: b.visits, color: 'mint' }, { label: 'Did not come', n: b.no_shows, color: 'coral' }], Math.round((b.visits / (b.visits + b.no_shows)) * 100) + '%', 'came') : '<div class="empty">No finished visits in this period.</div>'}</div></section>
    </div>
    <section class="panel"><div class="panel-h"><h2>Revenue per day</h2><p>${esc(b.note)}</p></div>
      <div class="panel-b">${colBars(b.series, [{ key: 'revenue', label: 'Revenue', color: 'mint' }], (r) => (r.day ? dayName(r.day) : ''))}</div></section>
    <section class="panel"><div class="panel-h"><h2>New bookings per day</h2><p>Booked by Priya on the phone, compared with all other bookings (WhatsApp link, online, reception).</p></div>
      <div class="panel-b">${colBars(b.series.map((x) => ({ ...x, ai: x.ai_bookings, other: Math.max(0, x.all_bookings - x.ai_bookings) })),
        [{ key: 'ai', label: 'By Priya (phone)', color: 'sky' }, { key: 'other', label: 'Other ways', color: 'orange' }], (r) => (r.day ? dayName(r.day) : ''))}</div></section>
    <section class="panel"><div class="panel-h"><h2>What the automation did</h2></div><div class="panel-b"><dl class="kv">
      <dt>Booked by phone AI</dt><dd>${b.ai_booked} appointments</dd><dt>Moved instead of lost</dt><dd>${b.ai_saved} appointments</dd>
      <dt>Confirmed on WhatsApp</dt><dd>${b.confirmed_on_whatsapp} patients tapped Confirm</dd><dt>Fee used</dt><dd>${inr(b.fee)} a visit</dd></dl></div></section>`;
  bindPeriod($('#view'), viewBusiness);
}

// ================= Team (owner) =================
async function viewTeam() {
  const d = await api('/api/v2/team');
  const docName = Object.fromEntries(d.doctors.map((x) => [x.doctor_key, x.display_name]));
  const RN = { owner: 'Owner', reception: 'Reception', doctor: 'Doctor', viewer: 'View only' };
  $('#view').innerHTML = `
    <section class="panel"><div class="panel-h"><h2>Who can sign in</h2><p>Reception sees everything except money. A doctor sees only their own day. Link the owner to a doctor if the owner also sees patients.</p></div>
      <div class="panel-b scroll"><table><thead><tr><th>Login</th><th>Role</th><th>Doctor</th><th></th></tr></thead><tbody>
      ${d.users.map((u) => `<tr><td><b>${esc(u.name)}</b>${u.name === S.me.user ? ' <span class="muted">(you)</span>' : ''}</td><td>${esc(RN[u.role] || u.role)}</td><td>${esc(docName[u.doctor_key] || '—')}</td>
        <td style="text-align:right">${u.name !== S.me.user ? `<button class="btn small" data-remove="${esc(u.name)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table></div></section>
    <section class="panel"><div class="panel-h"><h2>Add or change a login</h2><p>Saving an existing name sets a new password and signs that person out.</p></div><div class="panel-b">
      <form class="form" id="teamForm">
        <label>Username<input name="username" required placeholder="e.g. reception1" autocomplete="off"></label>
        <label>Role<select name="role">${['reception', 'doctor', 'viewer', 'owner'].map((r) => `<option value="${r}">${RN[r]}</option>`).join('')}</select></label>
        <label>Doctor (for a doctor, or an owner who sees patients)<select name="doctor_key"><option value="">None</option>${d.doctors.map((x) => `<option value="${esc(x.doctor_key)}">${esc(x.display_name)}</option>`).join('')}</select></label>
        <label>Password (at least 10 characters)<input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
        <div class="wide"><button class="btn primary" type="submit">Save login</button></div></form><div id="teamMsg"></div></div></section>`;
  $('#teamForm').onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    const r = await post('/api/v2/team', { action: 'save', ...f });
    $('#teamMsg').innerHTML = `<div class="note ${r._ok ? 'good' : 'bad'}" style="margin-top:12px">${esc(r._ok ? 'Saved. ' + f.username + ' can sign in now.' : r.error)}</div>`;
    if (r._ok) setTimeout(viewTeam, 900);
  };
  $('#view').querySelectorAll('[data-remove]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Remove the login "' + b.dataset.remove + '"? They are signed out at once.')) return;
    const r = await post('/api/v2/team', { action: 'remove', username: b.dataset.remove }); toast(r._ok ? 'Removed' : r.error); viewTeam(); }; });
}

// ================= Clinic look (owner) =================
const SWATCHES = [['#0e7c74', 'Teal'], ['#1d5fbf', 'Blue'], ['#4a4fb5', 'Indigo'], ['#2f7d32', 'Green'], ['#b8325a', 'Rose'], ['#7a3e9d', 'Plum'], ['#b4530a', 'Amber'], ['#3f4f63', 'Slate']];
async function viewSettings() {
  const b = { ...(await api('/api/branding')) }; delete b._ok; delete b._status;
  const draft = { ...b };
  $('#view').innerHTML = `
    <div class="cols">
      <section class="panel"><div class="panel-h"><h2>How the dashboard looks for your clinic</h2><p>Shown to everyone who signs in, and on the sign-in page.</p></div><div class="panel-b">
        <form class="form" id="brandForm" autocomplete="off">
          <label class="wide">Clinic name<input name="name" maxlength="60" placeholder="${esc(S.dbName || 'e.g. Ravi Ram Clinic')}" value="${esc(b.name)}"></label>
          <label class="wide">Line under the name<input name="tagline" maxlength="60" placeholder="Front desk" value="${esc(b.tagline)}"></label>
          <div class="wide"><div class="lbl">Clinic colour</div><div class="swatches" role="radiogroup" aria-label="Clinic colour">
            ${SWATCHES.map(([h, n]) => `<button type="button" role="radio" aria-checked="${b.accent === h}" data-sw="${h}" title="${n}" aria-label="${n}" style="--sw:${h}"></button>`).join('')}
            <label class="sw-custom" title="Any colour">Other<input type="color" id="swCustom" value="${esc(b.accent)}"></label></div></div>
          <div class="wide"><div class="lbl">Logo</div><div class="logo-row"><span class="logo-prev" id="logoPrev"></span>
            <label class="btn small">Choose a picture<input type="file" id="logoFile" accept="image/png,image/jpeg,image/webp" hidden></label>
            <button type="button" class="btn small" id="logoDel" ${b.logo ? '' : 'hidden'}>Remove logo</button></div>
            <div class="muted" style="font-size:13px;margin-top:6px">A square PNG or JPG works best. It is shrunk to a small size automatically.</div></div>
          <div class="wide"><div class="lbl">Light or dark</div><div class="seg" id="themeSeg" role="group" aria-label="Light or dark">
            ${[['auto', 'Follow the computer'], ['light', 'Light'], ['dark', 'Dark']].map(([k, t]) => `<button type="button" data-th="${k}" aria-pressed="${b.theme === k}">${t}</button>`).join('')}</div></div>
          <label class="wide check"><input type="checkbox" name="privacy_default" ${b.privacy_default ? 'checked' : ''}> Hide patient names when the dashboard opens (for screens patients can see)</label>
          <div class="wide" style="display:flex;gap:8px"><button class="btn primary" type="submit">Save clinic look</button><button class="btn" type="button" id="brandReset">Undo changes</button></div>
        </form><div id="brandMsg"></div></div></section>
      <section class="panel"><div class="panel-h"><h2>Preview</h2><p>What staff will see.</p></div><div class="panel-b"><div class="brand-prev" id="brandPrev"></div>
        <div class="note" style="margin-top:14px">This changes the dashboard only. The name patients see on WhatsApp and hear from Priya is set when the clinic is set up.</div></div></section>
    </div>`;
  const f = $('#brandForm');
  const paint = () => {
    const a = draft.accent, ink = hexLum(a) > 0.36 ? '#0b1412' : '#fff', nm = draft.name || S.dbName || 'Clinic';
    const mk = draft.logo ? `<img class="mark" src="${esc(draft.logo)}" alt="">` : `<span class="mark" style="background:${a};color:${ink}">${esc(initials(nm))}</span>`;
    $('#logoPrev').innerHTML = mk; $('#logoDel').hidden = !draft.logo;
    $('#brandPrev').innerHTML = `<div class="bp-side"><div class="clinic">${mk}<span class="clinic-t"><b>${esc(nm)}</b><span>${esc(draft.tagline || 'Front desk')}</span></span></div>
      <div class="bp-nav" style="background:${a};color:${ink}">Today</div><div class="bp-nav">Calendar</div><div class="bp-nav">Calls</div></div>
      <div class="bp-main"><div class="bp-btn" style="background:${a};color:${ink}">+ Walk-in</div><div class="bp-card"><span class="doc-av" style="background:color-mix(in srgb, ${a} 16%, transparent);color:${a}">RA</span><b>Dr Ram</b><i>Free now</i></div></div>`;
    f.querySelectorAll('[data-sw]').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.sw === a)));
  };
  paint();
  f.oninput = (e) => { if (e.target.name === 'name' || e.target.name === 'tagline') { draft[e.target.name] = e.target.value; paint(); } };
  f.querySelector('.swatches').onclick = (e) => { const s = e.target.closest('[data-sw]'); if (s) { draft.accent = s.dataset.sw; $('#swCustom').value = s.dataset.sw; paint(); } };
  $('#swCustom').oninput = (e) => { draft.accent = e.target.value; paint(); };
  $('#themeSeg').onclick = (e) => { const t = e.target.closest('[data-th]'); if (!t) return; draft.theme = t.dataset.th; $('#themeSeg').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === t))); };
  $('#logoDel').onclick = () => { draft.logo = ''; paint(); };
  $('#logoFile').onchange = (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return toast('Choose a PNG, JPG or WebP picture.');
    const img = new Image(); img.onload = () => {
      const S2 = 192, c = document.createElement('canvas'); c.width = c.height = S2; const x = c.getContext('2d');
      const k = Math.min(S2 / img.width, S2 / img.height), w = img.width * k, h = img.height * k;   // fit inside, keep shape
      x.drawImage(img, (S2 - w) / 2, (S2 - h) / 2, w, h); URL.revokeObjectURL(img.src);
      draft.logo = c.toDataURL('image/png'); if (draft.logo.length > 400000) draft.logo = c.toDataURL('image/webp', 0.85); paint(); };
    img.onerror = () => toast('That picture could not be read.'); img.src = URL.createObjectURL(file);
  };
  $('#brandReset').onclick = () => viewSettings();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const r = await post('/api/branding', { ...draft, privacy_default: f.privacy_default.checked });
    $('#brandMsg').innerHTML = `<div class="note ${r._ok ? 'good' : 'bad'}" style="margin-top:12px">${esc(r._ok ? 'Saved. Everyone sees the new look the next time their page refreshes.' : r.error)}</div>`;
    if (r._ok) { const nb = { ...r }; delete nb._ok; delete nb._status; delete nb.ok; if (draft.theme === 'auto') { delete document.documentElement.dataset.theme; } else document.documentElement.dataset.theme = draft.theme; store.set('theme', ''); applyBrand(nb); }
  };
}

// ================= New clinics (owner): invite link → clinic fills the online form → one-click setup =================
const ONB_STATUS = { submitted: ['Form received', 'sky'], applied: ['Set up', 'mint'], failed: ['Setup failed', 'coral'] };
async function viewOnboard() {
  const d = await api('/api/onboard/list');
  const items = d.items || [];
  $('#view').innerHTML = `
    <section class="panel"><div class="panel-h"><h2>Add a new clinic</h2><p>Make a private link and send it to the clinic owner on WhatsApp. They fill the form on their phone (about 20 minutes); it shows up here.</p></div>
      <div class="panel-b"><form class="form" id="invForm"><label class="wide">Clinic name or note (for you)<input name="label" maxlength="80" placeholder="e.g. Sai Dental, Kukatpally" required></label>
        <div class="wide"><button class="btn primary" type="submit">Make a form link</button></div></form><div id="invOut"></div></div></section>
    <section class="panel"><div class="panel-h"><h2>Clinics</h2><p>${items.length ? 'Open a form to read it and set the clinic up.' : 'No links made yet.'}</p></div>
      <div class="panel-b scroll">${items.length ? `<table><thead><tr><th>Clinic</th><th>Link made</th><th>Status</th><th></th></tr></thead><tbody>${items.map((x) => `<tr>
        <td><b>${esc(x.submission?.clinic || x.label)}</b>${x.submission?.clinic && x.submission.clinic !== x.label ? `<br><span class="muted">${esc(x.label)}</span>` : ''}</td>
        <td class="num">${esc(new Date(x.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }))}</td>
        <td>${x.submission ? tag(ONB_STATUS[x.submission.status], x.submission.status) : (Date.parse(x.expires_at) < Date.now() ? '<span class="tag">Link expired</span>' : '<span class="tag saffron">Waiting for the form</span>')}</td>
        <td style="text-align:right">${x.submission ? `<button class="btn small" data-open="${esc(x.submission.id)}">Open</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">Make a link above to start.</div>'}</div></section>`;
  $('#invForm').onsubmit = async (e) => {
    e.preventDefault();
    const r = await post('/api/onboard/invite', { label: e.target.label.value });
    if (!r._ok) return toast(r.error || 'Could not make the link');
    const link = location.origin + '/onboard?k=' + r.token;
    $('#invOut').innerHTML = `<div class="note good" style="margin-top:12px"><b>Link for ${esc(r.label)}</b> (valid 14 days, shown only now, copy it):
      <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap"><input readonly value="${esc(link)}" style="flex:1;min-width:220px;padding:8px 10px;border-radius:10px;border:1px solid var(--line);background:var(--raised);color:var(--ink)" id="invLink">
      <button class="btn small" id="invCopy">Copy</button></div>
      <div class="muted" style="font-size:13px;margin-top:8px">This computer's address only works on this computer. For a real clinic, the dashboard must be on the clinic server's web address.</div></div>`;
    $('#invCopy').onclick = () => { navigator.clipboard?.writeText(link).then(() => toast('Link copied'), () => { $('#invLink').select(); }); };
    setTimeout(() => { const keep = $('#invOut').innerHTML; viewOnboard().then(() => { $('#invOut').innerHTML = keep; $('#invCopy').onclick = () => navigator.clipboard?.writeText(link).then(() => toast('Link copied')); }); }, 50);
  };
  $('#view').onclick = (e) => { const b = e.target.closest('[data-open]'); if (b) onboardDrawer(b.dataset.open); };
}
async function onboardDrawer(id) {
  const s = await api('/api/onboard/sub/' + id);
  if (!s._ok) return toast('Could not open this form.');
  const f = s.form || {}, c = f.clinic || {};
  const DAYN = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
  const row = (k, v) => (String(v ?? '').trim() ? `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>` : '');
  const docs = (f.doctors || []).filter((x) => x.spoken);
  const agreed = Object.entries(f.agree || {}).filter(([k]) => k !== 'confirm');
  const res = s.result;
  const d = dialog(c.name || s.label, `
    <div class="note ${s.status === 'applied' ? 'good' : s.status === 'failed' ? 'bad' : ''}">${s.status === 'applied' ? 'Set up on ' + esc(new Date(s.applied_at).toLocaleString('en-IN')) + '.' : s.status === 'failed' ? 'The last setup failed. Fix the form or try again.' : 'Form received ' + esc(new Date(s.submitted_at).toLocaleString('en-IN')) + (s.versions > 1 ? ` (updated ${s.versions} times)` : '') + '.'}</div>
    <dl class="kv">${row('Clinic', c.name)}${row('Phone', c.phone)}${row('Address', c.address)}${row('Maps', c.maps)}${row('Review link', c.review_link)}
      ${docs.map((x, i) => row('Doctor ' + (i + 1), [x.spoken, x.specialty, x.fee_new && 'new Rs ' + x.fee_new, x.fee_follow && 'follow-up Rs ' + x.fee_follow, x.slot].filter(Boolean).join(' · '))).join('')}
      ${row('Timings', Object.entries(DAYN).map(([k, n]) => n + ': ' + ((f.hours || {})[k] || '-')).join('\n'))}
      ${row('WhatsApp number', f.whatsapp?.number)}${row('Staff alerts', f.whatsapp?.staff_numbers)}${row('Message style', f.whatsapp?.style)}
      ${row('Receptionist', [f.voice?.name, (f.voice?.languages || []).join(', ')].filter(Boolean).join(' · '))}${row('Forwarding', [f.voice?.forward_mode, f.voice?.forward_number].filter(Boolean).join(' · '))}
      ${row('Signed by', f.signoff?.name)}${row('Rules not ticked', agreed.filter(([, ok]) => !ok).map(([k]) => k).join(', '))}</dl>
    ${res ? `<h3 style="margin:10px 0 4px;font-size:15px">Setup result</h3>
      <div class="list">${(res.results || []).map((x) => `<div class="item"><span class="dot ${x.ok ? 'mint' : 'coral'}"></span><div><div class="t">${esc(x.action)}${x.setting_key ? ': ' + esc(x.setting_key) : ''}</div><div class="s">${x.ok ? (x.existed ? 'already existed, updated' : 'done') : esc(x.error || '') + ' ' + esc(x.detail || '')}</div></div><span></span></div>`).join('')}</div>
      ${(res.errors || []).length ? `<div class="note bad">${res.errors.map(esc).join('<br>')}</div>` : ''}
      <h3 style="margin:12px 0 4px;font-size:15px">Still to do by a person</h3><ul style="margin:0 0 0 18px;padding:0">${(res.todo || []).map((t) => `<li style="margin:4px 0">${esc(t)}</li>`).join('')}</ul>
      ${res.voice_knowledge_file ? `<p class="muted" style="font-size:13px">Phone receptionist knowledge saved in: ${esc(res.voice_knowledge_file)}</p>` : ''}` : ''}
    <div style="display:flex;gap:8px;margin-top:14px"><button class="btn primary" id="onbApply">${s.status === 'applied' ? 'Set up again (update)' : 'Set up clinic'}</button></div>
    <p class="muted" style="font-size:13px">Setting up creates the clinic, its doctors, the WhatsApp chat assistant's knowledge and the WhatsApp settings. The clinic starts in safe test mode: no real patient gets any message until you switch it live.</p>`, { drawer: true });
  $('#onbApply', d).onclick = async (ev) => {
    const b = ev.currentTarget; b.disabled = true; b.textContent = 'Setting up… (up to a minute)';
    const r = await post('/api/onboard/apply/' + id, {});
    toast(r._ok ? 'Clinic set up' : 'Setup had problems; see the result');
    d.close(); await onboardDrawer(id); viewOnboard();
  };
}

// ================= Privacy requests =================
async function viewPrivacy() {
  const KIND = { access: 'Copy of data', erasure: 'Delete data', correction: 'Correct data', withdraw_consent: 'Stop using data', grievance: 'Complaint' };
  const r = await post('/api/data-request', { action: 'list' });
  const rows = r.requests || [];
  $('#view').innerHTML = `<section class="panel"><div class="panel-h"><h2>Requests from patients</h2><p>Patients send MY DATA or DELETE MY DATA on WhatsApp. Answer each before its date. Only the owner can delete. <a href="/privacy" target="_blank" rel="noopener">Open the privacy notice</a></p></div>
    <div class="panel-b scroll">${rows.length ? `<table><thead><tr><th>Asked</th><th>Patient</th><th>Request</th><th>Answer by</th><th>Status</th><th></th></tr></thead><tbody>${rows.map((x) => `<tr>
      <td class="num">${esc(new Date(x.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }))}</td><td>${P(x.patient)}<br><span class="muted">${x.phone ? '+' + PH(x.phone) : ''}</span></td><td>${esc(KIND[x.kind] || x.kind)}</td>
      <td>${x.status === 'open' ? (x.overdue ? '<span class="tag coral">Overdue</span> ' : '') + esc(new Date(x.due_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })) : '—'}</td>
      <td>${x.status === 'open' ? '<span class="tag saffron">Open</span>' : x.status === 'done' ? '<span class="tag mint">Done</span>' : '<span class="tag">Rejected</span>'}${x.note ? `<br><span class="muted">${esc(x.note)}</span>` : ''}</td>
      <td style="white-space:nowrap">${x.status !== 'open' ? '' : `${x.has_patient ? `<button class="btn small" data-a="export" data-id="${x.id}">Download</button> ` : ''}${x.kind === 'erasure' && S.me.role === 'owner' ? `<button class="btn small danger" data-a="erase" data-id="${x.id}">Delete patient</button> ` : ''}<button class="btn small" data-a="done" data-id="${x.id}">Done</button> <button class="btn small ghost" data-a="reject" data-id="${x.id}">Reject</button>`}</td></tr>`).join('')}</tbody></table>`
      : '<div class="empty">No requests.</div>'}</div></section>
    <section class="panel"><div class="panel-h"><h2>Record a request made by phone or at the desk</h2></div><div class="panel-b"><form class="form" id="dprForm">
      <label>Patient mobile<input name="phone" inputmode="tel" required></label><label>Request<select name="kind">${Object.entries(KIND).map(([k, t]) => `<option value="${k}">${t}</option>`).join('')}</select></label>
      <label>How<select name="source"><option value="phone">Phone call</option><option value="in_person">At the clinic</option><option value="email">Email</option></select></label><label>Note<input name="note" maxlength="300"></label>
      <div class="wide"><button class="btn primary" type="submit">Save request</button></div></form></div></section>`;
  $('#view').onclick = async (e) => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const { a, id } = b.dataset;
    if (a === 'export') { const x = await post('/api/data-request', { action: 'export', request_id: id }); if (!x._ok) return toast(x.error || 'Could not export');
      const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([JSON.stringify(x.data, null, 2)], { type: 'application/json' })); link.download = `patient-data-request-${id}.json`; link.click(); return toast('Downloaded. Send it to the patient, then press Done.'); }
    if (a === 'erase' && prompt('This deletes the patient\'s name, number, email and message texts. It cannot be undone. Type DELETE to continue.') !== 'DELETE') return toast('Not deleted');
    let note = ''; if (a === 'reject') { note = prompt('Why is it rejected? The patient must be told.') || ''; if (!note.trim()) return; }
    const x = await post('/api/data-request', { action: a, request_id: id, note }); toast(x._ok ? (x.message || 'Saved') : (x.message || x.error)); viewPrivacy();
  };
  $('#dprForm').onsubmit = async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); const x = await post('/api/data-request', { action: 'record', ...f }); toast(x._ok ? x.message : (x.message || x.error)); if (x._ok) viewPrivacy(); };
}

// ================= dialogs =================
function dialog(title, html, { drawer = false } = {}) {
  const d = document.createElement('dialog'); if (drawer) d.className = 'drawer';
  d.innerHTML = `<div class="dlg-h"><h3>${esc(title)}</h3><button class="btn small ghost x" aria-label="Close">${icon('x')}</button></div><div class="dlg-b">${html}</div>`;
  document.body.appendChild(d); d.showModal();
  d.querySelector('.x').onclick = () => d.close();
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  return d;
}
function apptDrawer(a) {
  if (!a) return;
  const past = !a.day || a.day <= istToday();
  const d = dialog(a.patient || 'Appointment', `<dl class="kv"><dt>Time</dt><dd>${esc(a.day ? dayName(a.day) + ', ' : 'Today, ')}${esc(a.start_hm)} to ${esc(a.end_hm)}</dd><dt>Doctor</dt><dd>${esc(a.doctor || '')}</dd>
    <dt>Status</dt><dd>${tag(STATUS[a.status], a.status)}</dd>${a.phone ? `<dt>Phone</dt><dd><a href="tel:+${esc(a.phone)}">+${esc(a.phone)}</a></dd>` : ''}
    ${a.by_ai ? '<dt>Booked by</dt><dd>Priya, on the phone</dd>' : ''}${a.patient_confirmed ? '<dt>Patient said</dt><dd>Coming (tapped Confirm)</dd>' : ''}</dl>
    ${a.status === 'confirmed' && isStaff() ? (a.can_mark !== false && past ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" data-v="completed">Visit done</button><button class="btn" data-v="no_show">Did not come</button></div>
      <p class="muted" style="margin:0;font-size:13px">"Did not come" sends a "we missed you" WhatsApp if the patient agreed to WhatsApp.</p>` : '<div class="note">The visit buttons appear from 30 minutes before the appointment.</div>') : ''}
    ${a.auto_done && isStaff() ? `<div class="note">Nobody marked this visit, so it was counted as done automatically and the follow-up message was planned. If the patient did not come, tap below.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" data-v="no_show">Did not come</button></div>` : ''}`, { drawer: true });
  d.querySelectorAll('[data-v]').forEach((b) => { b.onclick = async () => {
    if (b.dataset.v === 'no_show' && !confirm('Mark this patient as did not come?')) return;
    const r = await post('/api/visit', { booking_uid: a.booking_id, outcome: b.dataset.v });
    toast(r._ok ? (b.dataset.v === 'completed' ? 'Marked done' : 'Marked as did not come') : (r.error || 'Could not save')); d.close(); S.cache.today = null; go(S.view); }; });
}
async function callDrawer(id) {
  const c = await api('/api/v2/calls/' + id);
  if (!c._ok) return toast('This call cannot be opened with your login.');
  const lines = String(c.transcript || '').split(/\n| \| /).map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(LLM|Bot|Assistant|User|Caller):\s*(.*)$/i.exec(l);
    const u = m && /user|caller/i.test(m[1]);
    return `<p class="${u ? 'user' : 'bot'}"><span class="who">${u ? 'Caller' : 'Priya'}</span>${PT(m ? m[2] : l, c.who)}</p>`;
  }).join('');
  const ex = c.extracted || {};
  const [oT, oC] = OUTCOME[c.outcome] || [c.outcome || 'Call', ''];
  const [fK, fC] = FACE[c.sentiment] || ['meh', 'ink-3'];
  dialog(`${S.privacy ? initials(c.who) : c.who}, ${c.at}`, `<div class="call-hero">
      <div><span class="big-ico" style="--c:var(--${oC === 'mint' ? 'mint' : oC === 'coral' ? 'coral' : oC === 'saffron' ? 'saffron-dot' : 'sky'})">${icon(c.outcome === 'booked' ? 'check' : c.outcome === 'emergency' ? 'alerts' : 'calls')}</span><b>${esc(oT)}</b><small>Result</small></div>
      <div><span class="big-ico" style="--c:var(--${fC})">${icon(fK)}</span><b>${esc(c.sentiment || '—')}</b><small>How they felt</small></div>
      <div><span class="big-ico" style="--c:var(--sky)">${icon('clock')}</span><b>${dur(c.duration_s)}</b><small>Length</small></div></div>
    <dl class="kv"><dt>Length</dt><dd>${dur(c.duration_s)}</dd><dt>Result</dt><dd>${tag(OUTCOME[c.outcome], c.outcome)}</dd>
    <dt>Response</dt><dd>${tag(SENT[c.sentiment], c.sentiment || '—')}</dd>${c.caller_phone ? `<dt>Phone</dt><dd><a href="tel:+${esc(c.caller_phone)}">+${PH(c.caller_phone)}</a></dd>` : ''}
    ${ex.appointment_date && ex.appointment_date !== 'NA' ? `<dt>Appointment</dt><dd>${esc(ex.doctor_name || '')} ${esc(ex.appointment_date)} ${esc(ex.appointment_time || '')}</dd>` : ''}
    ${c.cost_usd != null ? `<dt>Cost</dt><dd>about ₹${(Number(c.cost_usd) * 88).toFixed(2)}</dd>` : ''}${c.verified ? '' : '<dt>Check</dt><dd class="muted">Not yet confirmed with the voice service</dd>'}</dl>
    ${c.summary ? `<div class="note">${PT(c.summary, c.who)}</div>` : ''}
    <h3 style="margin:6px 0 0;font-size:15px">What was said</h3><div class="chat">${lines || '<p class="bot">No transcript. It is deleted after 90 days, or the call was not answered.</p>'}</div>`, { drawer: true });
}

// ---- Walk-in booking: live clock, soonest free time in one tap, times grouped by part of day.
// Uses the same calendar as Priya, so nothing is ever booked twice.
const hhmm12 = (d) => d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const inMins = (d) => { const m = Math.round((d - Date.now()) / 60000); return m < 60 ? `in ${m} min` : m < 24 * 60 ? `in ${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + ' min' : ''}`.trim() : ''; };
function clockSvg() {
  const ticks = [...Array(12)].map((_, i) => { const a = (i / 12) * 2 * Math.PI; const r1 = i % 3 ? 41 : 37;
    return `<line x1="${50 + Math.sin(a) * r1}" y1="${50 - Math.cos(a) * r1}" x2="${50 + Math.sin(a) * 45}" y2="${50 - Math.cos(a) * 45}" stroke-width="${i % 3 ? 1.5 : 3}"/>`; }).join('');
  return `<svg viewBox="0 0 100 100" class="clock" role="img" aria-label="Clock"><circle cx="50" cy="50" r="48" class="face"/>${ticks}
    <line id="hH" x1="50" y1="50" x2="50" y2="28" stroke-width="4.5"/><line id="hM" x1="50" y1="50" x2="50" y2="16" stroke-width="3"/>
    <line id="hS" x1="50" y1="56" x2="50" y2="12" class="sec" stroke-width="1.5"/><circle cx="50" cy="50" r="3" class="pin"/></svg>`;
}
function tickClock(root) {
  const n = new Date(Date.now() + 5.5 * 3600e3);   // clinic time (IST)
  const h = n.getUTCHours() % 12, m = n.getUTCMinutes(), s = n.getUTCSeconds();
  const set = (id, deg) => { const el = root.querySelector('#' + id); if (el) el.setAttribute('transform', `rotate(${deg} 50 50)`); };
  set('hH', h * 30 + m * 0.5); set('hM', m * 6 + s * 0.1); set('hS', s * 6);
  const t = root.querySelector('#nowTxt'); if (t) t.textContent = hhmm12(new Date());
}
async function walkIn() {
  const docs = (await todayData()).doctors;
  const st = { doctor: 'any', day: istToday(), slot: null, whatsapp: '', slots: {} };
  const d = dialog('Book a walk-in', `
    <div class="wi-top">${clockSvg()}<div class="wi-now" id="nowTxt"></div></div>
    <section class="wi-step"><h4><span>1</span>When</h4>
      <button type="button" class="wi-now-btn" id="nowBtn">Patient is here: see a doctor now</button><div id="nowMsg"></div>
      <button type="button" class="wi-soon" id="soonBtn" disabled><span class="muted">Finding the soonest free time…</span></button>
      <div class="wi-chosen" id="wChosen" hidden></div>
      <button type="button" class="wi-more" id="wMoreBtn" aria-expanded="false">Choose another time</button>
      <div id="wPick" hidden>
        <div class="wi-row"><div class="seg" id="wDoc" role="group" aria-label="Doctor"><button type="button" data-d="any" aria-pressed="true">Any doctor</button>${docs.map((x) => `<button type="button" data-d="${esc(x.doctor_key)}" aria-pressed="false">${esc(x.display_name)}</button>`).join('')}</div>
          <div class="seg" id="wDay" role="group" aria-label="Day"><button type="button" data-day="${istToday()}" aria-pressed="true">Today</button><button type="button" data-day="${addDays(istToday(), 1)}" aria-pressed="false">Tomorrow</button>
            <input type="date" id="wDate" aria-label="Other day" min="${istToday()}" class="wi-date"></div></div>
        <div id="wSlots" class="wi-slots"><span class="muted">Loading free times…</span></div>
      </div></section>
    <form id="wf" autocomplete="off">
      <section class="wi-step"><h4><span>2</span>Patient</h4><div class="form">
        <label>Mobile number<input name="phone" required inputmode="tel" placeholder="98765 43210" id="wPhone"></label>
        <label>Name<input name="name" required maxlength="80" id="wName"></label>
        <div class="wide" id="wKnown"></div>
        <label class="wide" id="wEmailWrap" hidden>Email (this doctor needs one)<input name="email" type="email" id="wEmail"></label></div></section>
      <section class="wi-step"><h4><span>3</span>Send details on WhatsApp?</h4>
        <div class="wi-yn"><button type="button" data-w="yes" aria-pressed="false">Yes</button><button type="button" data-w="no" aria-pressed="false">No</button></div></section>
      <button class="btn primary wi-book" type="submit" id="wBook" disabled>Pick a time first</button>
    </form><div id="wmsg"></div>`);
  $('#wMoreBtn', d).onclick = () => { const p = $('#wPick', d); p.hidden = !p.hidden; $('#wMoreBtn', d).setAttribute('aria-expanded', String(!p.hidden)); $('#wMoreBtn', d).textContent = p.hidden ? 'Choose another time' : 'Hide other times'; };
  tickClock(d); const timer = setInterval(() => tickClock(d), 1000); d.addEventListener('close', () => clearInterval(timer));
  const EMAIL_DOCS = ['ravi'];   // doctors whose calendar form still asks for an email
  const docName = (k) => (docs.find((x) => x.doctor_key === k) || {}).display_name || k;
  const updateBook = () => {
    const b = $('#wBook', d);
    $('#wEmailWrap', d).hidden = !(st.slot && EMAIL_DOCS.includes(st.slot.doctor));
    $('#wEmail', d).required = !$('#wEmailWrap', d).hidden;
    if (!st.slot) { b.disabled = true; b.textContent = 'Pick a time first'; return; }
    b.disabled = false; b.textContent = `Book ${docName(st.slot.doctor)} at ${hhmm12(new Date(st.slot.start))}`;
  };
  const choose = (slot) => {
    st.slot = slot; d.querySelectorAll('[data-slot]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.slot === slot.start + '|' + slot.doctor)));
    const t = new Date(slot.start), day = new Date(t.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const c = $('#wChosen', d); c.hidden = false;
    c.innerHTML = `<span class="wi-tick">✓</span><div><b>${esc(docName(slot.doctor))}, ${day === istToday() ? 'today' : day === addDays(istToday(), 1) ? 'tomorrow' : esc(dayName(day))} ${esc(hhmm12(t))}</b>${day === istToday() && inMins(t) ? `<span class="muted"> · ${esc(inMins(t))}</span>` : ''}</div>`;
    $('#nowMsg', d).innerHTML = ''; $('#soonBtn', d).hidden = true; updateBook();
  };
  const fetchDay = async (doc, day) => {
    const key = doc + '|' + day; if (st.slots[key]) return st.slots[key];
    const r = await api(`/api/v2/slots?doctor=${encodeURIComponent(doc)}&date=${day}`);
    return (st.slots[key] = { ok: r._ok && r.ok !== false, msg: r.message, list: (r.slots || []).map((x) => ({ ...x, doctor: doc })).filter((x) => new Date(x.start) > new Date(Date.now() + 60000)) });
  };
  const render = async () => {
    const box = $('#wSlots', d); box.innerHTML = '<span class="muted">Loading free times…</span>';
    const list = st.doctor === 'any' ? docs.map((x) => x.doctor_key) : [st.doctor];
    const res = await Promise.all(list.map((k) => fetchDay(k, st.day)));
    if (res.every((r) => !r.ok)) { box.innerHTML = `<div class="note bad">${esc(res[0]?.msg || 'The booking calendar is not reachable right now.')}</div>`; return; }
    const all = res.flatMap((r) => r.list).sort((a, b) => a.start.localeCompare(b.start));
    if (!all.length) { box.innerHTML = '<div class="empty">No free time this day. Try tomorrow.</div>'; return; }
    const part = (x) => { const h = new Date(new Date(x.start).getTime() + 5.5 * 3600e3).getUTCHours(); return h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening'; };
    box.innerHTML = ['Morning', 'Afternoon', 'Evening'].map((p) => { const g = all.filter((x) => part(x) === p); if (!g.length) return '';
      return `<div class="wi-part"><div class="wi-part-h">${p}</div><div class="chips">${g.map((x) => { const t = new Date(x.start); const soon = inMins(t);
        return `<button type="button" data-slot="${esc(x.start + '|' + x.doctor)}" aria-pressed="${st.slot && st.slot.start === x.start && st.slot.doctor === x.doctor}">
          <b>${esc(hhmm12(t))}</b>${st.doctor === 'any' && docs.length > 1 ? `<span>${esc(docName(x.doctor))}</span>` : ''}${soon && st.day === istToday() ? `<span>${esc(soon)}</span>` : ''}</button>`; }).join('')}</div></div>`; }).join('');
    box.querySelectorAll('[data-slot]').forEach((b) => { b.onclick = () => { const [start, doctor] = b.dataset.slot.split('|'); choose({ start, doctor }); }; });
  };
  // soonest free time today (or tomorrow) across all doctors: one tap
  (async () => {
    const days = [istToday(), addDays(istToday(), 1)];
    for (const day of days) {
      const res = await Promise.all(docs.map((x) => fetchDay(x.doctor_key, day)));
      const first = res.flatMap((r) => r.list).sort((a, b) => a.start.localeCompare(b.start))[0];
      const btn = $('#soonBtn', d); if (!btn) return;
      if (first) {
        const t = new Date(first.start);
        btn.disabled = false;
        btn.innerHTML = `<span class="muted">Soonest free time</span><b>${esc(docName(first.doctor))}, ${day === istToday() ? '' : 'tomorrow '}${esc(hhmm12(t))}</b><span class="tag mint">${esc(day === istToday() ? inMins(t) : 'tomorrow')}</span>`;
        btn.onclick = () => { st.day = day; st.doctor = 'any'; d.querySelectorAll('#wDay button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.day === day))); d.querySelectorAll('#wDoc button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.d === 'any'))); choose(first); render(); $('#wPhone', d).focus(); };
        return;
      }
      if (res.every((r) => !r.ok)) { btn.innerHTML = '<span class="muted">The booking calendar is not reachable right now.</span>'; return; }
    }
    $('#soonBtn', d).innerHTML = '<span class="muted">No free time today or tomorrow.</span>';
  })();
  // "Patient is here": the next free time TODAY within the next hour, with the selected doctor (or any doctor)
  $('#nowBtn', d).onclick = async () => {
    const msg = $('#nowMsg', d); const btn = $('#nowBtn', d); btn.disabled = true; btn.textContent = 'Finding the next free doctor…';
    const keys = st.doctor === 'any' ? docs.map((x) => x.doctor_key) : [st.doctor];
    const res = await Promise.all(keys.map((k) => fetchDay(k, istToday())));
    btn.disabled = false; btn.textContent = 'Patient is here: see a doctor now';
    if (res.every((r) => !r.ok)) { msg.innerHTML = '<div class="note bad">The booking calendar is not reachable right now.</div>'; return; }
    const first = res.flatMap((r) => r.list).sort((a, b) => a.start.localeCompare(b.start))[0];
    if (!first || new Date(first.start) - Date.now() > 60 * 60000) {
      msg.innerHTML = `<div class="note warn">No doctor is free in the next hour${first ? '. The next free time today is ' + esc(hhmm12(new Date(first.start))) + ' with ' + esc(docName(first.doctor)) : ' today'}. Use the soonest time below.</div>`; return;
    }
    st.day = istToday();
    d.querySelectorAll('#wDay button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.day === st.day)));
    choose(first); await render(); choose(first);
    $('#wPhone', d).focus();
  };
  $('#wDoc', d).onclick = (e) => { const b = e.target.closest('[data-d]'); if (!b) return; st.doctor = b.dataset.d; d.querySelectorAll('#wDoc button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); render(); };
  $('#wDay', d).onclick = (e) => { const b = e.target.closest('[data-day]'); if (!b) return; st.day = b.dataset.day; $('#wDate', d).value = ''; d.querySelectorAll('#wDay button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); render(); };
  $('#wDate', d).onchange = (e) => { if (!e.target.value) return; st.day = e.target.value; d.querySelectorAll('#wDay button').forEach((x) => x.setAttribute('aria-pressed', 'false')); render(); };
  d.querySelector('.wi-yn').onclick = (e) => { const b = e.target.closest('[data-w]'); if (!b) return; st.whatsapp = b.dataset.w; d.querySelectorAll('.wi-yn button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); };
  // returning patient: fill the name from the number
  let lookT;
  $('#wPhone', d).oninput = (e) => { clearTimeout(lookT); const v = e.target.value.replace(/[^0-9]/g, ''); if (v.length < 10) { $('#wKnown', d).innerHTML = ''; return; }
    lookT = setTimeout(async () => { const r = await api('/api/v2/patient?phone=' + v);
      if (r.known) { if (!$('#wName', d).value) $('#wName', d).value = r.name;
        $('#wKnown', d).innerHTML = `<div class="note good">Returning patient: <b>${esc(r.name)}</b>${r.last_doctor ? `, last saw ${esc(docName(r.last_doctor))}` : ''}${r.whatsapp_yes ? ', agreed to WhatsApp before' : ''}.</div>`; }
      else $('#wKnown', d).innerHTML = '<div class="note">New patient.</div>'; }, 350); };
  $('#wf', d).onsubmit = async (e) => {
    e.preventDefault();
    if (!st.slot) return;
    if (!st.whatsapp) return ($('#wmsg', d).innerHTML = '<div class="note warn">Ask the patient about WhatsApp and tap Yes or No.</div>');
    const f = Object.fromEntries(new FormData(e.target)); const btn = $('#wBook', d); btn.disabled = true; btn.textContent = 'Booking…';
    const r = await post('/api/v2/walkin', { ...f, doctor_key: st.slot.doctor, slot: st.slot.start, whatsapp: st.whatsapp });
    $('#wmsg', d).innerHTML = `<div class="note ${r._ok ? 'good' : 'bad'}">${esc(r.message || r.error)}</div>`;
    if (r._ok) { toast('Walk-in booked'); S.cache.today = null; setTimeout(() => { d.close(); go(S.view); }, 1300); }
    else { st.slots = {}; updateBook(); render(); }
  };
  render();
}

// ---- Running late
const patientTable = (rows, yes) => (rows && rows.length ? `<div class="scroll"><table><thead><tr><th>Time</th><th>Patient</th><th>Phone</th><th>How they are told</th></tr></thead><tbody>${rows.map((a) => `<tr><td class="num"><b>${esc(a.time)}</b></td>
  <td>${P(a.patient)}</td><td>${a.phone ? `<a href="tel:+${esc(a.phone)}">+${PH(a.phone)}</a>` : '—'}</td><td>${a.whatsapp ? `<span class="tag mint">${esc(yes)}</span>` : `<span class="tag saffron">Call them${a.why_no_whatsapp ? ': ' + esc(a.why_no_whatsapp) : ''}</span>`}</td></tr>`).join('')}</tbody></table></div>` : '');
async function runningLate() {
  const docs = (await todayData()).doctors;
  const own = S.me.role === 'doctor';
  const d = dialog(own ? 'I am running late' : 'Doctor is running late', `<p class="muted" style="margin:0">Tells today's remaining patients on WhatsApp, with a link to move their time. Nothing is cancelled.</p>
    <form class="form" id="lf">${own ? '' : `<label>Doctor<select name="doctor_key">${docs.map((x) => `<option value="${esc(x.doctor_key)}">${esc(x.display_name)}</option>`).join('')}<option value="all">All doctors</option></select></label>`}
    <label>About how late (minutes)<select name="minutes">${[15, 30, 45, 60, 90, 120].map((m) => `<option ${m === 30 ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
    <div class="wide"><button class="btn" type="submit">Check who is affected</button></div></form><div id="lout"></div>`);
  $('#lf', d).onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); const out = $('#lout', d);
    const p = await post('/api/doctor-late', { ...f, mode: 'preview' });
    if (!p._ok) return (out.innerHTML = `<div class="note bad">${esc(p.message || p.error)}</div>`);
    const n = (p.appointments || []).filter((a) => a.whatsapp).length;
    out.innerHTML = `<div class="note warn"><b>${esc(p.doctor)}, ${esc(p.minutes)} min late.</b> ${esc(p.message)}</div>${patientTable(p.appointments, 'Gets WhatsApp')}
      ${n ? `<button class="btn primary" id="lsend" style="margin-top:12px">Send WhatsApp to ${n} patient${n > 1 ? 's' : ''}</button>` : ''}`;
    const s = $('#lsend', d); if (s) s.onclick = async () => { s.disabled = true; s.textContent = 'Sending…'; const a = await post('/api/doctor-late', { ...f, mode: 'apply' });
      out.insertAdjacentHTML('beforeend', `<div class="note ${a._ok ? 'good' : 'bad'}" style="margin-top:10px">${esc(a._ok ? a.message : (a.message || a.error))}</div>`); s.textContent = a._ok ? 'Sent' : 'Failed'; };
  };
}

// ---- Doctor away / clinic closed
async function doctorAway() {
  const docs = (await todayData()).doctors;
  const own = S.me.role === 'doctor';
  const now = new Date(Date.now() + 5.5 * 3600e3); const m = Math.ceil((now.getUTCHours() * 60 + now.getUTCMinutes()) / 15) * 15;
  const fromV = m >= 1440 ? '23:45' : String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const d = dialog(own ? 'I have to leave' : 'Doctor has to leave', `<p class="muted" style="margin:0">Blocks the time in the calendar, cancels the booked patients in it, and sends each one a kind WhatsApp with a link to book again. Check the list first.</p>
    <form class="form" id="af">${own ? '' : `<label>Doctor<select name="doctor_key">${docs.map((x) => `<option value="${esc(x.doctor_key)}">${esc(x.display_name)}</option>`).join('')}<option value="all">All doctors (clinic closed)</option></select></label>`}
    <label>Day<input type="date" name="date" value="${istToday()}" min="${istToday()}"></label>
    <label>From<input type="time" name="from" value="${fromV}"></label><label>To<input type="time" name="to" value="${fromV >= '18:00' ? '23:45' : '18:00'}"></label>
    <label class="wide">Reason (kept by the clinic, not sent)<input name="reason" maxlength="200" placeholder="e.g. family emergency"></label>
    <label class="wide" style="display:flex;gap:8px;align-items:center;font-weight:500"><input type="checkbox" name="block" checked> Also block this time in the calendar</label>
    <div class="wide"><button class="btn" type="submit">Check who is affected</button></div></form><div id="aout"></div>`);
  // another day = the whole working day by default; today = from now
  $('#af', d).date.onchange = (e) => { const af = $('#af', d); if (e.target.value > istToday()) { af.from.value = '09:00'; af.to.value = '18:00'; } else { af.from.value = fromV; af.to.value = fromV >= '18:00' ? '23:45' : '18:00'; } $('#aout', d).innerHTML = ''; };
  $('#af', d).onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); const body = { ...f, block_calendar: !!f.block }; const out = $('#aout', d);
    const p = await post('/api/doctor-away', { ...body, mode: 'preview' });
    if (!p._ok || !p.ok) return (out.innerHTML = `<div class="note bad">${esc(p.message || p.error || 'Something went wrong')}</div>`);
    out.innerHTML = `<div class="note warn"><b>${esc(p.label)}.</b> ${esc(p.message)}</div>${patientTable(p.appointments, 'Gets WhatsApp')}
      <button class="btn danger" id="aok" style="margin-top:12px">${p.count ? `Cancel ${p.count} appointment${p.count > 1 ? 's' : ''}` : 'Block the time'}${body.block_calendar ? ' and block the calendar' : ''}</button>`;
    $('#aok', d).onclick = async (ev) => { const b = ev.currentTarget; b.disabled = true; b.textContent = 'Working… please wait'; const a = await post('/api/doctor-away', { ...body, mode: 'apply' });
      if (!a._ok || !a.ok) { b.textContent = 'Failed'; return out.insertAdjacentHTML('beforeend', `<div class="note bad">${esc(a.message || a.error || 'Check the calendar by hand.')}</div>`); }
      out.innerHTML = `<div class="note ${a.calendar_ok ? 'good' : 'warn'}">${esc(a.calendar_message)}</div><div class="note ${a.to_call ? 'warn' : 'good'}" style="margin-top:8px"><b>${esc(a.message)}</b>${a.to_call ? ` Please call ${a.to_call} patient${a.to_call > 1 ? 's' : ''}.` : ' Everyone is being told on WhatsApp.'}</div>
        ${patientTable((a.appointments || []).map((x) => ({ ...x, whatsapp: !x.call_them })), 'WhatsApp on its way')}`;
      toast('Done'); S.cache.today = null; };
  };
}

// ================= login / first run =================
function loginScreen(first) {
  $('#app').innerHTML = `<div class="login-wrap"><div class="panel login"><div class="clinic login-brand">${brandMark()}</div><h1>${first ? 'Create the owner account' : 'Sign in'}</h1>
    <p class="muted" style="margin:0">${first ? 'First time only. Choose a username (small letters, for example shashwath) and a password of at least 10 characters.' : 'Clinic front desk. Ask the clinic owner for a login.'}</p>
    <form id="lg"><label>Username<input name="username" autocomplete="username" required autofocus></label>
      <label>Password<input name="password" type="password" autocomplete="${first ? 'new-password' : 'current-password'}" required></label>
      ${first ? '<label>Type the password again<input name="password2" type="password" autocomplete="new-password" required></label>' : ''}
      <button class="btn primary" type="submit" style="justify-content:center;padding:11px">${first ? 'Create account and sign in' : 'Sign in'}</button><div id="lgErr"></div></form></div></div>`;
  $('#lg').onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    if (first) { const r = await post('/api/setup', f); if (!r._ok) return ($('#lgErr').innerHTML = `<div class="note bad">${esc(r.error || 'Could not create the account')}</div>`); }
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: f.username, password: f.password }) });
    if (r.ok) return location.reload();
    const j = await r.json().catch(() => ({})); e.target.password.value = '';
    $('#lgErr').innerHTML = `<div class="note bad">${esc(j.error || 'Could not sign in')}</div>`;
  };
}

(async function init() {
  const t = store.get('theme', ''); if (t) document.documentElement.dataset.theme = t;
  const br = await fetch('/api/branding').then((r) => r.json()).catch(() => ({}));
  if (store.get('privacy', '') === '' && br.privacy_default) S.privacy = true;
  applyBrand(br);
  const me = await fetch('/api/me').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!me) { const s = await fetch('/api/setup-needed').then((r) => r.json()).catch(() => ({})); return loginScreen(!!s.needed); }
  S.me = me; shell();
})();
