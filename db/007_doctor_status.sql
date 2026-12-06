-- 007: live doctor news for the AI receptionists (2026-11-25)
-- What the front desk does on the dashboard reaches Priya (phone) and the WhatsApp AI:
--   * Running late  -> "Dr Ram is running about 30 minutes late today"
--   * Doctor away   -> "Dr Ram is not available on Thu 26 Nov from 09:00 to 18:00"
--   * Clinic closed -> same, for every doctor
-- Walk-ins, cancellations and moves need nothing here: both receptionists read the live calendar.
-- A late notice counts for the rest of the same day only; a newer one replaces an older one.

-- Status of one doctor on one day (default today). p_doctor: doctor_key ('ram') or display name ('Dr Ram').
CREATE OR REPLACE FUNCTION wa.fn_doctor_status(p_clinic bigint, p_doctor text, p_day date DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE c wa.clinic_config; d wa.doctors; v_today date; v_day date; v_late_min int; v_late_at text; v_away jsonb; v_text text := '';
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = p_clinic;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false); END IF;
  SELECT * INTO d FROM wa.doctors
   WHERE clinic_id = p_clinic AND active
     AND (lower(doctor_key) = lower(btrim(COALESCE(p_doctor, '')))
          OR lower(regexp_replace(display_name, '[^a-z0-9]', '', 'gi')) = lower(regexp_replace(COALESCE(p_doctor, ''), '[^a-z0-9]', '', 'gi')));
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'DOCTOR_NOT_FOUND'); END IF;
  v_today := (now() AT TIME ZONE c.timezone)::date;
  v_day := COALESCE(p_day, v_today);

  -- running late: only today, the newest notice wins
  IF v_day = v_today THEN
    SELECT (l.details->>'minutes')::int, to_char(l.created_at AT TIME ZONE c.timezone, 'HH24:MI') INTO v_late_min, v_late_at
      FROM wa.audit_logs l
     WHERE l.clinic_id = p_clinic AND l.action = 'doctor_running_late' AND l.entity_id IN (d.doctor_id::text, 'all')
       AND (l.created_at AT TIME ZONE c.timezone)::date = v_today
     ORDER BY l.created_at DESC LIMIT 1;
    IF v_late_min IS NOT NULL THEN
      v_text := d.display_name || ' is running about ' || v_late_min || ' minutes late today (the clinic said so at ' || v_late_at || '). ';
    END IF;
  END IF;

  -- away or clinic closed on that day
  SELECT COALESCE(jsonb_agg(jsonb_build_object('from', left(l.details->>'from', 5), 'to', left(l.details->>'to', 5), 'clinic_closed', l.action = 'clinic_closed')
           ORDER BY l.details->>'from'), '[]'::jsonb) INTO v_away
    FROM wa.audit_logs l
   WHERE l.clinic_id = p_clinic AND l.action IN ('doctor_away', 'clinic_closed')
     AND (l.entity_id = d.doctor_id::text OR l.action = 'clinic_closed') AND l.details->>'date' = v_day::text;
  IF jsonb_array_length(v_away) > 0 THEN
    v_text := v_text || CASE WHEN (v_away->0->>'clinic_closed')::boolean THEN 'The clinic is closed' ELSE d.display_name || ' is not available' END
      || ' on ' || to_char(v_day, 'FMDay, FMDD FMMonth') || ' from '
      || (SELECT string_agg((x->>'from') || ' to ' || (x->>'to'), ' and ') FROM jsonb_array_elements(v_away) x) || '. ';
  END IF;

  RETURN jsonb_build_object('ok', true, 'doctor_id', d.doctor_key, 'doctor_name', d.display_name, 'day', v_day,
    'late_minutes', v_late_min, 'late_since', v_late_at, 'away', v_away, 'text', NULLIF(btrim(v_text), ''));
END $$;

-- AWAY_FILTER (2026-11-27): every upcoming "doctor away" / "clinic closed" window of one doctor, so free times
-- inside them are never offered or booked. [{start, end}] as timestamps (with time zone).
CREATE OR REPLACE FUNCTION wa.fn_away_windows(p_clinic bigint, p_doctor text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('start', w.s, 'end', w.e) ORDER BY w.s), '[]'::jsonb)
    FROM (SELECT ((l.details->>'date')::date + (l.details->>'from')::time) AT TIME ZONE c.timezone AS s,
                 ((l.details->>'date')::date + (l.details->>'to')::time)   AT TIME ZONE c.timezone AS e
            FROM wa.audit_logs l
            JOIN wa.clinic_config c ON c.clinic_id = l.clinic_id
            LEFT JOIN wa.doctors d ON d.clinic_id = l.clinic_id AND d.active
                 AND (lower(d.doctor_key) = lower(btrim(COALESCE(p_doctor, '')))
                      OR lower(regexp_replace(d.display_name, '[^a-z0-9]', '', 'gi')) = lower(regexp_replace(COALESCE(p_doctor, ''), '[^a-z0-9]', '', 'gi')))
           WHERE l.clinic_id = p_clinic AND l.action IN ('doctor_away', 'clinic_closed')
             AND (l.action = 'clinic_closed' OR l.entity_id = d.doctor_id::text)
             AND l.details->>'date' ~ '^\d{4}-\d{2}-\d{2}$'
             AND (l.details->>'date')::date >= (now() AT TIME ZONE c.timezone)::date - 1) w
   WHERE w.e > now();
$$;
CREATE OR REPLACE FUNCTION wa.fn_in_away(p_clinic bigint, p_doctor text, p_ts timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(wa.fn_away_windows(p_clinic, p_doctor)) w
                  WHERE p_ts >= (w->>'start')::timestamptz AND p_ts < (w->>'end')::timestamptz);
$$;

-- For the phone receptionist's calendar tool: {doctor_id, start?, clinic_slug?}
CREATE OR REPLACE FUNCTION wa.fn_voice_doctor_status(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_clinic bigint; v_day date;
BEGIN
  SELECT clinic_id INTO v_clinic FROM wa.clinic_config WHERE clinic_slug = COALESCE(NULLIF(p->>'clinic_slug', ''), 'pilot-clinic') AND active;
  IF v_clinic IS NULL THEN RETURN jsonb_build_object('ok', false); END IF;
  BEGIN v_day := left(NULLIF(p->>'start', ''), 10)::date; EXCEPTION WHEN others THEN v_day := NULL; END;
  RETURN wa.fn_doctor_status(v_clinic, COALESCE(p->>'doctor_id', ''), v_day)
      || jsonb_build_object('away_windows', wa.fn_away_windows(v_clinic, COALESCE(p->>'doctor_id', '')));
END $$;

-- Everything the receptionists should know today and tomorrow, as short lines (empty when nothing).
CREATE OR REPLACE FUNCTION wa.fn_clinic_doctor_news(p_clinic bigint) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE c wa.clinic_config; v_today date; v_out text := ''; d record; s jsonb;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = p_clinic;
  IF NOT FOUND THEN RETURN ''; END IF;
  v_today := (now() AT TIME ZONE c.timezone)::date;
  FOR d IN SELECT doctor_key FROM wa.doctors WHERE clinic_id = p_clinic AND active ORDER BY display_name LOOP
    FOR s IN SELECT wa.fn_doctor_status(p_clinic, d.doctor_key, x) FROM unnest(ARRAY[v_today, v_today + 1]) x LOOP
      IF s->>'text' IS NOT NULL AND position(s->>'text' IN v_out) = 0 THEN v_out := v_out || '- ' || (s->>'text') || E'\n'; END IF;
    END LOOP;
  END LOOP;
  RETURN v_out;
END $$;

-- Caller info + today's news for THIS caller (their own appointment today with a late / away doctor).
CREATE OR REPLACE FUNCTION wa.fn_voice_caller_info_live(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE r jsonb := wa.fn_voice_caller_info(p); c wa.clinic_config; v_phone text; a record; s jsonb;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_slug = COALESCE(NULLIF(p->>'clinic_slug', ''), 'pilot-clinic') AND active;
  IF NOT FOUND THEN RETURN r; END IF;
  v_phone := wa.normalize_phone(p->>'phone', COALESCE(c.default_country_code, '91'));
  IF v_phone IS NULL THEN RETURN r; END IF;
  SELECT d.doctor_key, to_char(ap.appointment_start AT TIME ZONE c.timezone, 'HH24:MI') AS t INTO a
    FROM wa.appointments ap JOIN wa.patients pt USING (patient_id) JOIN wa.doctors d ON d.doctor_id = ap.doctor_id
   WHERE pt.clinic_id = c.clinic_id AND pt.phone_e164 = v_phone AND ap.status = 'confirmed'
     AND (ap.appointment_start AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date AND ap.appointment_start > now() - interval '30 minutes'
   ORDER BY ap.appointment_start LIMIT 1;
  IF a.doctor_key IS NULL THEN RETURN r; END IF;
  s := wa.fn_doctor_status(c.clinic_id, a.doctor_key, NULL);
  IF s->>'text' IS NULL THEN RETURN r; END IF;
  RETURN r || jsonb_build_object('doctor_news', s->>'text',
    'message', COALESCE(r->>'message', '') || ' IMPORTANT, tell the caller early: they have an appointment today at ' || a.t || '. ' || (s->>'text')
      || ' Say it kindly; they can come a little later, or move the time if they prefer.');
END $$;

REVOKE ALL ON FUNCTION wa.fn_away_windows(bigint, text), wa.fn_in_away(bigint, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION wa.fn_doctor_status(bigint, text, date), wa.fn_voice_doctor_status(jsonb), wa.fn_clinic_doctor_news(bigint), wa.fn_voice_caller_info_live(jsonb) FROM PUBLIC;

INSERT INTO wa.schema_migrations(version) VALUES ('007_doctor_status') ON CONFLICT DO NOTHING;
