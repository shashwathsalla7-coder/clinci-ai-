// Clinic dashboard (2026-11-24). Read-only view of the WhatsApp automation database.
//   cd dashboard && node server.mjs        → http://127.0.0.1:4300
// Connects as wa_dashboard (read-only role from db/006_dashboard_role.sql, password in dashboard/.env).
// Listens on 127.0.0.1 only: nobody else on the network can open it. Before putting it on a server, add a login.
import http from 'node:http';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { makeApi } from './api.mjs';
import { login, logout, session, cookie, SESSION_SECONDS, loadUsers, saveUsers, setPassword } from './auth.mjs';
import { createInvite, findInvite, saveSubmission, listOnboarding, getSubmission, applySubmission } from './onboard-store.mjs';

const env = Object.fromEntries((existsSync(new URL('./.env', import.meta.url)) ? readFileSync(new URL('./.env', import.meta.url), 'utf8') : '')
  .split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const pool = new pg.Pool({ host: env.PGHOST || '127.0.0.1', port: Number(env.PGPORT || 5433), database: env.PGDATABASE || 'whatsapp_automation',
  user: env.PGUSER || 'wa_dashboard', password: env.PGPASSWORD, max: 4 });
const PORT = Number(process.env.DASHBOARD_PORT_OVERRIDE || env.DASHBOARD_PORT || 4300);

// Meta prices for India (INR per delivered template, before 18% GST). Estimate only: check Meta billing for real numbers.
const PRICE = { utility: 0.115, marketing: 0.86, authentication: 0.115, service: 0 };
const GST = 1.18;

// start of the period: midnight (clinic time) $2-1 days ago, so "Today" means today, not the last 24 hours
const TZ = '(SELECT timezone FROM wa.clinic_config WHERE clinic_id = $1::int)';
const SINCE = `((date_trunc('day', now() AT TIME ZONE ${TZ}) - make_interval(days => $2::int - 1)) AT TIME ZONE ${TZ})`;
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0] || {};

// test data filter, used in every query: $3 = include test data
const AP = `SELECT a.*, COALESCE(p.is_test,false) AS p_test FROM wa.appointments a LEFT JOIN wa.patients p USING (patient_id)
            WHERE a.clinic_id = $1::int AND $2::int > 0 AND ($3::boolean OR NOT (a.is_test OR COALESCE(p.is_test,false)))`;
const MSG = `SELECT m.* FROM wa.whatsapp_message_logs m LEFT JOIN wa.patients p ON p.patient_id = m.patient_id
             LEFT JOIN wa.appointments a ON a.appointment_id = m.appointment_id
             WHERE m.clinic_id = $1::int AND $2::int > 0 AND ($3::boolean OR NOT (COALESCE(p.is_test,false) OR COALESCE(a.is_test,false)))`;

async function data(clinicId, days, tests) {
  const P = [clinicId, days, tests];
  const clinic = await one(`SELECT clinic_id, clinic_slug, clinic_name, timezone FROM wa.clinic_config WHERE clinic_id=$1`, [clinicId]);
  if (!clinic.clinic_id) throw new Error('clinic not found');

  const [kpi, msg, series, upcoming, callbacks, recent, skipped, followups, health, templates, byDoctor] = await Promise.all([
    one(`WITH ap AS (${AP}), tz AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id=$1)
      SELECT
        count(*) FILTER (WHERE status='confirmed' AND (appointment_start AT TIME ZONE (SELECT tz FROM tz))::date = (now() AT TIME ZONE (SELECT tz FROM tz))::date)::int AS today,
        count(*) FILTER (WHERE status='confirmed' AND appointment_start BETWEEN now() AND now() + interval '7 days')::int AS next7,
        count(*) FILTER (WHERE created_at > ${SINCE})::int AS booked,
        count(*) FILTER (WHERE status='cancelled' AND updated_at > ${SINCE})::int AS cancelled,
        count(*) FILTER (WHERE status='rescheduled' AND updated_at > ${SINCE})::int AS rescheduled,
        count(*) FILTER (WHERE status='completed' AND updated_at > ${SINCE})::int AS completed,
        count(*) FILTER (WHERE patient_confirmed_at > ${SINCE})::int AS patient_confirmed
      FROM ap`, P),
    one(`WITH m AS (${MSG} AND m.created_at > ${SINCE})
      SELECT
        count(*) FILTER (WHERE message_status IN ('accepted','sent','delivered','read'))::int AS sent,
        count(*) FILTER (WHERE message_status IN ('delivered','read'))::int AS delivered,
        count(*) FILTER (WHERE message_status = 'read')::int AS read,
        count(*) FILTER (WHERE message_status = 'failed')::int AS failed,
        count(*) FILTER (WHERE message_status IN ('blocked','dry_run'))::int AS not_sent,
        COALESCE(sum(CASE WHEN message_status IN ('sent','delivered','read') THEN
          CASE pricing_category WHEN 'utility' THEN ${PRICE.utility} WHEN 'marketing' THEN ${PRICE.marketing}
                                WHEN 'authentication' THEN ${PRICE.authentication} ELSE 0 END END), 0) * ${GST} AS cost_inr,
        count(*) FILTER (WHERE pricing_category='marketing' AND message_status IN ('sent','delivered','read'))::int AS marketing_sent
      FROM m`, P),
    q(`WITH tz AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id=$1),
           d AS (SELECT generate_series((now() AT TIME ZONE (SELECT tz FROM tz))::date - ($2 - 1), (now() AT TIME ZONE (SELECT tz FROM tz))::date, '1 day')::date AS day),
           ap AS (${AP}), m AS (${MSG})
      SELECT to_char(d.day,'YYYY-MM-DD') AS day,
        (SELECT count(*) FROM ap WHERE (ap.created_at AT TIME ZONE (SELECT tz FROM tz))::date = d.day)::int AS booked,
        (SELECT count(*) FROM m WHERE m.message_status IN ('accepted','sent','delivered','read') AND (m.created_at AT TIME ZONE (SELECT tz FROM tz))::date = d.day)::int AS messages
      FROM d ORDER BY d.day`, P),
    q(`WITH ap AS (${AP}), tz AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id=$1)
      SELECT ap.appointment_id, ap.booking_id, ap.appointment_start <= now() + interval '30 minutes' AS can_mark, to_char(ap.appointment_start AT TIME ZONE (SELECT tz FROM tz), 'Dy DD Mon, HH24:MI') AS at,
        (ap.appointment_start AT TIME ZONE (SELECT tz FROM tz))::date = (now() AT TIME ZONE (SELECT tz FROM tz))::date AS is_today,
        d.display_name AS doctor, COALESCE(NULLIF(btrim(ap.attendee_name), ''), p.full_name) AS patient, right(p.phone_e164, 4) AS phone_last4, ap.p_test OR ap.is_test AS is_test,
        ap.confirmation_notified, ap.patient_confirmed_at IS NOT NULL AS patient_confirmed,
        (SELECT c.status FROM wa.patient_consents c WHERE c.patient_id = ap.patient_id AND c.purpose='appointment_updates' ORDER BY c.recorded_at DESC LIMIT 1) AS consent,
        (SELECT json_agg(json_build_object('type', r.reminder_type, 'status', r.status, 'why', r.skip_reason) ORDER BY r.scheduled_at)
           FROM wa.reminder_jobs r WHERE r.appointment_id = ap.appointment_id AND r.reminder_type IN ('reminder_24h','reminder_2h')) AS reminders
      FROM ap LEFT JOIN wa.patients p USING (patient_id) LEFT JOIN wa.doctors d ON d.doctor_id = ap.doctor_id
      WHERE ap.status = 'confirmed' AND ap.appointment_start > date_trunc('day', now() AT TIME ZONE (SELECT tz FROM tz)) AT TIME ZONE (SELECT tz FROM tz)
        AND ap.appointment_start < now() + interval '7 days'
      ORDER BY ap.appointment_start LIMIT 50`, P),
    q(`SELECT e.id, to_char(e.created_at AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS at,
        round(extract(epoch FROM now() - e.created_at) / 60)::int AS waiting_min, e.reason,
        p.full_name AS patient, COALESCE(p.phone_e164, i.from_phone) AS phone, left(i.text_body, 200) AS text, e.staff_notified_at IS NOT NULL AS staff_alerted
      FROM wa.staff_escalations e JOIN wa.clinic_config c USING (clinic_id)
      LEFT JOIN wa.patients p ON p.patient_id = e.patient_id LEFT JOIN wa.inbound_messages i ON i.id = e.inbound_message_id
      WHERE e.clinic_id = $1 AND e.status = 'open' AND ($3 OR NOT COALESCE(p.is_test,false)) AND e.created_at > ${SINCE}
      ORDER BY e.created_at DESC LIMIT 30`, P),
    q(`WITH m AS (${MSG})
      SELECT to_char(m.created_at AT TIME ZONE c.timezone, 'DD Mon HH24:MI') AS at, m.message_type, m.template_name,
        right(m.patient_phone, 4) AS phone_last4, m.message_status, m.pricing_category, m.failure_reason, m.error_code
      FROM m JOIN wa.clinic_config c USING (clinic_id) ORDER BY m.created_at DESC LIMIT 25`, P),
    q(`SELECT COALESCE(r.skip_reason, 'UNKNOWN') AS reason, count(*)::int AS n
      FROM wa.reminder_jobs r JOIN (${AP}) ap ON ap.appointment_id = r.appointment_id
      WHERE r.status = 'skipped' AND r.updated_at > ${SINCE} GROUP BY 1 ORDER BY 2 DESC`, P),
    q(`SELECT f.followup_id, to_char(f.due_date, 'Dy DD Mon') AS due, f.status, f.interval_days, d.display_name AS doctor,
        p.full_name AS patient, right(p.phone_e164, 4) AS phone_last4, f.due_date < current_date AS overdue
      FROM wa.followups f LEFT JOIN wa.patients p USING (patient_id) LEFT JOIN wa.doctors d ON d.doctor_id = f.doctor_id
      WHERE f.clinic_id = $1 AND f.status IN ('open','scheduled','reminded','missed') AND ($3 OR NOT f.is_test)
        AND f.due_date <= current_date + 14 AND $2::int > 0 ORDER BY f.due_date LIMIT 30`, P),
    one(`SELECT
        (SELECT setting_value #>> '{}' FROM wa.platform_settings WHERE setting_key='dispatcher_heartbeat') AS heartbeat,
        COALESCE((SELECT setting_value #>> '{}' FROM wa.automation_settings WHERE clinic_id=$1 AND setting_key='messaging_environment'),
                 (SELECT setting_value #>> '{}' FROM wa.platform_settings WHERE setting_key='messaging_environment')) AS environment,
        (SELECT count(*) FROM wa.failed_jobs WHERE status='open' AND (clinic_id=$1 OR clinic_id IS NULL))::int AS failed_open,
        (SELECT count(*) FROM wa.admin_alerts WHERE status='new' AND severity='critical' AND (clinic_id=$1 OR clinic_id IS NULL))::int AS critical_alerts,
        (SELECT count(*) FROM wa.admin_alerts WHERE status='new' AND (clinic_id=$1 OR clinic_id IS NULL))::int AS alerts,
        (SELECT max(received_at) FROM wa.webhook_events WHERE source ILIKE 'meta%') AS last_meta,
        (SELECT max(received_at) FROM wa.webhook_events WHERE source ILIKE 'cal%') AS last_calcom,
        now() AS now`, [clinicId]),
    q(`SELECT t.approval_status AS status, count(*)::int AS n FROM wa.whatsapp_templates t
       JOIN wa.whatsapp_accounts a USING (account_id) WHERE a.clinic_id=$1 GROUP BY 1 ORDER BY 2 DESC`, [clinicId]),
    q(`WITH ap AS (${AP}) SELECT COALESCE(d.display_name,'(no doctor)') AS doctor, count(*)::int AS n
       FROM ap LEFT JOIN wa.doctors d ON d.doctor_id = ap.doctor_id WHERE ap.created_at > ${SINCE}
       GROUP BY 1 ORDER BY 2 DESC`, P),
  ]);
  msg.cost_inr = Math.round(Number(msg.cost_inr) * 100) / 100;
  return { clinic, days, tests, kpi, msg, series, upcoming, callbacks, recent, skipped, followups, health, templates, byDoctor, price: PRICE, gst: GST };
}

// ---- clinic look
const BRAND_FILE = new URL('./branding.json', import.meta.url);
const BRAND_DEFAULT = { name: '', tagline: 'Front desk', accent: '#0e7c74', logo: '', theme: 'auto', privacy_default: false };
const loadBranding = () => { try { return { ...BRAND_DEFAULT, ...JSON.parse(readFileSync(BRAND_FILE, 'utf8')) }; } catch { return { ...BRAND_DEFAULT }; } };
function validBranding(b) {
  const v = { ...loadBranding() };
  if (b.name != null) { v.name = String(b.name).replace(/\s+/g, ' ').trim(); if (v.name.length > 60) return { ok: false, error: 'Clinic name: 60 characters at most.' }; }
  if (b.tagline != null) { v.tagline = String(b.tagline).replace(/\s+/g, ' ').trim(); if (v.tagline.length > 60) return { ok: false, error: 'Line under the name: 60 characters at most.' }; }
  if (b.accent != null) { if (!/^#[0-9a-f]{6}$/i.test(b.accent)) return { ok: false, error: 'Pick a colour.' }; v.accent = b.accent.toLowerCase(); }
  if (b.logo != null) {
    // PNG / JPEG / WebP only (no SVG: it can carry scripts), at most ~300 KB
    if (b.logo !== '' && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.logo)) return { ok: false, error: 'The logo must be a PNG, JPG or WebP picture.' };
    if (b.logo.length > 410000) return { ok: false, error: 'The logo is too big. Use a picture under 300 KB.' };
    v.logo = b.logo;
  }
  if (b.theme != null) { if (!['auto', 'light', 'dark'].includes(b.theme)) return { ok: false, error: 'Theme must be auto, light or dark.' }; v.theme = b.theme; }
  if (b.privacy_default != null) v.privacy_default = !!b.privacy_default;
  return { ok: true, value: v };
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'" });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, readFileSync(new URL('./index.html', import.meta.url), 'utf8'), 'text/html; charset=utf-8');
    if (url.pathname === '/app.js') return send(res, 200, readFileSync(new URL('./app.js', import.meta.url), 'utf8'), 'text/javascript; charset=utf-8');    // ---- public privacy notice (no login): filled from the clinic's own settings
    if (url.pathname === '/privacy') {
      const c = await one(`SELECT c.clinic_name, c.clinic_phone_display,
          (SELECT setting_value FROM wa.platform_settings WHERE setting_key = 'retention_days') AS r
        FROM wa.clinic_config c WHERE c.clinic_slug = $1`, [env.DESK_CLINIC || 'pilot-clinic']);
      const fill = { clinic_name: c.clinic_name || 'the clinic', clinic_phone: c.clinic_phone_display || 'the clinic number',
        days_inbound: c.r?.inbound_text ?? 30, days_phone: c.r?.message_log_phone ?? 180, updated: '24 Nov 2026',
        grievance_name: env.GRIEVANCE_NAME || '[to be filled]', grievance_email: env.GRIEVANCE_EMAIL || '[to be filled]' };
      const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      const html = readFileSync(new URL('./privacy.html', import.meta.url), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => esc(fill[k] ?? ''));
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    // ---- login (2026-11-24): every /api call needs a signed-in user; only this page may call the API
    const sameOrigin = () => /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(req.headers.origin || '');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (!sameOrigin()) return send(res, 403, { ok: false, error: 'forbidden' });
      if (!Object.keys(loadUsers()).length) return send(res, 400, { ok: false, error: 'No users yet. Run: node dashboard/add-user.mjs <name> owner' });
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 2000) return send(res, 413, { ok: false }); }
      let b = {}; try { b = JSON.parse(raw); } catch { /* empty */ }
      const r = login(b.username, b.password, req.socket.remoteAddress || '?');
      if (!r.ok) return send(res, 401, r);
      res.setHeader('Set-Cookie', cookie(r.id, SESSION_SECONDS));
      return send(res, 200, { ok: true, user: r.user, role: r.role });
    }
    // First run only: while NO user exists, this computer's browser may create the first OWNER account.
    // The server listens on 127.0.0.1 only, and the request must come from this page.
    if (url.pathname === '/api/setup-needed') return send(res, 200, { needed: Object.keys(loadUsers()).length === 0 });
    if (url.pathname === '/api/setup' && req.method === 'POST') {
      if (!sameOrigin()) return send(res, 403, { ok: false, error: 'forbidden' });
      if (Object.keys(loadUsers()).length) return send(res, 409, { ok: false, error: 'An account already exists. Sign in instead.' });
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 2000) return send(res, 413, { ok: false }); }
      let b = {}; try { b = JSON.parse(raw); } catch { /* empty */ }
      if (String(b.password || '') !== String(b.password2 || '')) return send(res, 400, { ok: false, error: 'The two passwords are different.' });
      try { saveUsers(setPassword({}, String(b.username || '').toLowerCase().trim(), String(b.password || ''), 'owner')); }
      catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      return send(res, 200, { ok: true });
    }
    // ---- clinic look (2026-11-25): name, tagline, logo, colour. Read by everyone (the sign-in page shows it),
    // changed only by the owner. Kept in dashboard/branding.json, never in the database the dashboard reads.
    if (url.pathname === '/api/branding' && req.method === 'GET') return send(res, 200, loadBranding());
    if (url.pathname === '/api/branding' && req.method === 'POST') {
      const who = session(req);
      if (!who) return send(res, 401, { ok: false, error: 'login required' });
      if (who.role !== 'owner') return send(res, 403, { ok: false, error: 'Only the clinic owner can change how the clinic looks.' });
      if (!sameOrigin()) return send(res, 403, { ok: false, error: 'forbidden' });
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 450000) return send(res, 413, { ok: false, error: 'The logo is too big. Use a picture under 300 KB.' }); }
      let b = {}; try { b = JSON.parse(raw); } catch { /* empty */ }
      const r = validBranding(b);
      if (!r.ok) return send(res, 400, r);
      writeFileSync(BRAND_FILE, JSON.stringify(r.value, null, 2) + '\n');
      return send(res, 200, { ok: true, ...r.value });
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      logout(req); res.setHeader('Set-Cookie', cookie('x', 0)); return send(res, 200, { ok: true });
    }
    // ---- online clinic onboarding (2026-11-27). The form page is public but needs a private invite link (?k=...).
    // Same-origin here means "sent from this server's own page", whatever address the clinic opened it on.
    const ownPage = () => { const o = req.headers.origin || ''; return o === 'http://' + req.headers.host || o === 'https://' + req.headers.host; };
    if (url.pathname === '/onboard') return send(res, 200, readFileSync(new URL('./onboard.html', import.meta.url), 'utf8'), 'text/html; charset=utf-8');
    if (url.pathname === '/onboard.js') return send(res, 200, readFileSync(new URL('./onboard.js', import.meta.url), 'utf8'), 'text/javascript; charset=utf-8');
    if (url.pathname === '/api/onboard/check' && req.method === 'GET') {
      const f = findInvite(url.searchParams.get('k'));
      return send(res, f ? 200 : 404, f ? { ok: true, label: f.inv.label, already: f.sub?.status || null, saved_form: f.sub?.status === 'applied' ? null : f.sub?.form || null }
        : { ok: false, error: 'This link is not valid or has expired. Ask for a new link.' });
    }
    if (url.pathname === '/api/onboard/submit' && req.method === 'POST') {
      if (!ownPage()) return send(res, 403, { ok: false, error: 'forbidden' });
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 120000) return send(res, 413, { ok: false, error: 'The form is too large.' }); }
      let b = {}; try { b = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'bad request' }); }
      const r = saveSubmission(b.k, b.form);
      return send(res, r.ok ? 200 : 400, r);
    }
    const me = session(req);
    if (url.pathname.startsWith('/api/') && !me) return send(res, 401, { ok: false, error: 'login required' });
    if (!me) return send(res, 404, { error: 'not found' });   // any other unknown address (was a 500 when signed out)
    if (url.pathname === '/api/me') return send(res, 200, { ok: true, user: me.user, role: me.role, doctor_key: me.doctor_key || null });
    // owner only: invite links, read forms, one-click setup
    if (url.pathname.startsWith('/api/onboard/')) {
      if (me.role !== 'owner') return send(res, 403, { ok: false, error: 'Only the owner sets up new clinics.' });
      if (url.pathname === '/api/onboard/list') return send(res, 200, { ok: true, items: listOnboarding() });
      const sm = /^\/api\/onboard\/sub\/([a-f0-9]{12})$/.exec(url.pathname);
      if (sm) { const s = getSubmission(sm[1]); return send(res, s ? 200 : 404, s || { ok: false, error: 'not found' }); }
      if (req.method === 'POST') {
        if (!sameOrigin()) return send(res, 403, { ok: false, error: 'forbidden' });
        let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 4000) return send(res, 413, { ok: false }); }
        let b = {}; try { b = JSON.parse(raw); } catch { /* empty */ }
        if (url.pathname === '/api/onboard/invite') { const inv = createInvite(b.label); return send(res, 200, { ok: true, id: inv.id, label: inv.label, token: inv.token, expires_at: inv.expires_at }); }
        const am = /^\/api\/onboard\/apply\/([a-f0-9]{12})$/.exec(url.pathname);
        if (am) { const r = applySubmission(am[1], me.user); return send(res, r.ok ? 200 : 400, r); }
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }
    // a doctor acts only for themselves (late / away); owner + reception for any doctor
    const canAct = ['owner', 'reception'].includes(me.role) || (me.role === 'doctor' && !!me.doctor_key);
    const ownDoctor = (k) => (me.role === 'doctor' ? me.doctor_key : String(k || ''));
    if (url.pathname === '/api/clinics') return send(res, 200, await q(`SELECT clinic_id, clinic_slug, clinic_name, active FROM wa.clinic_config ORDER BY clinic_id`));
    if (url.pathname === '/api/data') {
      const clinic = Number(url.searchParams.get('clinic') || 1);
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days') || 30)));
      const tests = url.searchParams.get('tests') === '1';
      return send(res, 200, await data(clinic, days, tests));
    }
    // ---- Doctor away (the only action the dashboard can take). It goes through n8n WA-24 with the desk token, which
    // only works for DESK_CLINIC. The database login of the dashboard stays read-only.
    if (url.pathname === '/api/desk') {
      if (!env.DESK_TOKEN) return send(res, 200, { enabled: false });
      const c = await one(`SELECT clinic_id, clinic_slug FROM wa.clinic_config WHERE clinic_slug = $1`, [env.DESK_CLINIC || 'pilot-clinic']);
      const doctors = c.clinic_id ? await q(`SELECT doctor_key, display_name, booking_url IS NOT NULL AS has_link FROM wa.doctors
                                             WHERE clinic_id = $1 AND active ORDER BY display_name`, [c.clinic_id]) : [];
      return send(res, 200, { enabled: !!c.clinic_id && ['owner', 'reception'].includes(me.role), clinic_id: c.clinic_id, clinic_slug: c.clinic_slug, doctors });
    }
    if (url.pathname === '/api/doctor-away' && req.method === 'POST') {
      if (!canAct) return send(res, 403, { ok: false, error: 'Your login can only look, not change things.' });
      // only this page may call it (no other website open in the same browser)
      const origin = req.headers.origin || '';
      if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin) || req.headers['content-type'] !== 'application/json') return send(res, 403, { ok: false, error: 'forbidden' });
      if (!env.DESK_TOKEN) return send(res, 400, { ok: false, error: 'Run node dashboard/setup-desk-token.mjs first.' });
      let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return send(res, 413, { ok: false, error: 'too large' }); }
      let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'bad request' }); }
      const body = { doctor_key: ownDoctor(b.doctor_key), date: String(b.date || ''), from: String(b.from || ''), to: String(b.to || ''),
        reason: String(b.reason || '').slice(0, 200), mode: b.mode === 'apply' ? 'apply' : 'preview', actor: 'Dashboard: ' + me.user,
        block_calendar: b.block_calendar !== false };
      try {
        const r = await fetch((env.N8N_URL || 'http://localhost:5678') + '/webhook/wa/staff/doctor-away', { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DESK_TOKEN }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
        const j = await r.json().catch(() => ({ ok: false, error: 'The automation service gave no answer. Try again in a minute.' }));
        return send(res, r.status === 404 ? 503 : r.status, r.status === 404 ? { ok: false, error: 'This feature is switched off. Ask the clinic administrator.' } : j);
      } catch (e) {
        return send(res, 503, { ok: false, error: 'The automation service is not reachable right now. Try again in a minute, or tell the clinic administrator.' });
      }
    }
    // ---- Running late (WA-26) and Visit done / No-show (WA-30): same rules as Doctor away.
    const deskProxy = async (hookPath, body, doctorsMayUse = false) => {
      if (!(doctorsMayUse ? canAct : ['owner', 'reception'].includes(me.role))) return send(res, 403, { ok: false, error: 'Your login can only look, not change things.' });
      if (!sameOrigin() || req.headers['content-type'] !== 'application/json') return send(res, 403, { ok: false, error: 'forbidden' });
      if (!env.DESK_TOKEN) return send(res, 400, { ok: false, error: 'Run node dashboard/setup-desk-token.mjs first.' });
      try {
        const r = await fetch((env.N8N_URL || 'http://localhost:5678') + '/webhook/' + hookPath, { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DESK_TOKEN }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
        const j = await r.json().catch(() => ({ ok: false, error: 'The automation service gave no answer. Try again in a minute.' }));
        return send(res, r.status === 404 ? 503 : r.status, r.status === 404 ? { ok: false, error: 'This feature is switched off. Ask the clinic administrator.' } : j);
      } catch (e) { return send(res, 503, { ok: false, error: 'The automation service is not reachable right now. Try again in a minute, or tell the clinic administrator.' }); }
    };
    const readBody = async () => { let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 4000) break; } try { return JSON.parse(raw); } catch { return {}; } };
    const v2 = makeApi({ q, one, env, send: (r, code, body) => send(r, code, body), readBody, deskProxy, sameOrigin });
    if (url.pathname.startsWith('/api/v2/')) { await v2(url, req, res, me); return; }
    if (url.pathname === '/api/doctor-late' && req.method === 'POST') {
      const b = await readBody();
      return deskProxy('wa/staff/doctor-late', { doctor_key: ownDoctor(b.doctor_key), minutes: String(b.minutes || ''),
        mode: b.mode === 'apply' ? 'apply' : 'preview', actor: 'Dashboard: ' + me.user }, true);
    }
    // 2026-12-01 (audit #6): "Done" on the Needs-a-person list (WA-33; owner / reception only, through the desk token)
    if (url.pathname === '/api/escalation-done' && req.method === 'POST') {
      const b = await readBody();
      if (!/^\d{1,15}$/.test(String(b.escalation_id || ''))) return send(res, 400, { ok: false, error: 'bad request' });
      return deskProxy('wa/staff/escalation-done', { escalation_id: String(b.escalation_id), actor: 'Dashboard: ' + me.user });
    }
    if (url.pathname === '/api/visit' && req.method === 'POST') {
      const b = await readBody();
      if (!['completed', 'no_show'].includes(b.outcome)) return send(res, 400, { ok: false, error: 'bad outcome' });
      return deskProxy('wa/staff/consultation-completed', { booking_uid: String(b.booking_uid || ''), outcome: b.outcome, completed_by: 'Dashboard: ' + me.user });
    }
    // ---- DPDP data requests (WA-25). Same rules as Doctor away: desk token, owner/reception only, this page only.
    if (url.pathname === '/api/data-request' && req.method === 'POST') {
      if (!['owner', 'reception'].includes(me.role)) return send(res, 403, { ok: false, error: 'Your login can only look, not change things.' });
      if (!sameOrigin() || req.headers['content-type'] !== 'application/json') return send(res, 403, { ok: false, error: 'forbidden' });
      if (!env.DESK_TOKEN) return send(res, 400, { ok: false, error: 'Run node dashboard/setup-desk-token.mjs first.' });
      let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return send(res, 413, { ok: false, error: 'too large' }); }
      let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'bad request' }); }
      if (b.action === 'erase' && me.role !== 'owner') return send(res, 403, { ok: false, error: 'Only the clinic owner can delete patient data.' });
      const body = { action: String(b.action || ''), request_id: String(b.request_id || ''), note: String(b.note || '').slice(0, 500),
                     phone: String(b.phone || ''), kind: String(b.kind || ''), source: String(b.source || ''), actor: 'Dashboard: ' + me.user };
      try {
        const r = await fetch((env.N8N_URL || 'http://localhost:5678') + '/webhook/wa/staff/data-request', { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DESK_TOKEN }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
        const j = await r.json().catch(() => ({ ok: false, error: 'The automation service gave no answer. Try again in a minute.' }));
        return send(res, r.status === 404 ? 503 : r.status, r.status === 404 ? { ok: false, error: 'This feature is switched off. Ask the clinic administrator.' } : j);
      } catch (e) {
        return send(res, 503, { ok: false, error: 'The automation service is not reachable right now. Try again in a minute, or tell the clinic administrator.' });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e.message);
    send(res, 500, { error: 'Could not read the database: ' + e.message.slice(0, 200) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Clinic dashboard on http://127.0.0.1:${PORT}`));
