// Dashboard v2 data API (2026-11-25). Read-only queries (role wa_dashboard) + a few actions through n8n.
// Roles: owner (everything, incl. money) · reception (everything except money) · doctor (own calendar/calls, late/away for self)
//        · viewer (look only). An owner with a doctor_key is also that doctor.
import { listUsers, loadUsers, saveUsers, setPassword, dropSessionsOf, ROLES } from './auth.mjs';

const USD_INR = 88;
const WA_PRICE = { utility: 0.115, marketing: 0.86, authentication: 0.115 };
const GST = 1.18;

export function makeApi({ q, one, env, send, readBody, deskProxy, sameOrigin }) {
  const FEE = Number(env.CONSULTATION_FEE || 500);
  const clinicRow = () => one(`SELECT clinic_id, clinic_slug, clinic_name, timezone, clinic_phone_display FROM wa.clinic_config WHERE clinic_slug = $1`,
    [env.DESK_CLINIC || 'pilot-clinic']);
  const isStaff = (me) => ['owner', 'reception'].includes(me.role);
  // a doctor only ever sees their own doctor; owner/reception may filter
  const doctorScope = (me, asked) => (me.role === 'doctor' ? me.doctor_key : (asked && asked !== 'all' ? asked : null));

  async function today(me, c) {
    const doc = doctorScope(me, null);
    const P = [c.clinic_id, doc];
    const [doctors, appts, kpi, callbacks, calls, events] = await Promise.all([
      q(`SELECT doctor_key, display_name, booking_url IS NOT NULL AS has_link FROM wa.doctors WHERE clinic_id = $1 AND active ORDER BY display_name`, [c.clinic_id]),
      q(`SELECT a.appointment_id, a.booking_id, d.doctor_key, d.display_name AS doctor, a.status, a.is_test, (a.status = 'completed' AND COALESCE(a.completed_by, '') LIKE 'auto:%') AS auto_done,
                to_char(a.appointment_start AT TIME ZONE c.timezone, 'HH24:MI') AS start_hm,
                to_char(a.appointment_end AT TIME ZONE c.timezone, 'HH24:MI') AS end_hm,
                split_part(btrim(COALESCE(NULLIF(btrim(a.attendee_name), ''), p.full_name)), ' ', 1) AS first_name, COALESCE(NULLIF(btrim(a.attendee_name), ''), p.full_name) AS patient, p.phone_e164 AS phone,
                a.patient_confirmed_at IS NOT NULL AS patient_confirmed,
                EXISTS (SELECT 1 FROM wa.voice_calls v WHERE v.patient_id = a.patient_id AND v.outcome = 'booked'
                          AND v.started_at BETWEEN a.created_at - interval '15 minutes' AND a.created_at + interval '15 minutes') AS by_ai,
                a.appointment_start <= now() + interval '30 minutes' AS can_mark
           FROM wa.appointments a JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.doctors d ON d.doctor_id = a.doctor_id
           LEFT JOIN wa.patients p ON p.patient_id = a.patient_id
          WHERE a.clinic_id = $1 AND ($2::text IS NULL OR d.doctor_key = $2)
            AND (a.appointment_start AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date
            AND a.status IN ('confirmed', 'completed', 'no_show', 'cancelled')
          ORDER BY a.appointment_start`, P),
      one(`WITH c AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id = $1),
                d0 AS (SELECT date_trunc('day', now() AT TIME ZONE (SELECT tz FROM c)) AT TIME ZONE (SELECT tz FROM c) AS t)
           SELECT
             (SELECT count(*) FROM wa.voice_calls v WHERE v.clinic_id = $1 AND v.started_at >= (SELECT t FROM d0) AND ($2::text IS NULL OR v.doctor_key = $2))::int AS calls_today,
             (SELECT count(*) FROM wa.voice_calls v WHERE v.clinic_id = $1 AND v.started_at >= (SELECT t FROM d0) AND v.outcome = 'booked' AND ($2::text IS NULL OR v.doctor_key = $2))::int AS booked_by_ai_today,
             (SELECT count(*) FROM wa.staff_escalations e WHERE e.clinic_id = $1 AND e.status = 'open' AND e.created_at > now() - interval '3 days')::int AS callbacks_open,
             (SELECT count(*) FROM wa.staff_escalations e WHERE e.clinic_id = $1 AND e.status = 'open' AND e.reason = 'emergency' AND e.created_at > now() - interval '2 days')::int AS emergencies_open,
             (SELECT count(*) FROM wa.whatsapp_message_logs m WHERE m.clinic_id = $1 AND m.created_at >= (SELECT t FROM d0) AND m.message_status IN ('accepted','sent','delivered','read'))::int AS messages_today`, P),
      q(`SELECT e.id, e.reason, round(extract(epoch FROM now() - e.created_at) / 60)::int AS waiting_min,
                COALESCE(p.full_name, 'Unknown') AS patient, COALESCE(p.phone_e164, i.from_phone) AS phone, left(i.text_body, 160) AS text
           FROM wa.staff_escalations e LEFT JOIN wa.patients p ON p.patient_id = e.patient_id LEFT JOIN wa.inbound_messages i ON i.id = e.inbound_message_id
          WHERE e.clinic_id = $1 AND e.status = 'open' AND e.created_at > now() - interval '3 days'
          ORDER BY (e.reason = 'emergency') DESC, e.created_at DESC LIMIT 12`, [c.clinic_id]),
      q(`SELECT v.call_id, to_char(v.started_at AT TIME ZONE c.timezone, 'HH24:MI') AS at, v.duration_s, v.outcome, v.sentiment,
                COALESCE(split_part(btrim(p.full_name), ' ', 1), 'New caller') AS who, v.summary
           FROM wa.voice_calls v JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.patients p ON p.patient_id = v.patient_id
          WHERE v.clinic_id = $1 AND ($2::text IS NULL OR v.doctor_key = $2) ORDER BY v.started_at DESC LIMIT 6`, P),
      q(`SELECT l.action, l.details, to_char(l.created_at AT TIME ZONE c.timezone, 'HH24:MI') AS at, l.actor
           FROM wa.audit_logs l JOIN wa.clinic_config c USING (clinic_id)
          WHERE l.clinic_id = $1 AND l.action IN ('doctor_running_late', 'doctor_away', 'clinic_closed')
            AND (l.created_at AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date ORDER BY l.created_at DESC`, [c.clinic_id]),
    ]);
    const byHour = await q(`SELECT extract(hour FROM v.started_at AT TIME ZONE c.timezone)::int AS h, count(*)::int AS n
        FROM wa.voice_calls v JOIN wa.clinic_config c USING (clinic_id)
       WHERE v.clinic_id = $1 AND ($2::text IS NULL OR v.doctor_key = $2)
         AND (v.started_at AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date GROUP BY 1`, P);
    const nowHm = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(11, 16);
    return { clinic: c, me: { user: me.user, role: me.role, doctor_key: me.doctor_key }, now: nowHm,
      doctors: me.role === 'doctor' ? doctors.filter((d) => d.doctor_key === me.doctor_key) : doctors, all_doctors: doctors,
      appointments: appts, kpi: { ...kpi, appointments: appts.filter((a) => a.status !== 'cancelled').length,
        done: appts.filter((a) => a.status === 'completed').length, no_show: appts.filter((a) => a.status === 'no_show').length,
        cancelled: appts.filter((a) => a.status === 'cancelled').length },
      callbacks: me.role === 'doctor' ? callbacks.filter((x) => x.reason === 'emergency') : callbacks, calls, events,
      calls_by_hour: Array.from({ length: 13 }, (_, i) => ({ h: 8 + i, n: (byHour.find((x) => x.h === 8 + i) || {}).n || 0 })) };
  }

  async function calendar(me, c, u) {
    // 2026-11-25: a doctor sees the COMPLETE calendar (every doctor, with patients), like reception
    const asked = u.searchParams.get('doctor');
    const doc = me.role === 'doctor' ? (asked === 'all' ? null : (asked || me.doctor_key)) : doctorScope(me, asked);
    const start = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get('start') || '') ? u.searchParams.get('start') : null;
    const days = Math.min(31, Math.max(1, Number(u.searchParams.get('days') || 7)));
    const [appts, bal, usage] = await Promise.all([
      q(`WITH c AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id = $1),
              s AS (SELECT COALESCE($3::date, (now() AT TIME ZONE (SELECT tz FROM c))::date) AS d)
         SELECT a.appointment_id, a.booking_id, d.doctor_key, d.display_name AS doctor, a.status, a.is_test, (a.status = 'completed' AND COALESCE(a.completed_by, '') LIKE 'auto:%') AS auto_done,
                to_char(a.appointment_start AT TIME ZONE (SELECT tz FROM c), 'YYYY-MM-DD') AS day,
                to_char(a.appointment_start AT TIME ZONE (SELECT tz FROM c), 'HH24:MI') AS start_hm,
                to_char(a.appointment_end AT TIME ZONE (SELECT tz FROM c), 'HH24:MI') AS end_hm,
                COALESCE(NULLIF(btrim(a.attendee_name), ''), p.full_name) AS patient, p.phone_e164 AS phone
           FROM wa.appointments a LEFT JOIN wa.doctors d ON d.doctor_id = a.doctor_id LEFT JOIN wa.patients p ON p.patient_id = a.patient_id
          WHERE a.clinic_id = $1 AND ($2::text IS NULL OR d.doctor_key = $2) AND a.status IN ('confirmed', 'completed', 'no_show', 'cancelled')
            AND (a.appointment_start AT TIME ZONE (SELECT tz FROM c))::date >= (SELECT d FROM s)
            AND (a.appointment_start AT TIME ZONE (SELECT tz FROM c))::date < (SELECT d FROM s) + $4::int
          ORDER BY a.appointment_start`, [c.clinic_id, doc, start, days]),
      one(`SELECT setting_value AS v FROM wa.platform_settings WHERE setting_key = 'voice_balance'`),
      one(`SELECT COALESCE(avg(duration_s) FILTER (WHERE duration_s > 0), 60)::numeric(8,1) AS avg_s,
                  (count(*) / 14.0)::numeric(8,2) AS calls_per_day
             FROM wa.voice_calls WHERE clinic_id = $1 AND started_at > now() - interval '14 days'`, [c.clinic_id]),
    ]);
    return { start, days, doctor: doc, appointments: appts, capacity: me.role === 'owner' ? capacityOf(bal?.v, usage) : { known: false, hidden: true } };
  }

  function capacityOf(b, usage) {
    if (!b) return { known: false };
    const minutes = Number(b.minutes ?? 0), avgMin = Math.max(0.5, Number(usage.avg_s) / 60), perDay = Number(usage.calls_per_day);
    const callsLeft = Math.floor(minutes / avgMin);
    return { known: true, minutes_left: Math.round(minutes * 10) / 10, avg_call_min: Math.round(avgMin * 10) / 10, calls_left: callsLeft,
      calls_per_day: perDay, days_left: perDay > 0 ? Math.floor(callsLeft / perDay) : null, checked_at: b.checked_at };
  }

  async function calls(me, c, u) {
    const doc = doctorScope(me, u.searchParams.get('doctor'));
    const days = Math.min(365, Math.max(1, Number(u.searchParams.get('days') || 7)));
    const outcome = u.searchParams.get('outcome') || null, sentiment = u.searchParams.get('sentiment') || null;
    const P = [c.clinic_id, doc, days];
    const [stats, list, bal, byDay] = await Promise.all([
      one(`SELECT count(*)::int AS total, COALESCE(sum(duration_s), 0)::int AS seconds, COALESCE(avg(duration_s) FILTER (WHERE duration_s > 0), 0)::int AS avg_s,
                  count(*) FILTER (WHERE outcome = 'booked')::int AS booked, count(*) FILTER (WHERE outcome = 'cancelled')::int AS cancelled,
                  count(*) FILTER (WHERE outcome = 'rescheduled')::int AS rescheduled, count(*) FILTER (WHERE outcome = 'enquiry')::int AS enquiry,
                  count(*) FILTER (WHERE outcome = 'transferred')::int AS transferred, count(*) FILTER (WHERE outcome = 'emergency')::int AS emergency,
                  count(*) FILTER (WHERE status <> 'completed')::int AS not_connected,
                  count(*) FILTER (WHERE sentiment = 'Positive')::int AS positive, count(*) FILTER (WHERE sentiment = 'Neutral')::int AS neutral,
                  count(*) FILTER (WHERE sentiment = 'Negative')::int AS negative,
                  count(*) FILTER (WHERE outcome = 'booked' AND duration_s <= 60)::int AS booked_under_minute,
                  COALESCE(sum(cost_usd), 0)::numeric(10,2) AS cost_usd
             FROM wa.voice_calls WHERE clinic_id = $1 AND ($2::text IS NULL OR doctor_key = $2) AND started_at > now() - make_interval(days => $3)`, P),
      q(`SELECT v.call_id, to_char(v.started_at AT TIME ZONE c.timezone, 'DD Mon HH24:MI') AS at, v.direction, v.duration_s, v.status, v.outcome, v.sentiment,
                v.doctor_key, v.summary, v.verified, COALESCE(p.full_name, 'New caller') AS who, v.caller_phone AS phone, v.transcript IS NOT NULL AS has_transcript
           FROM wa.voice_calls v JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.patients p ON p.patient_id = v.patient_id
          WHERE v.clinic_id = $1 AND ($2::text IS NULL OR v.doctor_key = $2) AND v.started_at > now() - make_interval(days => $3)
            AND ($4::text IS NULL OR v.outcome = $4) AND ($5::text IS NULL OR v.sentiment = $5)
          ORDER BY v.started_at DESC LIMIT 200`, [...P, outcome, sentiment]),
      one(`SELECT setting_value AS v FROM wa.platform_settings WHERE setting_key = 'voice_balance'`),
      q(`WITH c AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id = $1)
         SELECT to_char(g.d, 'YYYY-MM-DD') AS day, (SELECT count(*) FROM wa.voice_calls v WHERE v.clinic_id = $1 AND ($2::text IS NULL OR v.doctor_key = $2)
                AND (v.started_at AT TIME ZONE (SELECT tz FROM c))::date = g.d)::int AS calls
           FROM generate_series((now() AT TIME ZONE (SELECT tz FROM c))::date - ($3::int - 1), (now() AT TIME ZONE (SELECT tz FROM c))::date, '1 day') AS g(d)`, P),
    ]);
    const usage = { avg_s: stats.avg_s || 60, calls_per_day: stats.total / days };
    const out = { days, stats, list, by_day: byDay, capacity: me.role === 'owner' ? capacityOf(bal?.v, usage) : { known: false, hidden: true } };
    if (me.role !== 'owner') { delete out.stats.cost_usd; delete out.stats.seconds; }   // minutes used = money
    return out;
  }

  async function callDetail(me, c, id) {
    const r = await one(`SELECT v.*, to_char(v.started_at AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS at, COALESCE(p.full_name, 'New caller') AS who
                           FROM wa.voice_calls v JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.patients p ON p.patient_id = v.patient_id
                          WHERE v.clinic_id = $1 AND v.call_id = $2`, [c.clinic_id, id]);
    if (!r.call_id) return null;
    if (me.role === 'doctor' && r.doctor_key !== me.doctor_key) return null;
    if (me.role !== 'owner') delete r.cost_usd;
    return r;
  }

  async function messages(me, c, u) {
    const days = Math.min(365, Math.max(1, Number(u.searchParams.get('days') || 7)));
    const [byType, list] = await Promise.all([
      q(`SELECT message_type, count(*)::int AS n,
                count(*) FILTER (WHERE message_status IN ('delivered','read'))::int AS delivered, count(*) FILTER (WHERE message_status = 'read')::int AS read,
                count(*) FILTER (WHERE message_status = 'failed')::int AS failed, count(*) FILTER (WHERE message_status IN ('blocked','dry_run'))::int AS held
           FROM wa.whatsapp_message_logs WHERE clinic_id = $1 AND created_at > now() - make_interval(days => $2) GROUP BY 1 ORDER BY 2 DESC`, [c.clinic_id, days]),
      q(`SELECT to_char(m.created_at AT TIME ZONE c.timezone, 'DD Mon HH24:MI') AS at, m.message_type, m.message_status, m.failure_reason,
                COALESCE(p.full_name, '') AS patient, right(m.patient_phone, 4) AS last4
           FROM wa.whatsapp_message_logs m JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.patients p ON p.patient_id = m.patient_id
          WHERE m.clinic_id = $1 AND m.created_at > now() - make_interval(days => $2) ORDER BY m.created_at DESC LIMIT 150`, [c.clinic_id, days]),
    ]);
    return { days, by_type: byType, list };
  }

  async function events(me, c, u) {
    const days = Math.min(365, Math.max(1, Number(u.searchParams.get('days') || 30)));
    const doc = doctorScope(me, null);
    const [late, away, emerg, changed] = await Promise.all([
      q(`SELECT to_char(l.created_at AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS at, (l.details->>'minutes')::int AS minutes,
                COALESCE(d.display_name, 'All doctors') AS doctor, (l.details->>'messages')::int AS messages, (l.details->>'patients')::int AS patients, l.actor
           FROM wa.audit_logs l JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.doctors d ON d.doctor_id::text = l.entity_id
          WHERE l.clinic_id = $1 AND l.action = 'doctor_running_late' AND l.created_at > now() - make_interval(days => $2)
            AND ($3::text IS NULL OR d.doctor_key = $3) ORDER BY l.created_at DESC LIMIT 100`, [c.clinic_id, days, doc]),
      q(`SELECT to_char(l.created_at AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS at, l.action, COALESCE(d.display_name, 'All doctors') AS doctor,
                l.details->>'date' AS date, l.details->>'from' AS from_t, l.details->>'to' AS to_t, (l.details->>'appointments')::int AS appointments,
                l.details->>'reason' AS reason, l.actor
           FROM wa.audit_logs l JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.doctors d ON d.doctor_id::text = l.entity_id
          WHERE l.clinic_id = $1 AND l.action IN ('doctor_away', 'clinic_closed') AND l.created_at > now() - make_interval(days => $2)
            AND ($3::text IS NULL OR d.doctor_key = $3 OR l.action = 'clinic_closed') ORDER BY l.created_at DESC LIMIT 100`, [c.clinic_id, days, doc]),
      q(`SELECT e.id, e.status, to_char(e.created_at AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS at, COALESCE(p.full_name, 'Unknown') AS patient,
                COALESCE(p.phone_e164, i.from_phone) AS phone, left(i.text_body, 200) AS text
           FROM wa.staff_escalations e JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.patients p ON p.patient_id = e.patient_id
           LEFT JOIN wa.inbound_messages i ON i.id = e.inbound_message_id
          WHERE e.clinic_id = $1 AND e.reason = 'emergency' AND e.created_at > now() - make_interval(days => $2) ORDER BY e.created_at DESC LIMIT 100`, [c.clinic_id, days]),
      q(`SELECT a.status, to_char(a.appointment_start AT TIME ZONE c.timezone, 'Dy DD Mon, HH24:MI') AS was_at, to_char(a.updated_at AT TIME ZONE c.timezone, 'DD Mon HH24:MI') AS changed_at,
                d.display_name AS doctor, COALESCE(NULLIF(btrim(a.attendee_name), ''), p.full_name, '') AS patient, right(p.phone_e164, 4) AS last4,
                (SELECT l.action FROM wa.audit_logs l WHERE l.entity_type = 'appointment' AND l.entity_id = a.appointment_id::text
                   AND l.action IN ('doctor_away_cancel', 'button_cancel_request', 'patient_erased') ORDER BY l.id DESC LIMIT 1) AS why
           FROM wa.appointments a JOIN wa.clinic_config c USING (clinic_id) LEFT JOIN wa.doctors d ON d.doctor_id = a.doctor_id LEFT JOIN wa.patients p ON p.patient_id = a.patient_id
          WHERE a.clinic_id = $1 AND a.status IN ('cancelled', 'rescheduled') AND a.updated_at > now() - make_interval(days => $2)
            AND ($3::text IS NULL OR d.doctor_key = $3) ORDER BY a.updated_at DESC LIMIT 200`, [c.clinic_id, days, doc]),
    ]);
    return { days, late, away, emergencies: me.role === 'viewer' ? [] : emerg,
      cancelled: changed.filter((x) => x.status === 'cancelled'), rescheduled: changed.filter((x) => x.status === 'rescheduled') };
  }

  async function business(me, c, u) {
    const days = Math.min(365, Math.max(7, Number(u.searchParams.get('days') || 30)));
    const r = await one(`WITH p AS (SELECT now() - make_interval(days => $2) AS a, now() - make_interval(days => $2 * 2) AS b)
      SELECT
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND status = 'completed' AND NOT is_test AND appointment_start > (SELECT a FROM p))::int AS visits,
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND status = 'completed' AND NOT is_test AND appointment_start BETWEEN (SELECT b FROM p) AND (SELECT a FROM p))::int AS visits_prev,
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND NOT is_test AND created_at > (SELECT a FROM p))::int AS bookings,
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND NOT is_test AND created_at BETWEEN (SELECT b FROM p) AND (SELECT a FROM p))::int AS bookings_prev,
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND status = 'no_show' AND NOT is_test AND appointment_start > (SELECT a FROM p))::int AS no_shows,
        (SELECT count(*) FROM wa.voice_calls WHERE clinic_id = $1 AND outcome = 'booked' AND started_at > (SELECT a FROM p))::int AS ai_booked,
        (SELECT count(*) FROM wa.voice_calls WHERE clinic_id = $1 AND outcome = 'rescheduled' AND started_at > (SELECT a FROM p))::int AS ai_saved,
        (SELECT count(*) FROM wa.appointments WHERE clinic_id = $1 AND patient_confirmed_at > (SELECT a FROM p))::int AS confirmed_on_whatsapp,
        (SELECT COALESCE(sum(cost_usd), 0) FROM wa.voice_calls WHERE clinic_id = $1 AND started_at > (SELECT a FROM p))::numeric AS voice_usd,
        (SELECT COALESCE(sum(CASE pricing_category WHEN 'utility' THEN ${WA_PRICE.utility} WHEN 'marketing' THEN ${WA_PRICE.marketing} WHEN 'authentication' THEN ${WA_PRICE.authentication} ELSE 0 END), 0) * ${GST}
           FROM wa.whatsapp_message_logs WHERE clinic_id = $1 AND message_status IN ('sent','delivered','read') AND created_at > (SELECT a FROM p))::numeric AS whatsapp_inr`,
      [c.clinic_id, days]);
    const revenue = r.visits * FEE, prev = r.visits_prev * FEE;
    const cost = Number(r.voice_usd) * USD_INR + Number(r.whatsapp_inr);
    const aiValue = (r.ai_booked + r.ai_saved) * FEE;
    const series = await q(`WITH c AS (SELECT timezone tz FROM wa.clinic_config WHERE clinic_id = $1)
      SELECT to_char(g.d, 'YYYY-MM-DD') AS day,
             (SELECT count(*) FROM wa.appointments a WHERE a.clinic_id = $1 AND a.status = 'completed' AND NOT a.is_test
                AND (a.appointment_start AT TIME ZONE (SELECT tz FROM c))::date = g.d)::int * ${FEE} AS revenue,
             (SELECT count(*) FROM wa.voice_calls v WHERE v.clinic_id = $1 AND v.outcome = 'booked'
                AND (v.started_at AT TIME ZONE (SELECT tz FROM c))::date = g.d)::int AS ai_bookings,
             (SELECT count(*) FROM wa.appointments a WHERE a.clinic_id = $1 AND NOT a.is_test
                AND (a.created_at AT TIME ZONE (SELECT tz FROM c))::date = g.d)::int AS all_bookings
        FROM generate_series((now() AT TIME ZONE (SELECT tz FROM c))::date - ($2::int - 1), (now() AT TIME ZONE (SELECT tz FROM c))::date, '1 day') AS g(d)`, [c.clinic_id, days]);
    const pct = (a, b) => (b ? Math.round(((a - b) / b) * 100) : null);
    return { days, fee: FEE, revenue, revenue_prev: prev, growth_pct: pct(revenue, prev), visits: r.visits, bookings: r.bookings,
      bookings_growth_pct: pct(r.bookings, r.bookings_prev), no_shows: r.no_shows, ai_booked: r.ai_booked, ai_saved: r.ai_saved,
      confirmed_on_whatsapp: r.confirmed_on_whatsapp, ai_value: aiValue, cost: Math.round(cost), voice_cost: Math.round(Number(r.voice_usd) * USD_INR),
      whatsapp_cost: Math.round(Number(r.whatsapp_inr)), roi_x: cost > 0 ? Math.round((aiValue / cost) * 10) / 10 : null, series,
      note: `Revenue counts finished visits at ₹${FEE} each. Value from automation counts the visits Priya booked or saved, at the same fee.` };
  }

  // ---------------- router ----------------
  return async function handle(url, req, res, me) {
    const p = url.pathname;
    if (!p.startsWith('/api/v2/')) return false;
    const c = await clinicRow();
    if (!c.clinic_id) { send(res, 500, { error: 'clinic not found' }); return true; }
    if (me.role === 'doctor' && !me.doctor_key) { send(res, 403, { error: 'This doctor login is not linked to a doctor. Ask the owner.' }); return true; }
    if (p === '/api/v2/today') { send(res, 200, await today(me, c)); return true; }
    if (p === '/api/v2/calendar') { send(res, 200, await calendar(me, c, url)); return true; }
    if (p === '/api/v2/calls') { send(res, 200, await calls(me, c, url)); return true; }
    const m = /^\/api\/v2\/calls\/(\d{1,15})$/.exec(p);
    if (m) { const r = me.role === 'viewer' ? null : await callDetail(me, c, m[1]); send(res, r ? 200 : 404, r || { error: 'not found' }); return true; }
    if (p === '/api/v2/messages') { if (me.role === 'doctor') { send(res, 403, { error: 'forbidden' }); return true; } send(res, 200, await messages(me, c, url)); return true; }
    if (p === '/api/v2/events') { send(res, 200, await events(me, c, url)); return true; }
    if (p === '/api/v2/business') { if (me.role !== 'owner') { send(res, 403, { error: 'Only the owner sees money.' }); return true; } send(res, 200, await business(me, c, url)); return true; }

    // ---- team (owner only)
    if (p === '/api/v2/team') {
      if (me.role !== 'owner') { send(res, 403, { error: 'Only the owner manages logins.' }); return true; }
      if (req.method === 'GET') { send(res, 200, { users: listUsers(), roles: ROLES, doctors: await q(`SELECT doctor_key, display_name FROM wa.doctors WHERE clinic_id = $1 AND active`, [c.clinic_id]) }); return true; }
      if (!sameOrigin()) { send(res, 403, { error: 'forbidden' }); return true; }
      const b = await readBody();
      const users = loadUsers();
      const name = String(b.username || '').toLowerCase().trim();
      if (b.action === 'remove') {
        if (name === me.user) { send(res, 400, { error: 'You cannot remove your own login.' }); return true; }
        delete users[name]; saveUsers(users); dropSessionsOf(name); send(res, 200, { ok: true }); return true;
      }
      if (b.action === 'save') {
        if (users[name] && name === me.user && b.role !== 'owner') { send(res, 400, { error: 'Keep your own login as owner.' }); return true; }
        const docs = (await q(`SELECT doctor_key FROM wa.doctors WHERE clinic_id = $1 AND active`, [c.clinic_id])).map((x) => x.doctor_key);
        const dk = b.doctor_key ? String(b.doctor_key) : null;
        if (dk && !docs.includes(dk)) { send(res, 400, { error: 'Unknown doctor.' }); return true; }
        try { saveUsers(setPassword(users, name, String(b.password || ''), String(b.role || ''), dk)); }
        catch (e) { send(res, 400, { error: e.message }); return true; }
        dropSessionsOf(name); send(res, 200, { ok: true }); return true;
      }
      send(res, 400, { error: 'unknown action' }); return true;
    }

    // ---- walk-in booking: free times + book (owner / reception). Uses the same calendar tool as the AI receptionist.
    if (p === '/api/v2/slots') {
      if (!isStaff(me)) { send(res, 403, { error: 'forbidden' }); return true; }
      const doctor = String(url.searchParams.get('doctor') || ''), date = String(url.searchParams.get('date') || '');
      if (!/^[a-z]{2,20}$/.test(doctor) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { send(res, 400, { error: 'doctor and date needed' }); return true; }
      const r = await fetch((env.N8N_URL || 'http://localhost:5678') + '/webhook/multi-doctor-calendar', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(env.VOICE_WEBHOOK_SECRET ? { 'X-Voice-Secret': env.VOICE_WEBHOOK_SECRET } : {}) },
        body: JSON.stringify({ action: 'check_availability', doctor_id: doctor, start: date + 'T00:00:00+05:30', end: date + 'T23:59:00+05:30' }), signal: AbortSignal.timeout(30000) })
        .then((x) => x.json()).catch(() => ({ ok: false, message: 'The booking calendar is not reachable right now (the automation service is off or starting). Try again in a minute.' }));
      const slots = (r.free_in_requested_time || []).flatMap((g) => g.slot_start_times.map((s, i) => ({ start: s, label: g.times[i] })));
      send(res, 200, { ok: r.ok !== false, slots, message: slots.length ? '' : (r.message || 'No free time that day.') }); return true;
    }
    // walk-in: is this number a returning patient? (owner / reception only; name + last doctor, nothing else)
    if (p === '/api/v2/patient') {
      if (!isStaff(me)) { send(res, 403, { error: 'forbidden' }); return true; }
      const digits = String(url.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
      if (!/^(91)?[6-9]\d{9}$/.test(digits)) { send(res, 200, { known: false }); return true; }   // fixed 2026-11-26: was "d{9}" so no one was ever recognised
      const e164 = digits.length === 10 ? '91' + digits : digits;
      const r = await one(`SELECT p.full_name, (SELECT d.doctor_key FROM wa.appointments a JOIN wa.doctors d USING (doctor_id)
                                WHERE a.patient_id = p.patient_id ORDER BY a.appointment_start DESC LIMIT 1) AS last_doctor,
                               EXISTS (SELECT 1 FROM wa.patient_consents c WHERE c.patient_id = p.patient_id AND c.purpose = 'appointment_updates'
                                         AND c.status = 'granted') AS whatsapp_yes
                          FROM wa.patients p WHERE p.clinic_id = $1 AND p.phone_e164 = $2 AND p.full_name <> 'Deleted patient'`, [c.clinic_id, e164]);
      send(res, 200, r.full_name ? { known: true, name: r.full_name, last_doctor: r.last_doctor, whatsapp_yes: r.whatsapp_yes } : { known: false }); return true;
    }
    if (p === '/api/v2/walkin' && req.method === 'POST') {
      if (!isStaff(me)) { send(res, 403, { error: 'forbidden' }); return true; }
      if (!sameOrigin()) { send(res, 403, { error: 'forbidden' }); return true; }
      const b = await readBody();
      const phone = String(b.phone || '').replace(/[^0-9]/g, '');
      if (!/^(91)?[6-9]\d{9}$/.test(phone)) { send(res, 400, { ok: false, error: 'Enter a 10-digit Indian mobile number.' }); return true; }
      if (!['yes', 'no'].includes(b.whatsapp)) { send(res, 400, { ok: false, error: 'Ask the patient: can we send details on WhatsApp? (yes / no)' }); return true; }
      const r = await fetch((env.N8N_URL || 'http://localhost:5678') + '/webhook/multi-doctor-calendar', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(env.VOICE_WEBHOOK_SECRET ? { 'X-Voice-Secret': env.VOICE_WEBHOOK_SECRET } : {}) },
        body: JSON.stringify({ action: 'book_appointment', doctor_id: String(b.doctor_key || ''), slot_start_time: String(b.slot || ''),
          patient_name: String(b.name || '').slice(0, 80), patient_email: String(b.email || '').slice(0, 120) || undefined,
          whatsapp_consent: b.whatsapp, from_number: '+' + (phone.length === 10 ? '91' + phone : phone), booking_source: 'walk_in' }), signal: AbortSignal.timeout(45000) })
        .then((x) => x.json()).catch(() => ({ ok: false, message: 'The booking calendar is not reachable right now (the automation service is off or starting). Try again in a minute.' }));
      send(res, r.ok ? 200 : 400, { ok: !!r.ok, message: r.message || (r.ok ? 'Booked.' : 'Not booked.') }); return true;
    }
    send(res, 404, { error: 'not found' }); return true;
  };
}
