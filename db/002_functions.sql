-- =====================================================================
-- Clinic WhatsApp Automation — business logic in PostgreSQL
--
-- Every function n8n calls is   wa.fn_<name>(p jsonb) RETURNS jsonb
-- and runs as SECURITY DEFINER, so the n8n database user only needs
-- EXECUTE (see 004_security.sql). Each function is one transaction.
--
-- MULTI-CLINIC: there is no "default clinic". Every function finds the
-- clinic from the data it is given (doctor -> clinic, appointment -> clinic,
-- WhatsApp phone_number_id -> clinic, staff token -> clinic).
-- =====================================================================
BEGIN;

-- ---------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------
-- Clinic override first, platform default second. p_clinic NULL = platform only.
CREATE OR REPLACE FUNCTION wa.setting(p_key text, p_clinic bigint DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT setting_value FROM wa.automation_settings WHERE p_clinic IS NOT NULL AND clinic_id = p_clinic AND setting_key = p_key),
    (SELECT setting_value FROM wa.platform_settings WHERE setting_key = p_key))
$$;

CREATE OR REPLACE FUNCTION wa.setting_text(p_key text, p_default text, p_clinic bigint DEFAULT NULL) RETURNS text
LANGUAGE sql STABLE AS $$ SELECT COALESCE(wa.setting(p_key, p_clinic) #>> '{}', p_default) $$;

CREATE OR REPLACE FUNCTION wa.setting_int(p_key text, p_default int, p_clinic bigint DEFAULT NULL) RETURNS int
LANGUAGE sql STABLE AS $$ SELECT COALESCE((wa.setting(p_key, p_clinic) #>> '{}')::int, p_default) $$;

CREATE OR REPLACE FUNCTION wa.setting_bool(p_key text, p_default boolean, p_clinic bigint DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT COALESCE((wa.setting(p_key, p_clinic) #>> '{}')::boolean, p_default) $$;

CREATE OR REPLACE FUNCTION wa.env_rank(e text) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE e WHEN 'DRY_RUN' THEN 0 WHEN 'TEST_API' THEN 1 WHEN 'LIVE' THEN 2 END
$$;

CREATE OR REPLACE FUNCTION wa.status_rank(s text) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE s WHEN 'accepted' THEN 1 WHEN 'sent' THEN 2 WHEN 'delivered' THEN 3
                WHEN 'read' THEN 4 WHEN 'played' THEN 4 ELSE 0 END
$$;

-- Highest environment a clinic may use = the LOWER of the platform cap and the
-- clinic's own setting. New clinics start at DRY_RUN and are promoted one by one.
CREATE OR REPLACE FUNCTION wa.clinic_environment(p_clinic bigint) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN wa.env_rank(c) IS NULL OR wa.env_rank(p) IS NULL THEN 'DRY_RUN'
              WHEN wa.env_rank(c) <= wa.env_rank(p) THEN c ELSE p END
    FROM (SELECT wa.setting_text('messaging_environment', 'DRY_RUN') AS p,
                 wa.setting_text('messaging_environment', 'DRY_RUN', p_clinic) AS c) x
$$;

-- LIVE needs BOTH the platform master switch and the clinic's own switch.
CREATE OR REPLACE FUNCTION wa.clinic_live_enabled(p_clinic bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT wa.setting_bool('live_messaging_enabled', false) AND wa.setting_bool('live_messaging_enabled', false, p_clinic)
$$;

CREATE OR REPLACE FUNCTION wa.clinic_is_active(p_clinic bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT COALESCE((SELECT active FROM wa.clinic_config WHERE clinic_id = p_clinic), false) $$;

-- 64 hex chars of randomness for tokens (gen_random_uuid is core since PostgreSQL 13).
CREATE OR REPLACE FUNCTION wa.random_token() RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
$$;

CREATE OR REPLACE FUNCTION wa.sha256_hex(t text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT encode(sha256(convert_to(t, 'UTF8')), 'hex') $$;

-- Digits-only international number, or NULL if it cannot be trusted.
CREATE OR REPLACE FUNCTION wa.normalize_phone(p_raw text, p_cc text DEFAULT '91') RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d text; v_prefixed boolean := false;
BEGIN
  IF p_raw IS NULL OR btrim(p_raw) = '' THEN RETURN NULL; END IF;
  d := regexp_replace(btrim(p_raw), '[\s().-]', '', 'g');
  IF d LIKE '+%' THEN d := substr(d, 2); v_prefixed := true;
  ELSIF d LIKE '00%' THEN d := substr(d, 3); v_prefixed := true;
  END IF;
  IF d !~ '^[0-9]+$' THEN RETURN NULL; END IF;
  IF NOT v_prefixed THEN
    IF p_cc = '91' AND d ~ '^0[6-9][0-9]{9}$' THEN d := substr(d, 2); END IF;
    IF p_cc = '91' AND d ~ '^[6-9][0-9]{9}$' THEN d := '91' || d;
    ELSIF d NOT LIKE p_cc || '%' THEN RETURN NULL;   -- ambiguous local number
    END IF;
  END IF;
  IF d LIKE '91%' AND d !~ '^91[6-9][0-9]{9}$' THEN RETURN NULL; END IF;  -- Indian mobiles only
  IF d ~ '^[1-9][0-9]{7,14}$' THEN RETURN d; END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION wa.mask_phone(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p IS NULL OR length(p) < 6 THEN p
              ELSE left(p, 2) || repeat('*', length(p) - 6) || right(p, 4) END
$$;

-- Remove phone numbers / emails and cap length before anything goes into error logs.
CREATE OR REPLACE FUNCTION wa.sanitize_text(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT left(regexp_replace(regexp_replace(COALESCE(t, ''),
           '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g'),
           '\+?[0-9][0-9 -]{7,16}[0-9]', '[number]', 'g'), 1000)
$$;

-- HMAC-SHA256 in plain SQL (RFC 2104). No pgcrypto needed.
CREATE OR REPLACE FUNCTION wa.hmac_sha256(p_data bytea, p_key bytea) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE k bytea := p_key; ipad bytea; opad bytea; i int;
BEGIN
  IF length(k) > 64 THEN k := sha256(k); END IF;
  IF length(k) < 64 THEN k := k || decode(repeat('00', 64 - length(k)), 'hex'); END IF;
  ipad := k; opad := k;
  FOR i IN 0..63 LOOP
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);   -- 0x36
    opad := set_byte(opad, i, get_byte(k, i) # 92);   -- 0x5c
  END LOOP;
  RETURN sha256(opad || sha256(ipad || p_data));
END $$;

CREATE OR REPLACE FUNCTION wa.audit(p_clinic bigint, p_actor text, p_action text, p_entity text, p_id text, p_details jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO wa.audit_logs(clinic_id, actor, action, entity_type, entity_id, details)
  VALUES (p_clinic, COALESCE(p_actor, 'system'), p_action, p_entity, p_id, COALESCE(p_details, '{}'::jsonb))
$$;

-- p_clinic NULL = platform-level alert (goes to the SaaS operator only).
CREATE OR REPLACE FUNCTION wa.raise_alert(p_clinic bigint, p_severity text, p_type text, p_message text, p_context jsonb, p_dedupe text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO wa.admin_alerts(clinic_id, severity, alert_type, message, context, dedupe_key)
  VALUES (p_clinic, p_severity, p_type, wa.sanitize_text(p_message), COALESCE(p_context, '{}'::jsonb),
          CASE WHEN p_dedupe IS NOT NULL THEN COALESCE(p_clinic::text, 'platform') || ':' || p_dedupe END)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'new' DO NOTHING
$$;

CREATE OR REPLACE FUNCTION wa.has_consent(p_patient bigint, p_purpose text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT c.status = 'granted' FROM wa.patient_consents c
     WHERE c.patient_id = p_patient AND c.purpose = p_purpose
     ORDER BY c.recorded_at DESC, c.consent_id DESC LIMIT 1), false)
  AND NOT COALESCE((SELECT whatsapp_opted_out FROM wa.patients WHERE patient_id = p_patient), true)
$$;

CREATE OR REPLACE FUNCTION wa.record_consent(p_patient bigint, p_purpose text, p_status text, p_source text, p_evidence text, p_by text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_current text;
BEGIN
  SELECT status INTO v_current FROM wa.patient_consents
   WHERE patient_id = p_patient AND purpose = p_purpose
   ORDER BY recorded_at DESC, consent_id DESC LIMIT 1;
  IF v_current IS NOT DISTINCT FROM p_status THEN RETURN false; END IF;
  INSERT INTO wa.patient_consents(patient_id, purpose, status, source, evidence, recorded_by)
  VALUES (p_patient, p_purpose, p_status, p_source, p_evidence, p_by);
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION wa.upsert_patient(p_clinic bigint, p_name text, p_phone text, p_email text, p_is_test boolean)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  IF p_phone IS NOT NULL THEN
    INSERT INTO wa.patients(clinic_id, full_name, phone_e164, email, is_test)
    VALUES (p_clinic, p_name, p_phone, p_email, p_is_test)
    ON CONFLICT (clinic_id, phone_e164) WHERE phone_e164 IS NOT NULL
    DO UPDATE SET full_name = CASE WHEN wa.patients.full_name IN ('Unknown','Patient') THEN EXCLUDED.full_name ELSE wa.patients.full_name END,
                  email     = COALESCE(EXCLUDED.email, wa.patients.email)
    RETURNING patient_id INTO v_id;
    RETURN v_id;
  END IF;
  IF p_email IS NOT NULL THEN
    SELECT patient_id INTO v_id FROM wa.patients
     WHERE clinic_id = p_clinic AND email = p_email AND phone_e164 IS NULL
     ORDER BY patient_id LIMIT 1;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;
  INSERT INTO wa.patients(clinic_id, full_name, email, is_test)
  VALUES (p_clinic, p_name, p_email, p_is_test) RETURNING patient_id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION wa.cancel_pending_jobs(p_appt bigint, p_reason text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  UPDATE wa.reminder_jobs
     SET status = 'cancelled', skip_reason = p_reason, lease_expires_at = NULL
   WHERE appointment_id = p_appt AND status = 'pending';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;   -- 'claimed' jobs are re-checked by fn_prepare_job (schedule_version) and skipped there
END $$;

-- Move a send time out of quiet hours (clinic-local time).
-- Which consent a message type needs. Follow-up reminders need the patient's own "followup" consent,
-- which they give by tapping when the doctor wants them back.
CREATE OR REPLACE FUNCTION wa.message_purpose(p_type text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_type = 'feedback_request' THEN 'feedback'
              WHEN p_type IN ('followup_reminder', 'followup_last_call') THEN 'followup'
              ELSE 'appointment_updates' END
$$;

CREATE OR REPLACE FUNCTION wa.doctor_booking_link(p_doctor bigint) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(btrim(booking_url), '') FROM wa.doctors WHERE doctor_id = p_doctor
$$;

CREATE OR REPLACE FUNCTION wa.apply_quiet_hours(p_at timestamptz, p_type text, p_tz text, p_clinic bigint) RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $$
DECLARE q jsonb := wa.setting('quiet_hours', p_clinic); v_local timestamp; v_t time; v_s time; v_e time; v_d date; v_in boolean;
BEGIN
  IF q IS NULL OR NOT COALESCE((q->>'enabled')::boolean, false) THEN RETURN p_at; END IF;
  v_s := (q->>'start')::time; v_e := (q->>'end')::time;
  v_local := p_at AT TIME ZONE p_tz; v_t := v_local::time; v_d := v_local::date;
  v_in := CASE WHEN v_s > v_e THEN (v_t >= v_s OR v_t < v_e) ELSE (v_t >= v_s AND v_t < v_e) END;
  IF NOT v_in THEN RETURN p_at; END IF;
  IF COALESCE(q->'shift_earlier', '[]'::jsonb) ? p_type THEN
    IF v_t >= v_s THEN RETURN ((v_d + v_s) - interval '15 minutes') AT TIME ZONE p_tz; END IF;
    RETURN (((v_d - 1) + v_s) - interval '15 minutes') AT TIME ZONE p_tz;
  ELSIF COALESCE(q->'shift_later', '[]'::jsonb) ? p_type THEN
    IF v_s > v_e AND v_t >= v_s THEN RETURN ((v_d + 1) + v_e) AT TIME ZONE p_tz; END IF;
    RETURN (v_d + v_e) AT TIME ZONE p_tz;
  END IF;
  RETURN p_at;
END $$;

-- The 24h customer-service window is per WhatsApp number, i.e. per clinic.
CREATE OR REPLACE FUNCTION wa.last_inbound_at(p_clinic bigint, p_phone text) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT max(received_at) FROM wa.inbound_messages WHERE clinic_id = p_clinic AND from_phone = p_phone
$$;

-- =====================================================================
-- WEBHOOKS: signature verification, Meta challenge, event dedupe
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_verify_signature(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_src text := p->>'source';
  v_sig text := btrim(COALESCE(p->>'signature', ''));
  v_name text; v_secret text; v_calc text; v_clinic bigint;
BEGIN
  -- Per-clinic staff token: the token itself identifies the clinic (stored as SHA-256 only).
  -- 'desk' (2026-11-24): the front-desk dashboard's own token (desk_api_token_sha256), so the dashboard keeps working
  -- when the staff token is rotated. A desk request also accepts the staff token.
  IF v_src IN ('staff', 'desk') THEN
    v_sig := btrim(regexp_replace(v_sig, '^Bearer\s+', '', 'i'));
    IF v_sig = '' THEN RETURN jsonb_build_object('valid', false, 'reason', 'MISSING_SIGNATURE'); END IF;
    SELECT s.clinic_id INTO v_clinic FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id)
     WHERE s.secret_name = ANY (CASE WHEN v_src = 'desk' THEN ARRAY['desk_api_token_sha256', 'staff_api_token_sha256']
                                     ELSE ARRAY['staff_api_token_sha256'] END)
       AND s.secret_value = wa.sha256_hex(v_sig) AND c.active
     LIMIT 1;
    RETURN jsonb_build_object('valid', v_clinic IS NOT NULL, 'clinic_id', v_clinic,
                              'reason', CASE WHEN v_clinic IS NOT NULL THEN 'OK' ELSE 'BAD_TOKEN' END);
  END IF;

  v_name := CASE v_src WHEN 'calcom'   THEN 'calcom_webhook_secret'
                       WHEN 'meta'     THEN 'meta_app_secret'
                       WHEN 'platform' THEN 'platform_admin_token' END;
  IF v_name IS NULL THEN RETURN jsonb_build_object('valid', false, 'reason', 'UNKNOWN_SOURCE'); END IF;
  SELECT secret_value INTO v_secret FROM wa.app_secrets WHERE secret_name = v_name;
  IF v_secret IS NULL THEN
    IF v_src <> 'platform' AND wa.setting_bool('allow_unsigned_webhooks', false) THEN
      RETURN jsonb_build_object('valid', true, 'reason', 'UNSIGNED_ALLOWED_DEV_ONLY');
    END IF;
    RETURN jsonb_build_object('valid', false, 'reason', 'SECRET_NOT_CONFIGURED');
  END IF;
  IF v_sig = '' THEN RETURN jsonb_build_object('valid', false, 'reason', 'MISSING_SIGNATURE'); END IF;

  IF v_src = 'platform' THEN   -- platform admin bearer token (onboarding API)
    v_sig := btrim(regexp_replace(v_sig, '^Bearer\s+', '', 'i'));
    RETURN jsonb_build_object('valid', v_sig = v_secret, 'reason', CASE WHEN v_sig = v_secret THEN 'OK' ELSE 'BAD_TOKEN' END);
  END IF;

  IF COALESCE(p->>'raw_body_b64', '') = '' THEN RETURN jsonb_build_object('valid', false, 'reason', 'MISSING_RAW_BODY'); END IF;
  v_calc := encode(wa.hmac_sha256(decode(p->>'raw_body_b64', 'base64'), convert_to(v_secret, 'UTF8')), 'hex');
  v_sig  := lower(regexp_replace(v_sig, '^sha256=', '', 'i'));
  RETURN jsonb_build_object('valid', v_calc = v_sig, 'reason', CASE WHEN v_calc = v_sig THEN 'OK' ELSE 'BAD_SIGNATURE' END);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_meta_verify_challenge(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_token text;
BEGIN
  SELECT secret_value INTO v_token FROM wa.app_secrets WHERE secret_name = 'meta_webhook_verify_token';
  IF v_token IS NOT NULL AND p->>'mode' = 'subscribe' AND p->>'token' = v_token AND COALESCE(p->>'challenge', '') <> '' THEN
    RETURN jsonb_build_object('ok', true, 'challenge', p->>'challenge');
  END IF;
  RETURN jsonb_build_object('ok', false, 'reason', CASE WHEN v_token IS NULL THEN 'VERIFY_TOKEN_NOT_CONFIGURED' ELSE 'MISMATCH' END);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_record_webhook_event(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_id bigint; v_status text; v_received timestamptz; v_inserted boolean; v_should boolean;
  v_days int := COALESCE((wa.setting('retention_days')->>'webhook_payloads')::int, 30);
  v_key text := COALESCE(NULLIF(p->>'dedupe_key', ''),
                         CASE WHEN COALESCE(p->>'dedupe_material', '') <> '' THEN encode(sha256(convert_to(p->>'dedupe_material', 'UTF8')), 'hex') END);
BEGIN
  IF COALESCE(p->>'source', '') = '' OR v_key IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'MISSING_SOURCE_OR_DEDUPE_KEY');
  END IF;
  INSERT INTO wa.webhook_events(source, event_type, dedupe_key, external_id, payload_sha256, n8n_execution_id, payload_reference)
  VALUES (p->>'source', COALESCE(NULLIF(p->>'event_type', ''), 'unknown'), v_key, p->>'external_id',
          p->>'payload_sha256', p->>'n8n_execution_id', 'none')
  ON CONFLICT (source, dedupe_key) DO UPDATE SET duplicate_count = wa.webhook_events.duplicate_count + 1
  RETURNING event_id, processing_status, received_at, (xmax = 0) INTO v_id, v_status, v_received, v_inserted;

  v_should := v_inserted OR v_status = 'failed'
              OR (v_status IN ('received', 'processing') AND v_received < now() - interval '10 minutes');
  IF v_should THEN
    UPDATE wa.webhook_events SET processing_status = 'processing', attempts = attempts + 1,
           n8n_execution_id = COALESCE(p->>'n8n_execution_id', n8n_execution_id)
     WHERE event_id = v_id;
  END IF;
  IF v_inserted AND p ? 'payload' AND jsonb_typeof(p->'payload') = 'object' THEN
    INSERT INTO wa.webhook_payloads(event_id, payload, expires_at) VALUES (v_id, p->'payload', now() + make_interval(days => v_days));
    UPDATE wa.webhook_events SET payload_reference = 'webhook_payloads:' || v_id WHERE event_id = v_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'event_id', v_id, 'is_duplicate', NOT v_inserted,
                            'should_process', v_should, 'previous_status', CASE WHEN v_inserted THEN NULL ELSE v_status END);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_mark_webhook_event(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
BEGIN
  UPDATE wa.webhook_events
     SET processing_status = p->>'status',
         last_error   = CASE WHEN p->>'status' = 'failed' THEN wa.sanitize_text(p->>'error') ELSE last_error END,
         processed_at = CASE WHEN p->>'status' IN ('processed', 'ignored') THEN now() ELSE processed_at END
   WHERE event_id = (p->>'event_id')::bigint;
  RETURN jsonb_build_object('ok', FOUND, 'event_id', p->>'event_id', 'status', p->>'status');
END $$;

-- =====================================================================
-- BOOKING STATE MACHINE  (single source of truth for appointment status)
-- Input = canonical booking built from the AUTHORITATIVE Cal.com GET response.
-- Output.action tells the router which patient workflow to run:
--   send_confirmation | send_cancellation | send_reschedule | none
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_apply_booking_state(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_clinic bigint;
  c wa.clinic_config;
  d wa.doctors;
  a wa.appointments;
  o wa.appointments;
  v_uid text      := NULLIF(btrim(p->>'booking_uid'), '');
  v_from_uid text := NULLIF(btrim(p->>'rescheduled_from_uid'), '');
  v_to_uid text   := NULLIF(btrim(p->>'rescheduled_to_uid'), '');
  v_raw text      := lower(COALESCE(p->>'booking_status', ''));
  v_status text;
  v_start timestamptz; v_end timestamptz; v_src_ts timestamptz; v_tz text;
  v_phone text; v_email text; v_name text; v_patient bigint;
  v_is_test boolean := COALESCE((p->>'is_test')::boolean, false);
  v_consent text := lower(COALESCE(p->>'whatsapp_consent', ''));
  v_fb_consent text := lower(COALESCE(p->>'feedback_consent', ''));   -- separate opt-in for the (marketing) feedback request
  v_exists boolean; v_prev text := NULL; v_old_id bigint := NULL; v_old_notified boolean := false;
  v_action text := 'none'; v_reason text := NULL; v_sched boolean := false; v_cancelled int := 0;
  v_appt_id bigint; v_version int;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'MISSING_BOOKING_UID'); END IF;

  -- The Cal.com event type identifies the doctor, and the doctor identifies the clinic.
  SELECT * INTO d FROM wa.doctors WHERE calcom_event_type_id = NULLIF(p->>'event_type_id', '')::bigint AND active;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_EVENT_TYPE', 'event_type_id', p->>'event_type_id');
  END IF;
  v_clinic := d.clinic_id;
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = v_clinic;
  IF NOT c.active THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_INACTIVE', 'clinic_id', v_clinic); END IF;

  BEGIN
    v_start  := (p->>'start')::timestamptz;
    v_end    := (p->>'end')::timestamptz;
    v_src_ts := NULLIF(p->>'source_updated_at', '')::timestamptz;
  EXCEPTION WHEN others THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_TIME');
  END;
  IF v_start IS NULL OR v_end IS NULL OR v_end <= v_start THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_TIME');
  END IF;

  v_tz := COALESCE(NULLIF(p->>'timezone', ''), c.timezone);
  BEGIN PERFORM now() AT TIME ZONE v_tz; EXCEPTION WHEN others THEN v_tz := c.timezone; END;

  v_status := CASE v_raw WHEN 'accepted' THEN 'confirmed' WHEN 'confirmed' THEN 'confirmed'
                         WHEN 'pending' THEN 'pending' WHEN 'awaiting_host' THEN 'pending'
                         WHEN 'cancelled' THEN 'cancelled' WHEN 'canceled' THEN 'cancelled'
                         WHEN 'rejected' THEN 'rejected' END;
  IF v_status IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_BOOKING_STATUS', 'booking_status', v_raw); END IF;
  IF v_status = 'cancelled' AND v_to_uid IS NOT NULL THEN v_status := 'rescheduled'; END IF;

  -- patient + consent
  v_phone   := wa.normalize_phone(p->>'attendee_phone', c.default_country_code);
  v_email   := lower(NULLIF(btrim(p->>'attendee_email'), ''));
  v_name    := left(COALESCE(NULLIF(btrim(p->>'attendee_name'), ''), 'Patient'), 120);
  -- 2026-12-01 (audit #14): the name of the person THIS appointment is for (may differ from the phone owner)
  v_patient := wa.upsert_patient(v_clinic, v_name, v_phone, v_email, v_is_test);
  -- The booking form answer is the patient's choice at the moment they BOOKED. Only a booking we see for the
  -- first time records it: a later cancel / reschedule / re-delivery of an OLD booking replays that old answer,
  -- and must never overwrite a newer choice (2026-11-15 bug: cancelling an old test booking whose form said
  -- "no" revoked the "yes" given on a newer booking, so its reminder was skipped).
  PERFORM 1 FROM wa.appointments WHERE booking_id = v_uid;
  IF NOT FOUND THEN
    IF v_consent IN ('true', 'yes', 'granted', '1') THEN
      PERFORM wa.record_consent(v_patient, 'appointment_updates', 'granted', 'calcom_booking_field', 'Booking form WhatsApp consent', 'calcom');
    ELSIF v_consent IN ('false', 'no', 'revoked', '0') THEN
      PERFORM wa.record_consent(v_patient, 'appointment_updates', 'revoked', 'calcom_booking_field', 'Booking form WhatsApp consent declined', 'calcom');
    END IF;
    IF v_fb_consent IN ('true', 'yes', 'granted', '1') THEN
      PERFORM wa.record_consent(v_patient, 'feedback', 'granted', 'calcom_booking_field', 'Booking form feedback consent', 'calcom');
    ELSIF v_fb_consent IN ('false', 'no', 'revoked', '0') THEN
      PERFORM wa.record_consent(v_patient, 'feedback', 'revoked', 'calcom_booking_field', 'Booking form feedback consent declined', 'calcom');
    END IF;
  END IF;

  SELECT * INTO a FROM wa.appointments WHERE booking_id = v_uid FOR UPDATE;
  v_exists := FOUND;
  IF v_exists AND a.clinic_id <> v_clinic THEN   -- booking uid already belongs to another clinic: never cross tenants
    RETURN jsonb_build_object('ok', false, 'error', 'BOOKING_CLINIC_MISMATCH');
  END IF;

  IF v_exists THEN
    v_prev := a.status; v_appt_id := a.appointment_id; v_version := a.schedule_version;

    IF v_src_ts IS NOT NULL AND a.source_updated_at IS NOT NULL AND v_src_ts < a.source_updated_at THEN
      v_reason := 'STALE_EVENT';
    ELSIF a.status IN ('cancelled', 'rescheduled', 'completed', 'no_show', 'rejected') AND v_status IN ('pending', 'confirmed') THEN
      v_reason := 'TERMINAL_STATE';
    ELSIF a.status IN ('completed', 'no_show') AND v_status IN ('cancelled', 'rejected', 'rescheduled') THEN
      v_reason := 'TERMINAL_STATE';
    ELSIF a.status = 'rescheduled' AND v_status IN ('cancelled', 'rescheduled') THEN
      v_reason := 'NO_CHANGE';
    ELSIF a.status = v_status AND a.appointment_start = v_start AND a.appointment_end = v_end THEN
      v_reason := 'NO_CHANGE';
      IF a.status = 'confirmed' AND NOT a.confirmation_notified THEN   -- earlier run stopped before notifying
        v_action := 'send_confirmation'; v_sched := true; v_reason := 'RETRY_UNNOTIFIED';
      END IF;
    ELSIF v_status = 'confirmed' THEN
      IF a.status = 'confirmed' THEN          -- time moved in place (same uid)
        v_cancelled := wa.cancel_pending_jobs(a.appointment_id, 'TIME_CHANGED');
        v_version := a.schedule_version + 1;
        v_action := CASE WHEN a.confirmation_notified THEN 'send_reschedule' ELSE 'send_confirmation' END;
      ELSE
        v_action := 'send_confirmation';
      END IF;
      v_sched := true;
    ELSIF v_status IN ('cancelled', 'rejected') THEN
      v_cancelled := wa.cancel_pending_jobs(a.appointment_id, 'APPOINTMENT_' || upper(v_status));
      v_version := a.schedule_version + 1;
      v_action := CASE WHEN a.confirmation_notified AND a.status = 'confirmed' THEN 'send_cancellation' ELSE 'none' END;
    ELSIF v_status = 'rescheduled' THEN
      v_cancelled := wa.cancel_pending_jobs(a.appointment_id, 'APPOINTMENT_RESCHEDULED');
      v_version := a.schedule_version + 1;
    END IF;

    IF v_reason IS NULL OR v_reason = 'RETRY_UNNOTIFIED' THEN
      UPDATE wa.appointments
         SET status = v_status, appointment_start = v_start, appointment_end = v_end,
             appointment_timezone = v_tz, schedule_version = v_version,
             rescheduled_to_booking_id = COALESCE(v_to_uid, rescheduled_to_booking_id),
             attendee_name = COALESCE(NULLIF(v_name, 'Patient'), attendee_name),
             source_updated_at = GREATEST(COALESCE(v_src_ts, source_updated_at), source_updated_at)
       WHERE appointment_id = a.appointment_id;
    ELSIF v_src_ts IS NOT NULL AND v_reason = 'NO_CHANGE' THEN
      UPDATE wa.appointments SET source_updated_at = GREATEST(v_src_ts, COALESCE(source_updated_at, v_src_ts))
       WHERE appointment_id = a.appointment_id;
    END IF;

  ELSE
    v_version := 1;
    IF v_from_uid IS NOT NULL THEN
      SELECT * INTO o FROM wa.appointments WHERE booking_id = v_from_uid AND clinic_id = v_clinic FOR UPDATE;
      IF FOUND THEN
        v_old_id := o.appointment_id; v_old_notified := o.confirmation_notified;
        v_version := o.schedule_version + 1;
        IF o.status <> 'rescheduled' THEN
          v_cancelled := wa.cancel_pending_jobs(o.appointment_id, 'APPOINTMENT_RESCHEDULED');
          UPDATE wa.appointments
             SET status = 'rescheduled', rescheduled_to_booking_id = v_uid, schedule_version = schedule_version + 1
           WHERE appointment_id = o.appointment_id;
        END IF;
      END IF;
    END IF;

    INSERT INTO wa.appointments(clinic_id, patient_id, doctor_id, booking_id, calcom_numeric_id, source,
                                appointment_start, appointment_end, appointment_timezone, status, schedule_version,
                                rescheduled_from_booking_id, rescheduled_to_booking_id, source_updated_at, is_test, attendee_name)
    VALUES (v_clinic, v_patient, d.doctor_id, v_uid, NULLIF(p->>'calcom_numeric_id', '')::bigint,
            CASE WHEN v_is_test THEN 'test' ELSE 'calcom' END,
            v_start, v_end, v_tz, v_status, v_version, v_from_uid, v_to_uid, v_src_ts, v_is_test, NULLIF(v_name, 'Patient'))
    RETURNING appointment_id INTO v_appt_id;

    IF v_status = 'confirmed' THEN
      v_action := CASE WHEN v_old_id IS NOT NULL AND v_old_notified THEN 'send_reschedule' ELSE 'send_confirmation' END;
      v_sched := true;
    END IF;
  END IF;

  PERFORM wa.audit(v_clinic, 'booking_state', 'apply_booking_state', 'appointment', v_appt_id::text,
                   jsonb_build_object('booking_uid', v_uid, 'from', v_prev, 'to', v_status, 'action', v_action,
                                      'reason', v_reason, 'jobs_cancelled', v_cancelled, 'event', p->>'trigger_event'));

  RETURN jsonb_build_object(
    'ok', true, 'clinic_id', v_clinic, 'appointment_id', v_appt_id, 'old_appointment_id', v_old_id, 'patient_id', v_patient,
    'doctor_key', d.doctor_key, 'booking_uid', v_uid, 'status', CASE WHEN v_reason IN ('STALE_EVENT','TERMINAL_STATE','NO_CHANGE') THEN v_prev ELSE v_status END,
    'previous_status', v_prev, 'is_new', NOT v_exists, 'action', v_action, 'schedule_reminders', v_sched,
    'reason', v_reason, 'jobs_cancelled', v_cancelled, 'has_phone', v_phone IS NOT NULL,
    'has_consent', wa.has_consent(v_patient, 'appointment_updates'));
END $$;

CREATE OR REPLACE FUNCTION wa.fn_mark_notified(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
BEGIN
  IF p->>'send_status' IN ('accepted', 'duplicate', 'dry_run') THEN
    UPDATE wa.appointments SET confirmation_notified = true WHERE appointment_id = (p->>'appointment_id')::bigint;
    RETURN jsonb_build_object('ok', true, 'notified', true);
  END IF;
  RETURN jsonb_build_object('ok', true, 'notified', false);
END $$;

-- =====================================================================
-- REMINDER SCHEDULING (WA-20)
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_schedule_reminders(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  a wa.appointments;
  v_offsets jsonb; v_policy text; v_lead int; v_max int;
  v_min_offset int;
  r record; v_at timestamptz; v_st text; v_skip text; v_id bigint; v_out jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = (p->>'appointment_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND'); END IF;
  v_offsets := COALESCE(wa.setting('reminder_offsets_minutes', a.clinic_id), '{"reminder_24h":1440,"reminder_2h":120}'::jsonb);
  v_policy  := wa.setting_text('reminder_past_due_policy', 'skip', a.clinic_id);
  v_lead    := wa.setting_int('reminder_min_lead_minutes', 60, a.clinic_id);
  v_max     := wa.setting_int('max_attempts', 5, a.clinic_id);
  IF a.status <> 'confirmed' THEN
    RETURN jsonb_build_object('ok', true, 'created', 0, 'reason', 'NOT_CONFIRMED', 'jobs', '[]'::jsonb);
  END IF;
  SELECT min(value::int) INTO v_min_offset FROM jsonb_each_text(v_offsets);

  FOR r IN SELECT key AS rtype, value::int AS mins FROM jsonb_each_text(v_offsets) ORDER BY value::int DESC LOOP
    v_at := wa.apply_quiet_hours(a.appointment_start - make_interval(mins => r.mins), r.rtype, a.appointment_timezone, a.clinic_id);
    v_st := 'pending'; v_skip := NULL;
    IF v_at <= now() THEN
      IF r.mins > v_min_offset THEN
        v_st := 'skipped'; v_skip := 'PAST_DUE_LATER_REMINDER_COVERS';
      ELSIF v_policy = 'send_now' AND a.appointment_start - now() > make_interval(mins => v_lead) THEN
        v_at := now();
      ELSE
        v_st := 'skipped'; v_skip := 'PAST_DUE_AT_SCHEDULING';
      END IF;
    END IF;
    v_id := NULL;
    INSERT INTO wa.reminder_jobs(appointment_id, reminder_type, scheduled_at, next_attempt_at, status,
                                 schedule_version, max_attempts, skip_reason)
    VALUES (a.appointment_id, r.rtype, v_at, v_at, v_st, a.schedule_version, v_max, v_skip)
    ON CONFLICT (appointment_id, reminder_type, schedule_version) DO NOTHING
    RETURNING id INTO v_id;
    v_out := v_out || jsonb_build_object('reminder_type', r.rtype, 'scheduled_at', v_at, 'status', v_st,
                                         'skip_reason', v_skip, 'job_id', v_id, 'created', v_id IS NOT NULL);
  END LOOP;

  -- LATE_NOTICE (2026-11-26): a booking for TODAY, starting within 3 hours, while its doctor is marked "running late"
  -- (by the front desk, after the other patients were told): tell this patient too, 1 minute after the confirmation.
  -- The send step checks again (still booked, not started, doctor still late) and uses the same message key as the
  -- dashboard button, so nobody gets it twice.
  IF a.appointment_start > now() + interval '10 minutes' AND a.appointment_start <= now() + interval '3 hours'
     AND (a.appointment_start AT TIME ZONE a.appointment_timezone)::date = (now() AT TIME ZONE a.appointment_timezone)::date
     AND to_regprocedure('wa.fn_doctor_status(bigint,text,date)') IS NOT NULL
     AND (wa.fn_doctor_status(a.clinic_id, (SELECT doctor_key FROM wa.doctors WHERE doctor_id = a.doctor_id), NULL)->>'late_minutes') IS NOT NULL THEN
    v_id := NULL;
    INSERT INTO wa.reminder_jobs(appointment_id, reminder_type, scheduled_at, next_attempt_at, status, schedule_version, max_attempts)
    VALUES (a.appointment_id, 'late_notice', now() + interval '1 minute', now() + interval '1 minute', 'pending', a.schedule_version, v_max)
    ON CONFLICT (appointment_id, reminder_type, schedule_version) DO NOTHING
    RETURNING id INTO v_id;
    v_out := v_out || jsonb_build_object('reminder_type', 'late_notice', 'scheduled_at', now() + interval '1 minute', 'status', 'pending',
                                         'job_id', v_id, 'created', v_id IS NOT NULL);
  END IF;
  RETURN jsonb_build_object('ok', true, 'appointment_id', a.appointment_id, 'schedule_version', a.schedule_version,
                            'created', (SELECT count(*) FROM jsonb_array_elements(v_out) x WHERE (x->>'created')::boolean),
                            'jobs', v_out);
END $$;

-- =====================================================================
-- MESSAGE CONTEXT: template + ordered variables for one appointment
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_message_context(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  a wa.appointments; o wa.appointments; pt wa.patients; d wa.doctors; c wa.clinic_config; t wa.whatsapp_templates;
  v_type text := p->>'message_type';
  v_env text;
  v_acc_env text; v_purpose text; v_key text; v_vars jsonb; v_list jsonb := '[]'::jsonb; v_missing text;
  v_fb jsonb; v_btn_on boolean; v_payloads jsonb := '[]'::jsonb;
  f wa.followups;
BEGIN
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = (p->>'appointment_id')::bigint;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND'); END IF;
  v_env := wa.clinic_environment(a.clinic_id);
  v_fb  := COALESCE(wa.setting('feedback', a.clinic_id), '{}'::jsonb);
  SELECT * INTO pt FROM wa.patients WHERE patient_id = a.patient_id;
  SELECT * INTO d  FROM wa.doctors  WHERE doctor_id = a.doctor_id;
  SELECT * INTO c  FROM wa.clinic_config WHERE clinic_id = a.clinic_id;
  SELECT * INTO f  FROM wa.followups WHERE source_appointment_id = a.appointment_id;
  v_btn_on := COALESCE((wa.setting('reply_buttons', a.clinic_id)->>'enabled')::boolean, false);
  IF p ? 'old_appointment_id' AND NULLIF(p->>'old_appointment_id', '') IS NOT NULL THEN
    SELECT * INTO o FROM wa.appointments WHERE appointment_id = (p->>'old_appointment_id')::bigint;
  END IF;

  v_acc_env := CASE WHEN v_env = 'LIVE' THEN 'LIVE' ELSE 'TEST_API' END;
  -- Approved first; among those the clinic's chosen style; an older approved set (e.g. 'classic')
  -- keeps working until the chosen style is approved by Meta.
  SELECT t2.* INTO t FROM wa.whatsapp_templates t2 JOIN wa.whatsapp_accounts acc USING (account_id)
   WHERE acc.clinic_id = a.clinic_id AND acc.environment = v_acc_env AND t2.message_type = v_type
   -- Meta may re-categorise a utility template as MARKETING (~7x the price): for every non-marketing message an
   -- approved UTILITY version always wins, even in another style.
   ORDER BY (t2.approval_status = 'APPROVED') DESC,
            ((t2.category = 'MARKETING') = (v_type = 'feedback_request')) DESC,
            (t2.style = c.message_style) DESC,
            ((jsonb_array_length(t2.buttons) > 0) = v_btn_on) DESC,
            -- a newer wording (name ends in _v2, _v3 ...) replaces the older one as soon as Meta approves it
            COALESCE(substring(t2.template_name FROM '_v([0-9]+)$')::int, 1) DESC,
            t2.updated_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'TEMPLATE_NOT_FOUND', 'message_type', v_type); END IF;

  v_vars := jsonb_build_object(
    -- 2026-12-01 (audit #34): unknown name -> "Hi there", never "Hi Patient"
    'patient_first_name', COALESCE(NULLIF(left(split_part(btrim(COALESCE(NULLIF(btrim(a.attendee_name), ''),
                                          CASE WHEN btrim(pt.full_name) NOT IN ('', 'Patient', 'Unknown', 'Deleted patient') THEN pt.full_name END, '')), ' ', 1), 30),
                                          ''), 'there'),
    'patient_name',       left(COALESCE(NULLIF(btrim(a.attendee_name), ''), pt.full_name), 60),
    'doctor_name',        d.display_name,
    'clinic_name',        c.clinic_name,
    'clinic_phone',       c.clinic_phone_display,
    'clinic_maps_link',   c.clinic_maps_url,
    'appointment_date',   to_char(a.appointment_start AT TIME ZONE a.appointment_timezone, 'Dy, FMDD Mon YYYY'),
    'appointment_time',   to_char(a.appointment_start AT TIME ZONE a.appointment_timezone, 'FMHH12:MI AM'),
    'old_appointment_date', CASE WHEN o.appointment_id IS NOT NULL THEN to_char(o.appointment_start AT TIME ZONE o.appointment_timezone, 'Dy, FMDD Mon YYYY') END,
    'old_appointment_time', CASE WHEN o.appointment_id IS NOT NULL THEN to_char(o.appointment_start AT TIME ZONE o.appointment_timezone, 'FMHH12:MI AM') END,
    'feedback_link',      NULLIF(v_fb->>'link', ''),
    'followup_due_date',  CASE WHEN f.due_date IS NOT NULL THEN to_char(f.due_date, 'Dy, FMDD Mon YYYY') END,
    'booking_link',       wa.doctor_booking_link(a.doctor_id),
    -- 2026-11-25: link to move THIS booking, and values only the caller knows (e.g. delay_minutes for "running late")
    'reschedule_link',    COALESCE(NULLIF(wa.setting('reply_buttons', a.clinic_id)->>'reschedule_base_url', ''), 'https://cal.com/reschedule/') || a.booking_id)
    || COALESCE(p->'extra', '{}'::jsonb);

  SELECT string_agg(n, ',') INTO v_missing FROM unnest(t.variable_names) n WHERE NULLIF(v_vars->>n, '') IS NULL;
  IF v_missing IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'MISSING_TEMPLATE_VARIABLE', 'variables', v_missing, 'template_name', t.template_name);
  END IF;
  SELECT COALESCE(jsonb_agg(v_vars->>n ORDER BY ord), '[]'::jsonb) INTO v_list
    FROM unnest(t.variable_names) WITH ORDINALITY AS u(n, ord);

  -- Quick-reply payloads: ACTION:<appointment_id>, in the template's button order.
  SELECT COALESCE(jsonb_agg((btn.b->>'action') || ':' || a.appointment_id ORDER BY btn.ord), '[]'::jsonb) INTO v_payloads
    FROM jsonb_array_elements(t.buttons) WITH ORDINALITY AS btn(b, ord);

  v_purpose := wa.message_purpose(v_type);
  v_key := COALESCE(NULLIF(p->>'idempotency_key', ''),
             CASE v_type WHEN 'appointment_confirmation' THEN 'confirm:' || a.booking_id
                         WHEN 'appointment_cancelled'    THEN 'cancel:'  || a.booking_id
                         WHEN 'appointment_rescheduled'  THEN 'resched:' || a.booking_id ||
                              CASE WHEN a.rescheduled_from_booking_id IS NULL THEN ':v' || a.schedule_version ELSE '' END
                         ELSE v_type || ':' || a.booking_id END);

  RETURN jsonb_build_object(
    'ok', true, 'clinic_id', a.clinic_id,
    'appointment_id', a.appointment_id, 'booking_id', a.booking_id, 'patient_id', pt.patient_id,
    'patient_name', COALESCE(NULLIF(btrim(a.attendee_name), ''), pt.full_name), 'patient_phone', pt.phone_e164,
    'template_name', t.template_name, 'template_language', t.language, 'template_variables', v_list,
    'clinic_timezone', a.appointment_timezone, 'consent_status', wa.has_consent(pt.patient_id, v_purpose),
    'message_type', v_type, 'message_kind', 'template', 'idempotency_key', v_key, 'environment', v_env,
    'reminder_job_id', NULLIF(p->>'reminder_job_id', '')::bigint, 'is_test', a.is_test, 'button_payloads', v_payloads);
END $$;

-- =====================================================================
-- SHARED MESSAGE ENGINE GATE (WA-02): validation + idempotency
-- decision: SEND | DRY_RUN | BLOCKED | DUPLICATE | UNCERTAIN | IN_PROGRESS
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_prepare_send(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_clinic bigint; c wa.clinic_config; v_appt_clinic bigint;
  v_req text := upper(COALESCE(NULLIF(p->>'environment', ''), 'DRY_RUN'));
  v_cfg text;
  v_env text; v_key text := NULLIF(btrim(p->>'idempotency_key'), '');
  v_kind text := COALESCE(NULLIF(p->>'message_kind', ''), 'template');
  v_type text := COALESCE(NULLIF(p->>'message_type', ''), 'unknown');
  v_vars jsonb := COALESCE(p->'template_variables', '[]'::jsonb);
  v_btns jsonb := COALESCE(p->'button_payloads', '[]'::jsonb);
  v_force boolean := COALESCE((p->>'force_resend')::boolean, false);
  v_reply_key text := p->>'reply_key';
  v_phone text; pt wa.patients; v_pt_found boolean := false; acc wa.whatsapp_accounts; tpl wa.whatsapp_templates;
  lg wa.whatsapp_message_logs; v_has_log boolean := false;
  v_reason text := NULL; v_decision text; v_status text; v_log_id bigint; v_warn jsonb := '[]'::jsonb;
  v_purpose text; v_window timestamptz;
  -- 'staff': the clinic's own reception number (daily follow-up call list). Allowed only for numbers in the
  -- clinic's staff_whatsapp_numbers setting; patient consent rules do not apply to it.
  v_staff boolean := COALESCE(p->>'recipient_kind', '') = 'staff';
BEGIN
  IF wa.env_rank(v_req) IS NULL THEN RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'INVALID_ENVIRONMENT'); END IF;
  IF v_key IS NULL THEN RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'MISSING_IDEMPOTENCY_KEY'); END IF;
  IF jsonb_typeof(v_vars) <> 'array' THEN RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'INVALID_TEMPLATE_VARIABLES'); END IF;

  -- 0) Which clinic is sending? An appointment is authoritative; otherwise the caller's clinic_id.
  v_clinic := NULLIF(p->>'clinic_id', '')::bigint;
  IF NULLIF(p->>'appointment_id', '') IS NOT NULL THEN
    SELECT clinic_id INTO v_appt_clinic FROM wa.appointments WHERE appointment_id = (p->>'appointment_id')::bigint;
    IF v_clinic IS NOT NULL AND v_appt_clinic IS DISTINCT FROM v_clinic THEN
      RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'CLINIC_MISMATCH');
    END IF;
    v_clinic := COALESCE(v_appt_clinic, v_clinic);
  END IF;
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = v_clinic;
  IF NOT FOUND THEN RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'CLINIC_NOT_RESOLVED'); END IF;

  -- The caller may only LOWER the environment. Raising it requires changing the settings.
  v_cfg := wa.clinic_environment(v_clinic);
  v_env := CASE WHEN wa.env_rank(v_req) <= wa.env_rank(v_cfg) THEN v_req ELSE v_cfg END;
  IF v_env <> v_req THEN v_warn := v_warn || to_jsonb('ENVIRONMENT_DOWNGRADED_TO_' || v_env); END IF;

  v_phone := wa.normalize_phone(p->>'patient_phone', COALESCE(c.default_country_code, '91'));
  v_purpose := wa.message_purpose(v_type);

  -- 1) Idempotency first: a key that already produced a message never sends again.
  SELECT * INTO lg FROM wa.whatsapp_message_logs WHERE idempotency_key = v_key AND environment = v_env FOR UPDATE;
  v_has_log := FOUND;
  IF v_has_log AND lg.clinic_id <> v_clinic THEN   -- a key from another clinic is never reused
    RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'IDEMPOTENCY_KEY_OTHER_CLINIC', 'environment', v_env);
  END IF;
  IF v_has_log THEN
    IF lg.message_status IN ('accepted', 'sent', 'delivered', 'read', 'dry_run') THEN
      RETURN jsonb_build_object('decision', 'DUPLICATE', 'reason', 'ALREADY_' || upper(lg.message_status), 'environment', v_env,
                                'log_id', lg.id, 'whatsapp_message_id', lg.whatsapp_message_id);
    ELSIF lg.message_status = 'sending' THEN
      IF lg.request_started_at < now() - make_interval(secs => wa.setting_int('uncertain_after_seconds', 120, v_clinic)) THEN
        UPDATE wa.whatsapp_message_logs SET message_status = 'uncertain', error_class = 'uncertain_delivery' WHERE id = lg.id;
        RETURN jsonb_build_object('decision', 'UNCERTAIN', 'reason', 'PREVIOUS_ATTEMPT_UNRESOLVED', 'environment', v_env, 'log_id', lg.id);
      END IF;
      RETURN jsonb_build_object('decision', 'IN_PROGRESS', 'reason', 'ANOTHER_ATTEMPT_RUNNING', 'environment', v_env, 'log_id', lg.id);
    ELSIF lg.message_status = 'uncertain' AND NOT v_force THEN
      RETURN jsonb_build_object('decision', 'UNCERTAIN', 'reason', 'NEEDS_RECONCILIATION', 'environment', v_env, 'log_id', lg.id);
    ELSIF lg.message_status = 'failed' AND lg.is_retryable IS FALSE AND NOT v_force THEN
      RETURN jsonb_build_object('decision', 'BLOCKED', 'reason', 'PREVIOUS_PERMANENT_FAILURE', 'environment', v_env,
                                'log_id', lg.id, 'error_code', lg.error_code);
    END IF;
  END IF;

  -- 2) Recipient checks
  IF NOT c.active THEN
    v_reason := 'CLINIC_INACTIVE';
  ELSIF v_phone IS NULL THEN
    v_reason := 'INVALID_PHONE';
  ELSIF v_staff THEN
    IF v_kind <> 'template' OR NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(COALESCE(wa.setting('staff_whatsapp_numbers', v_clinic), '[]'::jsonb)) s
          WHERE wa.normalize_phone(s, COALESCE(c.default_country_code, '91')) = v_phone) THEN
      v_reason := 'NOT_STAFF_NUMBER';
    END IF;
  ELSE
    SELECT * INTO pt FROM wa.patients WHERE clinic_id = v_clinic AND phone_e164 = v_phone;
    v_pt_found := FOUND;
    IF v_kind = 'template' THEN
      IF NOT v_pt_found THEN v_reason := 'UNKNOWN_RECIPIENT';
      ELSIF pt.whatsapp_opted_out THEN v_reason := 'OPTED_OUT';
      ELSIF NOT COALESCE((p->>'consent_status')::boolean, false) OR NOT wa.has_consent(pt.patient_id, v_purpose) THEN v_reason := 'NO_CONSENT';
      END IF;
    ELSE  -- free-text service reply: only inside the 24h customer-service window
      IF v_pt_found AND pt.whatsapp_opted_out AND COALESCE(v_reply_key, '') <> 'opt_out_ack' THEN v_reason := 'OPTED_OUT'; END IF;
      v_window := wa.last_inbound_at(v_clinic, v_phone);
      IF v_reason IS NULL AND (v_window IS NULL OR v_window < now() - interval '24 hours') THEN v_reason := 'OUTSIDE_SERVICE_WINDOW'; END IF;
      IF v_reason IS NULL AND COALESCE(NULLIF(btrim(p->>'text_body'), ''), '') = '' THEN v_reason := 'EMPTY_TEXT'; END IF;
    END IF;
  END IF;

  IF v_reason IS NULL AND v_env = 'TEST_API'
     AND NOT (COALESCE(wa.setting('test_recipient_allowlist', v_clinic), '[]'::jsonb) ? v_phone) THEN
    v_reason := 'NOT_IN_TEST_ALLOWLIST';
  END IF;

  -- Monthly budget lock: only OPTIONAL template messages pause when the clinic's limit is reached.
  IF v_reason IS NULL AND v_kind = 'template' AND v_env <> 'DRY_RUN' THEN
    v_reason := wa.budget_block_reason(v_clinic, v_type);
  END IF;

  -- 3) Sending account (always THIS clinic's own WhatsApp number)
  SELECT * INTO acc FROM wa.whatsapp_accounts
   WHERE clinic_id = v_clinic AND environment = CASE WHEN v_env = 'LIVE' THEN 'LIVE' ELSE 'TEST_API' END;
  IF v_env = 'LIVE' AND (NOT wa.clinic_live_enabled(v_clinic) OR acc.live_authorized_at IS NULL) THEN
    v_reason := COALESCE(v_reason, 'LIVE_NOT_AUTHORIZED');
  END IF;
  IF v_env <> 'DRY_RUN' AND acc.account_id IS NULL THEN v_reason := COALESCE(v_reason, 'ACCOUNT_NOT_CONFIGURED'); END IF;
  IF v_env <> 'DRY_RUN' AND acc.account_id IS NOT NULL AND NOT acc.enabled THEN v_reason := COALESCE(v_reason, 'ACCOUNT_DISABLED'); END IF;

  -- 4) Template checks
  IF v_kind = 'template' THEN
    IF acc.account_id IS NOT NULL THEN
      SELECT * INTO tpl FROM wa.whatsapp_templates
       WHERE account_id = acc.account_id AND template_name = p->>'template_name'
         AND language = COALESCE(NULLIF(p->>'template_language', ''), 'en');
    END IF;
    IF tpl.template_id IS NULL THEN
      IF v_env = 'DRY_RUN' THEN v_warn := v_warn || '"TEMPLATE_NOT_IN_DB"'::jsonb;
      ELSE v_reason := COALESCE(v_reason, 'TEMPLATE_NOT_FOUND'); END IF;
    ELSE
      IF tpl.approval_status <> 'APPROVED' THEN
        IF v_env = 'DRY_RUN' THEN v_warn := v_warn || to_jsonb('TEMPLATE_STATUS_' || tpl.approval_status);
        ELSE v_reason := COALESCE(v_reason, 'TEMPLATE_NOT_APPROVED'); END IF;
      END IF;
      IF jsonb_array_length(v_vars) <> cardinality(tpl.variable_names) THEN
        v_reason := COALESCE(v_reason, 'TEMPLATE_VARIABLE_MISMATCH');
      END IF;
      IF jsonb_typeof(v_btns) <> 'array' OR jsonb_array_length(v_btns) <> jsonb_array_length(tpl.buttons)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_btns) x WHERE x !~ '^[A-Z_]+:[0-9]+$') THEN
        v_reason := COALESCE(v_reason, 'TEMPLATE_BUTTON_MISMATCH');
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_vars) x
                WHERE jsonb_typeof(x) <> 'string' OR btrim(x #>> '{}') = ''
                   OR (x #>> '{}') ~ '[\n\t]' OR (x #>> '{}') ~ ' {4,}' OR length(x #>> '{}') > 1024) THEN
      v_reason := COALESCE(v_reason, 'INVALID_TEMPLATE_VARIABLE');
    END IF;
  END IF;

  v_decision := CASE WHEN v_reason IS NOT NULL THEN 'BLOCKED' WHEN v_env = 'DRY_RUN' THEN 'DRY_RUN' ELSE 'SEND' END;
  v_status   := CASE v_decision WHEN 'BLOCKED' THEN 'blocked' WHEN 'DRY_RUN' THEN 'dry_run' ELSE 'sending' END;

  IF v_has_log THEN
    UPDATE wa.whatsapp_message_logs
       SET message_status = v_status, status_rank = 0, attempt_count = attempt_count + 1,
           failure_reason = v_reason, error_code = NULL, error_class = NULL, is_retryable = NULL, http_status = NULL,
           request_started_at = CASE WHEN v_status = 'sending' THEN now() ELSE request_started_at END,
           account_id = acc.account_id, patient_phone = v_phone, patient_id = pt.patient_id
     WHERE id = lg.id RETURNING id INTO v_log_id;
  ELSE
    INSERT INTO wa.whatsapp_message_logs(clinic_id, appointment_id, reminder_job_id, patient_id, patient_phone, message_type,
                                         message_kind, template_name, template_language, environment, account_id,
                                         idempotency_key, message_status, failure_reason, request_started_at)
    VALUES (v_clinic, NULLIF(p->>'appointment_id', '')::bigint, NULLIF(p->>'reminder_job_id', '')::bigint, pt.patient_id,
            v_phone, v_type, v_kind, p->>'template_name', COALESCE(NULLIF(p->>'template_language', ''), 'en'), v_env,
            acc.account_id, v_key, v_status, v_reason, CASE WHEN v_status = 'sending' THEN now() END)
    ON CONFLICT (idempotency_key, environment) DO NOTHING
    RETURNING id INTO v_log_id;
    IF v_log_id IS NULL THEN   -- lost a race with a concurrent caller using the same key
      RETURN jsonb_build_object('decision', 'IN_PROGRESS', 'reason', 'CONCURRENT_ATTEMPT', 'environment', v_env);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'decision', v_decision, 'reason', v_reason, 'environment', v_env, 'log_id', v_log_id, 'warnings', v_warn, 'clinic_id', v_clinic,
    'to', v_phone, 'phone_number_id', acc.phone_number_id, 'graph_api_version', COALESCE(acc.graph_api_version, 'v27.0'),
    'message_kind', v_kind, 'template_name', p->>'template_name',
    'template_language', COALESCE(NULLIF(p->>'template_language', ''), 'en'),
    'template_variables', v_vars, 'button_payloads', CASE WHEN v_kind = 'template' THEN v_btns ELSE '[]'::jsonb END, 'text_body', p->>'text_body',
    'idempotency_key', v_key, 'biz_opaque_callback_data', left(v_key || '|' || v_env, 512));
END $$;

CREATE OR REPLACE FUNCTION wa.fn_complete_send(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE lg wa.whatsapp_message_logs; v_outcome text := p->>'outcome'; v_wamid text := NULLIF(p->>'whatsapp_message_id', '');
BEGIN
  SELECT * INTO lg FROM wa.whatsapp_message_logs WHERE id = (p->>'log_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'LOG_NOT_FOUND'); END IF;

  IF v_outcome = 'accepted' THEN
    UPDATE wa.whatsapp_message_logs
       SET whatsapp_message_id = COALESCE(whatsapp_message_id, v_wamid),
           message_status = CASE WHEN status_rank >= 1 AND message_status <> 'uncertain' THEN message_status ELSE 'accepted' END,
           status_rank = GREATEST(status_rank, 1), accepted_at = COALESCE(accepted_at, now()),
           http_status = NULLIF(p->>'http_status', '')::int, error_code = NULL, error_class = NULL, failure_reason = NULL
     WHERE id = lg.id RETURNING * INTO lg;
  ELSIF v_outcome = 'failed' THEN
    IF lg.message_status IN ('sending', 'uncertain') THEN
      UPDATE wa.whatsapp_message_logs
         SET message_status = 'failed', failed_at = now(), http_status = NULLIF(p->>'http_status', '')::int,
             error_code = p->>'error_code', error_class = p->>'error_class',
             is_retryable = COALESCE((p->>'is_retryable')::boolean, false),
             failure_reason = wa.sanitize_text(p->>'failure_reason')
       WHERE id = lg.id RETURNING * INTO lg;
    END IF;
  ELSIF v_outcome = 'uncertain' THEN
    IF lg.message_status = 'sending' THEN
      UPDATE wa.whatsapp_message_logs
         SET message_status = 'uncertain', error_class = 'uncertain_delivery', failure_reason = wa.sanitize_text(p->>'failure_reason')
       WHERE id = lg.id RETURNING * INTO lg;
      INSERT INTO wa.failed_jobs(clinic_id, workflow_name, error_class, error_code, error_message, is_retryable, context, message_log_id, reminder_job_id)
      VALUES (lg.clinic_id, 'WA-02 Shared WhatsApp Message Engine', 'uncertain_delivery', p->>'error_code',
              wa.sanitize_text(COALESCE(p->>'failure_reason', 'No definite answer from Meta')), false,
              jsonb_build_object('idempotency_key', lg.idempotency_key, 'environment', lg.environment), lg.id, lg.reminder_job_id);
      PERFORM wa.raise_alert(lg.clinic_id, 'warning', 'uncertain_delivery',
              'A WhatsApp send timed out without a definite answer. It will NOT be resent automatically.',
              jsonb_build_object('message_log_id', lg.id), 'uncertain:' || lg.id);
    END IF;
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_OUTCOME');
  END IF;

  IF v_outcome = 'failed' AND p->>'error_class' IN ('authentication', 'authorization', 'template', 'configuration', 'policy') THEN
    PERFORM wa.raise_alert(lg.clinic_id, 'critical', 'send_' || (p->>'error_class'),
            'WhatsApp send failed: ' || (p->>'error_class') || ' error ' || COALESCE(p->>'error_code', '?') || '. Sending is impaired until fixed.',
            jsonb_build_object('message_log_id', lg.id, 'error_code', p->>'error_code'), 'send_' || (p->>'error_class') || ':' || COALESCE(p->>'error_code', '?'));
  END IF;
  RETURN jsonb_build_object('ok', true, 'log_id', lg.id, 'message_status', lg.message_status, 'whatsapp_message_id', lg.whatsapp_message_id);
END $$;

-- =====================================================================
-- META STATUS CALLBACKS (WA-03): monotonic updates + reconciliation
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_apply_message_statuses(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  s jsonb; lg wa.whatsapp_message_logs; v_found boolean; v_new text; v_ts timestamptz; v_rank int;
  v_key text; v_env text; v_matched int := 0; v_unmatched int := 0; v_reconciled int := 0; v_changed int := 0;
  v_err jsonb; v_was text;
BEGIN
  FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(p->'statuses', '[]'::jsonb)) LOOP
    v_new := lower(s->>'status');
    v_ts  := COALESCE(to_timestamp(NULLIF(s->>'timestamp', '')::double precision), now());
    SELECT * INTO lg FROM wa.whatsapp_message_logs WHERE whatsapp_message_id = s->>'id' FOR UPDATE;
    v_found := FOUND;
    IF NOT v_found AND COALESCE(s->>'biz_opaque_callback_data', '') LIKE '%|%' THEN
      v_key := regexp_replace(s->>'biz_opaque_callback_data', '\|[^|]*$', '');
      v_env := regexp_replace(s->>'biz_opaque_callback_data', '^.*\|', '');
      SELECT * INTO lg FROM wa.whatsapp_message_logs
       WHERE idempotency_key = v_key AND environment = v_env AND (whatsapp_message_id IS NULL OR whatsapp_message_id = s->>'id')
       FOR UPDATE;
      v_found := FOUND;
      IF v_found THEN UPDATE wa.whatsapp_message_logs SET whatsapp_message_id = s->>'id' WHERE id = lg.id; END IF;
    END IF;
    IF NOT v_found THEN v_unmatched := v_unmatched + 1; CONTINUE; END IF;
    v_matched := v_matched + 1;
    v_was := lg.message_status;

    -- timestamps are recorded even when callbacks arrive out of order
    UPDATE wa.whatsapp_message_logs SET
      sent_at      = CASE WHEN v_new IN ('sent','delivered','read','played') THEN LEAST(COALESCE(sent_at, v_ts), v_ts) ELSE sent_at END,
      delivered_at = CASE WHEN v_new IN ('delivered','read','played') THEN COALESCE(delivered_at, v_ts) ELSE delivered_at END,
      read_at      = CASE WHEN v_new IN ('read','played') THEN COALESCE(read_at, v_ts) ELSE read_at END,
      pricing_category = COALESCE(s#>>'{pricing,category}', pricing_category)
    WHERE id = lg.id;

    IF v_new = 'failed' THEN
      v_err := s->'errors'->0;
      IF lg.status_rank < 3 THEN
        UPDATE wa.whatsapp_message_logs
           SET message_status = 'failed', failed_at = v_ts, error_code = v_err->>'code', error_class = 'delivery_failed',
               is_retryable = false, failure_reason = wa.sanitize_text(COALESCE(v_err->>'title', '') || ' ' || COALESCE(v_err->>'message', ''))
         WHERE id = lg.id;
        v_changed := v_changed + 1;
        INSERT INTO wa.failed_jobs(clinic_id, workflow_name, error_class, error_code, error_message, is_retryable, context, message_log_id, reminder_job_id)
        VALUES (lg.clinic_id, 'WA-03 Message Status Listener', 'delivery_failed', v_err->>'code', wa.sanitize_text(v_err->>'title'), false,
                jsonb_build_object('message_type', lg.message_type), lg.id, lg.reminder_job_id);
      END IF;
    ELSE
      v_rank := wa.status_rank(v_new);
      IF v_rank > lg.status_rank OR lg.message_status IN ('sending', 'uncertain') THEN
        UPDATE wa.whatsapp_message_logs
           SET message_status = CASE WHEN v_new = 'played' THEN 'read' ELSE v_new END,
               status_rank = GREATEST(v_rank, status_rank), accepted_at = COALESCE(accepted_at, v_ts)
         WHERE id = lg.id;
        v_changed := v_changed + 1;
      END IF;
      IF v_was IN ('sending', 'uncertain') THEN   -- reconciliation: Meta proves the message was accepted
        v_reconciled := v_reconciled + 1;
        UPDATE wa.reminder_jobs SET status = 'sent', message_log_id = lg.id, last_error = NULL
         WHERE id = lg.reminder_job_id AND status IN ('uncertain', 'claimed');
        UPDATE wa.failed_jobs SET status = 'resolved', resolved_at = now(), resolved_by = 'status_webhook_reconciliation'
         WHERE message_log_id = lg.id AND error_class = 'uncertain_delivery' AND status IN ('open', 'replay_requested');
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'matched', v_matched, 'unmatched', v_unmatched, 'changed', v_changed, 'reconciled', v_reconciled);
END $$;

-- =====================================================================
-- CENTRAL DISPATCHER (WA-21)
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_claim_due_jobs(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_worker text := COALESCE(NULLIF(p->>'worker_id', ''), 'worker-' || txid_current()::text);
  v_batch int   := LEAST(GREATEST(COALESCE(NULLIF(p->>'batch_size', '')::int, wa.setting_int('dispatcher_batch_size', 25)), 1), 200);
  v_lease int   := COALESCE(NULLIF(p->>'lease_seconds', '')::int, wa.setting_int('dispatcher_lease_seconds', 600));
  v_jobs jsonb;
BEGIN
  -- One dispatcher serves every clinic; its heartbeat is platform-level.
  INSERT INTO wa.platform_settings(setting_key, setting_value, description)
  VALUES ('dispatcher_heartbeat', to_jsonb(now()), 'Last dispatcher run (written automatically)')
  ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now();

  IF NOT wa.setting_bool('dispatcher_enabled', true) THEN
    RETURN jsonb_build_object('ok', true, 'worker_id', v_worker, 'claimed', 0, 'jobs', '[]'::jsonb, 'reason', 'DISPATCHER_DISABLED');
  END IF;

  WITH due AS (
    SELECT id FROM wa.reminder_jobs
     WHERE status = 'pending' AND next_attempt_at <= now()
     ORDER BY next_attempt_at, id
     LIMIT v_batch
     FOR UPDATE SKIP LOCKED
  ), upd AS (
    UPDATE wa.reminder_jobs j
       SET status = 'claimed', claimed_by = v_worker, claimed_at = now(),
           lease_expires_at = now() + make_interval(secs => v_lease), attempt_count = j.attempt_count + 1
      FROM due WHERE j.id = due.id
    RETURNING j.id AS job_id, j.appointment_id, j.reminder_type, j.schedule_version, j.attempt_count, j.scheduled_at
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(upd) ORDER BY upd.scheduled_at, upd.job_id), '[]'::jsonb) INTO v_jobs FROM upd;

  RETURN jsonb_build_object('ok', true, 'worker_id', v_worker, 'claimed', jsonb_array_length(v_jobs), 'jobs', v_jobs);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_prepare_job(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  j wa.reminder_jobs; a wa.appointments; v_reason text := NULL; v_final text := 'skipped'; v_ctx jsonb;
  v_late jsonb;
  v_type text;
  f wa.followups; v_booked bigint;
  v_delay int;   -- late_notice: the doctor's current delay in minutes
BEGIN
  SELECT * INTO j FROM wa.reminder_jobs WHERE id = (p->>'job_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('decision', 'SKIP', 'reason', 'JOB_NOT_FOUND'); END IF;
  IF j.status <> 'claimed' OR j.claimed_by IS DISTINCT FROM p->>'worker_id' THEN
    RETURN jsonb_build_object('decision', 'SKIP', 'reason', 'NOT_CLAIMED_BY_THIS_WORKER', 'job_id', j.id);
  END IF;
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = j.appointment_id;
  v_late := COALESCE(wa.setting('job_max_lateness_minutes', a.clinic_id),
                     '{"reminder_24h":240,"reminder_2h":45,"post_visit_followup":1440,"feedback_request":2880}'::jsonb);

  IF NOT wa.clinic_is_active(a.clinic_id) THEN
    v_reason := 'CLINIC_INACTIVE';      -- suspended clinic: nothing is sent, job kept as skipped
  ELSIF j.schedule_version <> a.schedule_version THEN
    v_reason := 'SCHEDULE_VERSION_CHANGED'; v_final := 'cancelled';
  ELSIF j.reminder_type IN ('reminder_24h', 'reminder_2h') THEN
    IF a.status <> 'confirmed' THEN v_reason := 'APPOINTMENT_' || upper(a.status); v_final := 'cancelled';
    ELSIF a.appointment_start <= now() + interval '15 minutes' THEN v_reason := 'APPOINTMENT_TOO_SOON';
    END IF;
  ELSIF j.reminder_type = 'late_notice' THEN
    IF a.status <> 'confirmed' THEN v_reason := 'APPOINTMENT_' || upper(a.status); v_final := 'cancelled';
    ELSIF a.appointment_start <= now() THEN v_reason := 'APPOINTMENT_STARTED';
    ELSE
      v_delay := (wa.fn_doctor_status(a.clinic_id, (SELECT doctor_key FROM wa.doctors WHERE doctor_id = a.doctor_id), NULL)->>'late_minutes')::int;
      IF v_delay IS NULL THEN v_reason := 'DOCTOR_NO_LONGER_LATE'; v_final := 'cancelled'; END IF;
    END IF;
  ELSIF a.status <> 'completed' THEN
    v_reason := 'APPOINTMENT_NOT_COMPLETED'; v_final := 'cancelled';
  ELSIF j.reminder_type IN ('followup_reminder', 'followup_last_call') THEN
    -- Follow-up reminders stop as soon as the patient books, taps "No visit needed" or opts out.
    SELECT * INTO f FROM wa.followups WHERE source_appointment_id = a.appointment_id FOR UPDATE;
    v_booked := CASE WHEN f.followup_id IS NOT NULL THEN wa.followup_booked_appt(f.followup_id) END;
    IF f.followup_id IS NULL OR f.status <> 'scheduled' THEN
      v_reason := 'FOLLOWUP_' || upper(COALESCE(f.status, 'missing')); v_final := 'cancelled';
    ELSIF v_booked IS NOT NULL THEN
      UPDATE wa.followups SET status = 'booked', booked_appointment_id = v_booked WHERE followup_id = f.followup_id;
      v_reason := 'FOLLOWUP_BOOKED'; v_final := 'cancelled';
    ELSIF wa.doctor_booking_link(a.doctor_id) IS NULL THEN
      v_reason := 'NO_BOOKING_LINK';   -- reception calls these patients instead (daily call list)
    END IF;
  END IF;
  IF v_reason IS NULL AND now() > j.scheduled_at + make_interval(mins => COALESCE((v_late->>j.reminder_type)::int,
                                                    CASE WHEN j.reminder_type LIKE 'followup%' THEN 1440 ELSE 60 END)) THEN
    v_reason := 'TOO_LATE';
  END IF;

  IF v_reason IS NULL THEN
    v_type := CASE j.reminder_type WHEN 'reminder_24h' THEN 'appointment_reminder_24h'
                                   WHEN 'reminder_2h'  THEN 'appointment_reminder_2h'
                                   WHEN 'late_notice'  THEN 'doctor_running_late'
                                   ELSE j.reminder_type END;
    v_ctx := wa.fn_message_context(jsonb_build_object('appointment_id', a.appointment_id, 'message_type', v_type,
                                                      'reminder_job_id', j.id,
                                                      -- late notice: same key as the dashboard button, so never sent twice
                                                      'idempotency_key', CASE WHEN j.reminder_type = 'late_notice'
                                                          THEN 'late:' || a.booking_id || ':' || to_char((now() AT TIME ZONE a.appointment_timezone)::date, 'YYYYMMDD') || ':' || v_delay
                                                          ELSE j.idempotency_key END,
                                                      'extra', CASE WHEN j.reminder_type = 'late_notice'
                                                          THEN jsonb_build_object('delay_minutes', v_delay::text) ELSE '{}'::jsonb END));
    IF NOT COALESCE((v_ctx->>'ok')::boolean, false) THEN
      RETURN jsonb_build_object('decision', 'ERROR', 'reason', v_ctx->>'error', 'job_id', j.id, 'details', v_ctx);
    END IF;
    RETURN jsonb_build_object('decision', 'SEND', 'job_id', j.id, 'engine_input', v_ctx);
  END IF;

  UPDATE wa.reminder_jobs SET status = v_final, skip_reason = v_reason, lease_expires_at = NULL WHERE id = j.id;
  RETURN jsonb_build_object('decision', 'SKIP', 'reason', v_reason, 'job_id', j.id, 'job_status', v_final);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_complete_job(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  j wa.reminder_jobs; r jsonb := COALESCE(p->'result', '{}'::jsonb);
  v_st text := lower(COALESCE(r->>'status', 'failed')); v_reason text := COALESCE(r->>'reason', r->>'error_code');
  v_new text; v_next timestamptz := NULL; v_retry boolean := false; v_delay numeric;
  v_base int := wa.setting_int('retry_backoff_base_seconds', 60);
  v_cap int  := wa.setting_int('retry_backoff_max_seconds', 3600);
  v_clinic bigint;
BEGIN
  SELECT * INTO j FROM wa.reminder_jobs WHERE id = (p->>'job_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'JOB_NOT_FOUND'); END IF;
  SELECT clinic_id INTO v_clinic FROM wa.appointments WHERE appointment_id = j.appointment_id;
  IF j.status <> 'claimed' OR j.claimed_by IS DISTINCT FROM p->>'worker_id' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_CLAIMED_BY_THIS_WORKER', 'job_status', j.status);
  END IF;

  IF v_st IN ('accepted', 'duplicate') THEN v_new := 'sent';
  ELSIF v_st = 'dry_run' THEN v_new := 'dry_run';
  ELSIF v_st = 'uncertain' THEN v_new := 'uncertain';
  ELSIF v_st = 'in_progress' THEN v_new := 'pending'; v_next := now() + interval '2 minutes';
  ELSIF v_st = 'blocked' THEN
    IF v_reason IN ('INVALID_PHONE','OPTED_OUT','NO_CONSENT','NOT_IN_TEST_ALLOWLIST','UNKNOWN_RECIPIENT','PREVIOUS_PERMANENT_FAILURE',
                    'MONTHLY_BUDGET_REACHED','NOT_STAFF_NUMBER') THEN
      v_new := 'skipped';
    ELSIF v_reason IN ('TEMPLATE_VARIABLE_MISMATCH','INVALID_TEMPLATE_VARIABLE','INVALID_ENVIRONMENT') THEN
      v_new := 'dead';
    ELSE v_retry := true;   -- configuration that an operator can fix (template approval, account, LIVE switch)
    END IF;
  ELSE  -- failed / error
    v_retry := COALESCE((r->>'retryable')::boolean, false);
    IF NOT v_retry THEN v_new := 'dead'; END IF;
  END IF;

  IF v_retry THEN
    IF j.attempt_count >= j.max_attempts THEN
      v_new := 'dead';
    ELSE
      v_new := 'pending';
      v_delay := LEAST(v_cap, v_base * power(2, GREATEST(j.attempt_count - 1, 0))) * (0.8 + random() * 0.4);
      v_next := now() + make_interval(secs => v_delay::double precision);
    END IF;
  END IF;

  UPDATE wa.reminder_jobs
     SET status = v_new, next_attempt_at = COALESCE(v_next, next_attempt_at),
         attempt_count = CASE WHEN v_st = 'in_progress' THEN GREATEST(attempt_count - 1, 0) ELSE attempt_count END,
         message_log_id = COALESCE(NULLIF(r->>'log_id', '')::bigint, message_log_id),
         last_error = CASE WHEN v_new IN ('sent', 'dry_run') THEN NULL ELSE wa.sanitize_text(v_reason) END,
         last_error_code = CASE WHEN v_new IN ('sent', 'dry_run') THEN NULL ELSE r->>'error_code' END,
         skip_reason = CASE WHEN v_new = 'skipped' THEN v_reason ELSE skip_reason END,
         claimed_by = CASE WHEN v_new = 'pending' THEN NULL ELSE claimed_by END,
         lease_expires_at = NULL
   WHERE id = j.id;

  IF v_new = 'dead' THEN
    INSERT INTO wa.failed_jobs(clinic_id, workflow_name, error_class, error_code, error_message, is_retryable, context, reminder_job_id, message_log_id)
    VALUES (v_clinic, 'WA-21 Central Reminder Dispatcher', COALESCE(NULLIF(r->>'error_class', ''), CASE WHEN v_st = 'blocked' THEN 'configuration' ELSE 'unknown' END),
            r->>'error_code', wa.sanitize_text(v_reason), false,
            jsonb_build_object('reminder_type', j.reminder_type, 'attempts', j.attempt_count), j.id, NULLIF(r->>'log_id', '')::bigint);
    PERFORM wa.raise_alert(v_clinic, 'warning', 'reminder_dead', 'A reminder job failed permanently after ' || j.attempt_count || ' attempt(s): ' || COALESCE(v_reason, 'unknown'),
                           jsonb_build_object('reminder_job_id', j.id), 'reminder_dead:' || j.id);
  END IF;
  RETURN jsonb_build_object('ok', true, 'job_id', j.id, 'status', v_new, 'next_attempt_at', v_next);
END $$;

-- Recovers jobs whose worker died (n8n restart, crash) without ever re-sending blindly.
CREATE OR REPLACE FUNCTION wa.fn_recover_stale_claims(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE j wa.reminder_jobs; lg wa.whatsapp_message_logs; v_new text; v_req int := 0; v_sent int := 0; v_unc int := 0; v_logs int := 0; v_watch jsonb;
BEGIN
  FOR j IN SELECT * FROM wa.reminder_jobs WHERE status = 'claimed' AND lease_expires_at < now() ORDER BY id FOR UPDATE SKIP LOCKED LOOP
    SELECT * INTO lg FROM wa.whatsapp_message_logs WHERE idempotency_key = j.idempotency_key
     ORDER BY wa.env_rank(environment) DESC, id DESC LIMIT 1;
    v_new := CASE WHEN lg.id IS NULL THEN 'pending'
                  WHEN lg.message_status IN ('accepted','sent','delivered','read') THEN 'sent'
                  WHEN lg.message_status = 'dry_run' THEN 'dry_run'
                  WHEN lg.message_status IN ('sending','uncertain') THEN 'uncertain'
                  ELSE 'pending' END;
    UPDATE wa.reminder_jobs
       SET status = v_new, claimed_by = NULL, lease_expires_at = NULL, message_log_id = COALESCE(lg.id, message_log_id),
           next_attempt_at = CASE WHEN v_new = 'pending' THEN now() ELSE next_attempt_at END,
           last_error = CASE WHEN v_new = 'uncertain' THEN 'Worker stopped mid-send; delivery unknown' ELSE last_error END
     WHERE id = j.id;
    IF v_new = 'pending' THEN v_req := v_req + 1; ELSIF v_new IN ('sent','dry_run') THEN v_sent := v_sent + 1;
    ELSE
      v_unc := v_unc + 1;
      IF lg.message_status = 'sending' THEN UPDATE wa.whatsapp_message_logs SET message_status = 'uncertain', error_class = 'uncertain_delivery' WHERE id = lg.id; END IF;
      INSERT INTO wa.failed_jobs(clinic_id, workflow_name, error_class, error_message, context, reminder_job_id, message_log_id)
      VALUES ((SELECT clinic_id FROM wa.appointments WHERE appointment_id = j.appointment_id), 'WA-21 Central Reminder Dispatcher',
              'uncertain_delivery', 'Worker lease expired during send', jsonb_build_object('reminder_type', j.reminder_type), j.id, lg.id);
      PERFORM wa.raise_alert((SELECT clinic_id FROM wa.appointments WHERE appointment_id = j.appointment_id), 'warning', 'uncertain_delivery',
                             'A reminder may or may not have been delivered (worker stopped mid-send). Check before replaying.',
                             jsonb_build_object('reminder_job_id', j.id), 'uncertain_job:' || j.id);
    END IF;
  END LOOP;

  -- Non-job sends (confirmations etc.) stuck in 'sending'
  WITH stuck AS (
    UPDATE wa.whatsapp_message_logs SET message_status = 'uncertain', error_class = 'uncertain_delivery'
     WHERE message_status = 'sending' AND request_started_at < now() - interval '10 minutes' AND reminder_job_id IS NULL
    RETURNING id
  ) SELECT count(*) INTO v_logs FROM stuck;
  IF v_logs > 0 THEN
    PERFORM wa.raise_alert(NULL, 'warning', 'uncertain_delivery', v_logs || ' message(s) stuck mid-send were marked uncertain.', '{}'::jsonb, 'stuck_logs:' || to_char(now(), 'YYYYMMDDHH24'));
  END IF;
  -- 2026-11-30 BOOKING_WATCH: bookings whose calendar signal never arrived (no confirmation sent) → alert. Lives in 002b.
  IF to_regprocedure('wa.fn_check_unconfirmed_bookings(integer)') IS NOT NULL THEN
    EXECUTE 'SELECT wa.fn_check_unconfirmed_bookings(5)' INTO v_watch;
  END IF;
  -- 2026-12-01 (audit #13): reminders skipped because the system was off when they were due -> one alarm (lives in 011)
  IF to_regprocedure('wa.fn_alert_late_reminders()') IS NOT NULL THEN
    EXECUTE 'SELECT wa.fn_alert_late_reminders()';
  END IF;
  -- 2026-12-04: unmarked visits count as done after a few hours, so the follow-up still goes out (lives in 013)
  IF to_regprocedure('wa.fn_auto_visit_done()') IS NOT NULL THEN
    EXECUTE 'SELECT wa.fn_auto_visit_done()';
  END IF;
  RETURN jsonb_build_object('ok', true, 'requeued', v_req, 'resolved_sent', v_sent, 'uncertain', v_unc, 'stuck_logs_marked', v_logs,
                            'booking_watch', v_watch);
END $$;

-- =====================================================================
-- CONSULTATION COMPLETION, FOLLOW-UP, FEEDBACK (WA-30/31/32)
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_complete_consultation(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_miss jsonb; a wa.appointments; v_outcome text := COALESCE(NULLIF(p->>'outcome', ''), 'completed'); v_fu jsonb; v_fix boolean;
BEGIN
  IF v_outcome NOT IN ('completed', 'no_show') THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_OUTCOME'); END IF;
  -- Optional: staff already know when the patient must come back ("followup_days": 7, or 0 = not needed).
  IF NULLIF(p->>'followup_days', '') IS NOT NULL AND (p->>'followup_days' !~ '^[0-9]{1,3}$' OR (p->>'followup_days')::int > 366) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_FOLLOWUP_DAYS');
  END IF;
  IF NULLIF(p->>'appointment_id', '') IS NOT NULL THEN
    SELECT * INTO a FROM wa.appointments WHERE appointment_id = (p->>'appointment_id')::bigint FOR UPDATE;
  ELSE
    SELECT * INTO a FROM wa.appointments WHERE booking_id = p->>'booking_uid' FOR UPDATE;
  END IF;
  -- Called from the staff webhook, clinic_id comes from the verified staff token:
  -- a clinic can only complete its OWN appointments (same answer as "not found").
  IF NOT FOUND OR (NULLIF(p->>'clinic_id', '') IS NOT NULL AND a.clinic_id <> (p->>'clinic_id')::bigint) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND');
  END IF;
  -- 2026-12-04 (db/013): a visit the SYSTEM marked done (nobody tapped a button) may still be corrected to no_show
  v_fix := a.status = 'completed' AND COALESCE(a.completed_by, '') LIKE 'auto:%' AND v_outcome = 'no_show';
  IF a.status IN ('completed', 'no_show') AND NOT v_fix THEN
    RETURN jsonb_build_object('ok', true, 'changed', false, 'appointment_id', a.appointment_id, 'status', a.status, 'reason', 'ALREADY_RECORDED');
  END IF;
  IF a.status <> 'confirmed' AND NOT v_fix THEN
    RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_CONFIRMED', 'status', a.status);
  END IF;
  IF a.appointment_start > now() + interval '30 minutes' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_STARTED');
  END IF;
  PERFORM wa.cancel_pending_jobs(a.appointment_id, 'CONSULTATION_' || upper(v_outcome));
  UPDATE wa.appointments
     SET status = v_outcome, completed_at = COALESCE(NULLIF(p->>'completed_at', '')::timestamptz, now()),
         completed_by = left(COALESCE(p->>'completed_by', 'staff'), 80)
   WHERE appointment_id = a.appointment_id;
  PERFORM wa.audit(a.clinic_id, COALESCE(p->>'completed_by', 'staff'), 'consultation_' || v_outcome, 'appointment', a.appointment_id::text, '{}'::jsonb);
  IF v_outcome = 'completed' AND NULLIF(p->>'followup_days', '') IS NOT NULL THEN
    v_fu := wa.followup_set(a.appointment_id, (p->>'followup_days')::int, 'staff');
  END IF;
  IF v_outcome = 'no_show' AND COALESCE((wa.setting('missed_message', a.clinic_id)->>'enabled')::boolean, true) THEN
    v_miss := wa.fn_message_context(jsonb_build_object('appointment_id', a.appointment_id, 'message_type', 'appointment_missed',
                                                       'idempotency_key', 'missed:' || a.booking_id));
    IF NOT COALESCE((v_miss->>'ok')::boolean, false) OR NOT COALESCE((v_miss->>'consent_status')::boolean, false) THEN v_miss := NULL; END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'changed', true, 'appointment_id', a.appointment_id, 'status', v_outcome, 'followup', v_fu,
                            'missed_message', v_miss);
END $$;

CREATE OR REPLACE FUNCTION wa.schedule_after_visit(p_appt bigint, p_type text, p_setting text, p_default jsonb, p_purpose text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE a wa.appointments; v_at timestamptz; v_id bigint; v_recent int; p_cfg jsonb;
BEGIN
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = p_appt FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND'); END IF;
  p_cfg := COALESCE(wa.setting(p_setting, a.clinic_id), p_default);
  IF NOT COALESCE((p_cfg->>'enabled')::boolean, false) THEN RETURN jsonb_build_object('ok', true, 'scheduled', false, 'reason', 'DISABLED'); END IF;
  IF a.status <> 'completed' THEN RETURN jsonb_build_object('ok', true, 'scheduled', false, 'reason', 'NOT_COMPLETED'); END IF;
  IF NOT wa.has_consent(a.patient_id, p_purpose) THEN RETURN jsonb_build_object('ok', true, 'scheduled', false, 'reason', 'NO_CONSENT'); END IF;
  SELECT count(*) INTO v_recent FROM wa.reminder_jobs rj JOIN wa.appointments x USING (appointment_id)
   WHERE x.patient_id = a.patient_id AND rj.reminder_type = p_type AND rj.appointment_id <> a.appointment_id
     AND rj.status IN ('pending', 'claimed', 'sent')
     AND rj.scheduled_at > now() - make_interval(days => COALESCE((p_cfg->>'min_interval_days')::int, 7));
  IF v_recent > 0 THEN RETURN jsonb_build_object('ok', true, 'scheduled', false, 'reason', 'RECENT_' || upper(p_type) || '_EXISTS'); END IF;

  v_at := wa.apply_quiet_hours(COALESCE(a.completed_at, now()) + make_interval(hours => COALESCE((p_cfg->>'delay_hours')::int, 24)),
                               p_type, a.appointment_timezone, a.clinic_id);
  INSERT INTO wa.reminder_jobs(appointment_id, reminder_type, scheduled_at, next_attempt_at, schedule_version, max_attempts)
  VALUES (a.appointment_id, p_type, v_at, v_at, a.schedule_version, wa.setting_int('max_attempts', 5, a.clinic_id))
  ON CONFLICT (appointment_id, reminder_type, schedule_version) DO NOTHING RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'scheduled', v_id IS NOT NULL, 'job_id', v_id, 'scheduled_at', v_at,
                            'reason', CASE WHEN v_id IS NULL THEN 'ALREADY_SCHEDULED' END);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_schedule_followup(p jsonb) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT wa.schedule_after_visit((p->>'appointment_id')::bigint, 'post_visit_followup',
         'followup', '{"enabled":true,"delay_hours":2,"min_interval_days":7}'::jsonb, 'appointment_updates')
$$;

CREATE OR REPLACE FUNCTION wa.fn_schedule_feedback(p jsonb) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT wa.schedule_after_visit((p->>'appointment_id')::bigint, 'feedback_request',
         'feedback', '{"enabled":false}'::jsonb, 'feedback')
$$;

-- =====================================================================
-- FOLLOW-UP TRACKING: patient (or staff) sets when to come back → max 2 reminders → daily call list
-- =====================================================================
-- A booking made after the visit counts as "the follow-up was booked" (whoever booked it, however).
CREATE OR REPLACE FUNCTION wa.followup_booked_appt(p_followup bigint) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT x.appointment_id
    FROM wa.followups f
    JOIN wa.appointments src ON src.appointment_id = f.source_appointment_id
    JOIN wa.appointments x   ON x.patient_id = f.patient_id AND x.clinic_id = f.clinic_id
   WHERE f.followup_id = p_followup
     AND x.appointment_id <> f.source_appointment_id
     AND x.status IN ('pending', 'confirmed', 'completed')
     AND x.appointment_start > src.appointment_start
     AND x.created_at >= COALESCE(src.completed_at, src.appointment_start) - interval '2 hours'
   ORDER BY x.appointment_start LIMIT 1
$$;

-- p_days: 7 / 14 / 30 / 90 ..., 0 = "No visit needed". p_by: 'patient' (button tap) | 'staff' (WA-30).
-- Re-choosing replaces the plan (unsent reminders are re-created); a booked follow-up is never changed.
CREATE OR REPLACE FUNCTION wa.followup_set(p_appt bigint, p_days int, p_by text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  a wa.appointments; f wa.followups; cfg jsonb; v_due date; v_tz text; v_time time; v_max int;
  v_at1 timestamptz; v_at2 timestamptz; v_booked bigint; v_jobs int := 0; v_id bigint;
BEGIN
  IF p_days IS NULL OR p_days < 0 OR p_days > 366 OR p_by NOT IN ('patient', 'staff') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT');
  END IF;
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = p_appt FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND'); END IF;
  IF a.status <> 'completed' THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_COMPLETED'); END IF;
  cfg := COALESCE(wa.setting('followup_tracking', a.clinic_id), '{}'::jsonb);
  IF NOT COALESCE((cfg->>'enabled')::boolean, false) THEN RETURN jsonb_build_object('ok', false, 'error', 'FOLLOWUP_TRACKING_DISABLED'); END IF;

  SELECT * INTO f FROM wa.followups WHERE source_appointment_id = p_appt FOR UPDATE;
  -- Booked stays booked only while that booking is still active (a cancelled follow-up booking re-opens it).
  IF f.status = 'booked' AND EXISTS (SELECT 1 FROM wa.appointments x WHERE x.appointment_id = f.booked_appointment_id
                                       AND x.status IN ('pending', 'confirmed', 'completed')) THEN
    RETURN jsonb_build_object('ok', true, 'changed', false, 'status', 'booked', 'followup_id', f.followup_id);
  END IF;

  v_tz := a.appointment_timezone;
  v_due := CASE WHEN p_days > 0 THEN (COALESCE(a.completed_at, a.appointment_start) AT TIME ZONE v_tz)::date + p_days END;
  INSERT INTO wa.followups(clinic_id, patient_id, doctor_id, source_appointment_id, interval_days, due_date, status, chosen_by, chosen_at, is_test)
  VALUES (a.clinic_id, a.patient_id, a.doctor_id, a.appointment_id, NULLIF(p_days, 0), v_due,
          CASE WHEN p_days = 0 THEN 'not_needed' ELSE 'scheduled' END, p_by, now(), a.is_test)
  ON CONFLICT (source_appointment_id) DO UPDATE
     SET interval_days = EXCLUDED.interval_days, due_date = EXCLUDED.due_date, status = EXCLUDED.status,
         chosen_by = EXCLUDED.chosen_by, chosen_at = EXCLUDED.chosen_at, call_listed_at = NULL
  RETURNING * INTO f;

  -- Forget reminders of an earlier choice that were never sent; a reminder that WAS sent is never sent again.
  DELETE FROM wa.reminder_jobs
   WHERE appointment_id = p_appt AND reminder_type IN ('followup_reminder', 'followup_last_call')
     AND status IN ('pending', 'cancelled', 'skipped') AND message_log_id IS NULL;

  IF p_days = 0 THEN
    RETURN jsonb_build_object('ok', true, 'changed', true, 'status', 'not_needed', 'followup_id', f.followup_id);
  END IF;

  -- Already booked (e.g. at the reception desk right after the visit)?
  v_booked := wa.followup_booked_appt(f.followup_id);
  IF v_booked IS NOT NULL THEN
    UPDATE wa.followups SET status = 'booked', booked_appointment_id = v_booked WHERE followup_id = f.followup_id;
    RETURN jsonb_build_object('ok', true, 'changed', true, 'status', 'booked', 'followup_id', f.followup_id, 'due_date', v_due);
  END IF;

  -- The patient's own tap is their explicit request for these reminders.
  IF p_by = 'patient' THEN
    PERFORM wa.record_consent(a.patient_id, 'followup', 'granted', 'inbound_message',
                              'Patient chose when to come back (WhatsApp button)', 'patient');
  END IF;

  v_time := COALESCE(NULLIF(cfg->>'send_time', ''), '10:00')::time;
  v_max  := wa.setting_int('max_attempts', 5, a.clinic_id);
  v_at1 := ((v_due - COALESCE((cfg->>'remind_days_before')::int, 2)) + v_time) AT TIME ZONE v_tz;
  IF v_at1 < now() + interval '5 minutes' THEN v_at1 := now() + interval '5 minutes'; END IF;
  v_at1 := wa.apply_quiet_hours(v_at1, 'post_visit_followup', v_tz, a.clinic_id);
  v_at2 := ((v_due + COALESCE((cfg->>'last_call_days_after')::int, 1)) + v_time) AT TIME ZONE v_tz;
  IF v_at2 < v_at1 + interval '1 day' THEN v_at2 := v_at1 + interval '1 day'; END IF;
  v_at2 := wa.apply_quiet_hours(v_at2, 'post_visit_followup', v_tz, a.clinic_id);

  INSERT INTO wa.reminder_jobs(appointment_id, reminder_type, scheduled_at, next_attempt_at, schedule_version, max_attempts)
  VALUES (a.appointment_id, 'followup_reminder', v_at1, v_at1, a.schedule_version, v_max)
  ON CONFLICT (appointment_id, reminder_type, schedule_version) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN v_jobs := v_jobs + 1; END IF;
  v_id := NULL;
  INSERT INTO wa.reminder_jobs(appointment_id, reminder_type, scheduled_at, next_attempt_at, schedule_version, max_attempts)
  VALUES (a.appointment_id, 'followup_last_call', v_at2, v_at2, a.schedule_version, v_max)
  ON CONFLICT (appointment_id, reminder_type, schedule_version) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN v_jobs := v_jobs + 1; END IF;

  RETURN jsonb_build_object('ok', true, 'changed', true, 'status', 'scheduled', 'followup_id', f.followup_id,
                            'due_date', v_due, 'reminder_at', v_at1, 'last_call_at', v_at2, 'jobs_created', v_jobs);
END $$;

-- Monthly budget lock. NULL = may send. Only OPTIONAL types are ever paused; alerts once per month.
CREATE OR REPLACE FUNCTION wa.budget_block_reason(p_clinic bigint, p_type text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE cfg jsonb := COALESCE(wa.setting('message_budget', p_clinic), '{}'::jsonb); v_limit int; v_used int; v_tz text; v_month text;
BEGIN
  IF jsonb_typeof(cfg->'monthly_limit') IS DISTINCT FROM 'number' THEN RETURN NULL; END IF;
  v_limit := (cfg->>'monthly_limit')::int;
  SELECT COALESCE(timezone, 'Asia/Kolkata') INTO v_tz FROM wa.clinic_config WHERE clinic_id = p_clinic;
  v_month := to_char(now() AT TIME ZONE v_tz, 'YYYY-MM');
  SELECT count(*) INTO v_used FROM wa.whatsapp_message_logs
   WHERE clinic_id = p_clinic AND message_kind = 'template' AND environment <> 'DRY_RUN'
     AND message_status IN ('sending', 'accepted', 'sent', 'delivered', 'read', 'uncertain')
     AND created_at >= (date_trunc('month', now() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;
  IF v_used >= v_limit * COALESCE((cfg->>'alert_at_percent')::int, 80) / 100.0 THEN
    PERFORM wa.raise_alert(p_clinic, 'warning', 'message_budget_high',
            'WhatsApp messages this month: ' || v_used || ' of ' || v_limit || '. Optional messages pause at the limit.',
            jsonb_build_object('used', v_used, 'limit', v_limit), 'budget_high:' || p_clinic || ':' || v_month);
  END IF;
  IF v_used >= v_limit AND COALESCE(cfg->'optional_types', '["feedback_request","followup_last_call"]'::jsonb) ? p_type THEN
    PERFORM wa.raise_alert(p_clinic, 'warning', 'message_budget_reached',
            'Monthly WhatsApp limit reached (' || v_limit || '). Optional messages are paused until next month; appointment messages still go.',
            jsonb_build_object('used', v_used, 'limit', v_limit), 'budget_reached:' || p_clinic || ':' || v_month);
    RETURN 'MONTHLY_BUDGET_REACHED';
  END IF;
  RETURN NULL;
END $$;

-- WA-22: once a day per clinic (after call_list_hour, clinic time), the follow-ups that are
-- call_list_days_after their due date and still not booked → ONE WhatsApp to the clinic's reception number(s).
-- Returns WA-02 inputs. A clinic that already got today's list is skipped. p.force = true ignores the hour (tests).
CREATE OR REPLACE FUNCTION wa.fn_followup_call_lists(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; cfg jsonb; v_staff jsonb; v_today date; v_key text; v_env text; t wa.whatsapp_templates;
  r record; v_lines text[] := '{}'; v_ids bigint[] := '{}'; v_list text; v_more int; v_out jsonb := '[]'::jsonb;
  v_booked bigint; v_max int; s text; v_phone text; v_clinics int := 0;
BEGIN
  FOR c IN SELECT * FROM wa.clinic_config WHERE active ORDER BY clinic_id LOOP
    cfg := COALESCE(wa.setting('followup_tracking', c.clinic_id), '{}'::jsonb);
    v_staff := COALESCE(wa.setting('staff_whatsapp_numbers', c.clinic_id), '[]'::jsonb);
    CONTINUE WHEN NOT COALESCE((cfg->>'enabled')::boolean, false) OR jsonb_array_length(v_staff) = 0;
    CONTINUE WHEN NOT COALESCE((p->>'force')::boolean, false)
              AND extract(hour FROM now() AT TIME ZONE c.timezone) < COALESCE((cfg->>'call_list_hour')::int, 10);
    v_today := (now() AT TIME ZONE c.timezone)::date;
    v_key := 'calllist:' || c.clinic_id || ':' || v_today;
    CONTINUE WHEN EXISTS (SELECT 1 FROM wa.whatsapp_message_logs WHERE idempotency_key LIKE v_key || ':%'
                                                                   AND message_status NOT IN ('blocked', 'failed'));
    v_env := wa.clinic_environment(c.clinic_id);
    SELECT t2.* INTO t FROM wa.whatsapp_templates t2 JOIN wa.whatsapp_accounts acc USING (account_id)
     WHERE acc.clinic_id = c.clinic_id AND acc.environment = CASE WHEN v_env = 'LIVE' THEN 'LIVE' ELSE 'TEST_API' END
       AND t2.message_type = 'staff_call_list'
     ORDER BY (t2.approval_status = 'APPROVED') DESC, t2.updated_at DESC LIMIT 1;
    CONTINUE WHEN t.template_id IS NULL AND v_env <> 'DRY_RUN';

    v_lines := '{}'; v_ids := '{}'; v_more := 0; v_list := '';
    v_max := COALESCE((cfg->>'max_call_list_entries')::int, 25);
    FOR r IN SELECT f.followup_id, f.due_date, COALESCE(NULLIF(btrim(src.attendee_name), ''), pt.full_name) AS full_name, pt.phone_e164, d.display_name
               FROM wa.followups f JOIN wa.patients pt USING (patient_id) JOIN wa.doctors d USING (doctor_id)
               LEFT JOIN wa.appointments src ON src.appointment_id = f.source_appointment_id
              WHERE f.clinic_id = c.clinic_id
                AND (f.status = 'scheduled'
                     -- 2026-12-01 (audit #12): listed before, but that day's list never reached reception (blocked / failed /
                     -- never sent) -> list again, so nobody silently drops out
                     OR (f.status = 'missed' AND f.call_listed_at > now() - interval '7 days'
                         AND NOT EXISTS (SELECT 1 FROM wa.whatsapp_message_logs l
                                          WHERE l.idempotency_key LIKE 'calllist:' || c.clinic_id || ':' || (f.call_listed_at AT TIME ZONE c.timezone)::date || ':%'
                                            AND l.message_status IN ('accepted', 'sent', 'delivered', 'read', 'dry_run', 'sending')))
                     -- the follow-up was booked but that booking was later cancelled / missed: reception should call
                     OR (f.status = 'booked' AND NOT EXISTS (SELECT 1 FROM wa.appointments x WHERE x.appointment_id = f.booked_appointment_id
                                                               AND x.status IN ('pending', 'confirmed', 'completed'))))
                AND f.due_date + COALESCE((cfg->>'call_list_days_after')::int, 3) <= v_today
              ORDER BY f.due_date, f.followup_id
              FOR UPDATE OF f LOOP
      v_booked := wa.followup_booked_appt(r.followup_id);
      IF v_booked IS NOT NULL THEN
        UPDATE wa.followups SET status = 'booked', booked_appointment_id = v_booked WHERE followup_id = r.followup_id;
        CONTINUE;
      END IF;
      s := (cardinality(v_lines) + 1) || ') ' || left(btrim(r.full_name), 40) || ', +' || COALESCE(r.phone_e164, 'no number') ||
           ', ' || r.display_name || ', due ' || to_char(r.due_date, 'Dy FMDD Mon');
      IF cardinality(v_lines) >= v_max OR length(array_to_string(v_lines || s, ' | ')) > 900 THEN
        v_more := v_more + 1;   -- stays 'scheduled': listed on a later day
      ELSE
        v_lines := v_lines || s; v_ids := v_ids || r.followup_id;
      END IF;
    END LOOP;
    CONTINUE WHEN cardinality(v_lines) = 0;
    v_list := array_to_string(v_lines, ' | ') || CASE WHEN v_more > 0 THEN ' | +' || v_more || ' more tomorrow' ELSE '' END;
    UPDATE wa.followups SET status = 'missed', call_listed_at = now() WHERE followup_id = ANY (v_ids);
    v_clinics := v_clinics + 1;

    FOR s IN SELECT jsonb_array_elements_text(v_staff) LOOP
      v_phone := wa.normalize_phone(s, COALESCE(c.default_country_code, '91'));
      CONTINUE WHEN v_phone IS NULL;
      v_out := v_out || jsonb_build_object(
        'clinic_id', c.clinic_id, 'patient_phone', v_phone, 'recipient_kind', 'staff',
        'message_kind', 'template', 'message_type', 'staff_call_list',
        'template_name', COALESCE(t.template_name, 'staff_call_list_professional'), 'template_language', COALESCE(t.language, 'en'),
        'template_variables', jsonb_build_array(c.clinic_name, cardinality(v_lines)::text, v_list),
        'button_payloads', '[]'::jsonb, 'consent_status', true, 'environment', v_env,
        'idempotency_key', v_key || ':' || v_phone);
    END LOOP;
    PERFORM wa.audit(c.clinic_id, 'system', 'followup_call_list', 'clinic', c.clinic_id::text,
                     jsonb_build_object('patients', cardinality(v_lines), 'more', v_more));
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'clinics', v_clinics, 'sends', v_out);
END $$;

-- WA-23: patients whose WhatsApp message needs a person (open staff escalations) → ONE WhatsApp per run to the
-- clinic's reception number(s), listing name, number, time and what they wrote. Each escalation is listed once
-- (staff_notified_at). Nothing during the clinic's quiet hours (reception closed): the night's messages go in the
-- first run after quiet hours. Only escalations newer than staff_alerts.max_age_hours. p.force = true ignores quiet hours.
CREATE OR REPLACE FUNCTION wa.fn_staff_escalation_alerts(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; cfg jsonb; v_staff jsonb; q jsonb; v_t time; v_s time; v_e time; v_env text; t wa.whatsapp_templates;
  r record; v_lines text[]; v_ids bigint[]; v_phones text[]; v_more int; v_max int; s text; v_txt text; v_list text;
  v_phone text; v_out jsonb := '[]'::jsonb; v_clinics int := 0; v_last bigint; v_owner jsonb;
BEGIN
  -- 2026-12-01 (audit #6/#26): the "needs a person" list closes itself (function in 011), so it never grows forever
  IF to_regprocedure('wa.fn_auto_close_escalations()') IS NOT NULL THEN
    EXECUTE 'SELECT wa.fn_auto_close_escalations()';
  END IF;
  FOR c IN SELECT * FROM wa.clinic_config WHERE active ORDER BY clinic_id LOOP
    cfg := COALESCE(wa.setting('staff_alerts', c.clinic_id), '{}'::jsonb);
    v_staff := COALESCE(wa.setting('staff_whatsapp_numbers', c.clinic_id), '[]'::jsonb);
    CONTINUE WHEN NOT COALESCE((cfg->>'enabled')::boolean, true) OR jsonb_array_length(v_staff) = 0;
    IF NOT COALESCE((p->>'force')::boolean, false) THEN
      q := wa.setting('quiet_hours', c.clinic_id);
      IF q IS NOT NULL AND COALESCE((q->>'enabled')::boolean, false) THEN
        v_s := (q->>'start')::time; v_e := (q->>'end')::time; v_t := (now() AT TIME ZONE c.timezone)::time;
        CONTINUE WHEN CASE WHEN v_s > v_e THEN (v_t >= v_s OR v_t < v_e) ELSE (v_t >= v_s AND v_t < v_e) END;
      END IF;
    END IF;
    v_env := wa.clinic_environment(c.clinic_id);
    t := NULL;
    SELECT t2.* INTO t FROM wa.whatsapp_templates t2 JOIN wa.whatsapp_accounts acc USING (account_id)
     WHERE acc.clinic_id = c.clinic_id AND acc.environment = CASE WHEN v_env = 'LIVE' THEN 'LIVE' ELSE 'TEST_API' END
       AND t2.message_type = 'staff_patient_needs_help'
     ORDER BY (t2.approval_status = 'APPROVED') DESC, t2.updated_at DESC LIMIT 1;
    -- no approved template yet → wait (escalations stay un-notified and go out once it is approved)
    CONTINUE WHEN v_env <> 'DRY_RUN' AND (t.template_id IS NULL OR t.approval_status <> 'APPROVED');

    v_lines := '{}'; v_ids := '{}'; v_phones := '{}'; v_more := 0; v_last := 0;
    v_max := COALESCE((cfg->>'max_entries')::int, 10);
    FOR r IN SELECT e.id, e.created_at, e.reason, pt.full_name, COALESCE(pt.phone_e164, im.from_phone) AS phone,
                    im.text_body, im.message_type
               FROM wa.staff_escalations e
               LEFT JOIN wa.patients pt ON pt.patient_id = e.patient_id
               LEFT JOIN wa.inbound_messages im ON im.id = e.inbound_message_id
              WHERE e.clinic_id = c.clinic_id AND e.status = 'open' AND e.staff_notified_at IS NULL
                AND e.created_at > now() - make_interval(hours => COALESCE((cfg->>'max_age_hours')::int, 24))
              ORDER BY (e.reason = 'emergency') DESC, e.id
              FOR UPDATE OF e LOOP
      IF r.phone IS NOT NULL AND r.phone = ANY (v_phones) THEN   -- same patient twice: listed once
        v_ids := v_ids || r.id; v_last := greatest(v_last, r.id); CONTINUE;
      END IF;
      -- 2026-12-01 (audit #26): reception was already told about this patient in the last 2 hours and has not
      -- closed it yet -> no new WhatsApp for every extra message (emergencies always go out)
      IF r.reason <> 'emergency' AND r.phone IS NOT NULL AND EXISTS (
           SELECT 1 FROM wa.staff_escalations e2 LEFT JOIN wa.patients p2 ON p2.patient_id = e2.patient_id
                    LEFT JOIN wa.inbound_messages i2 ON i2.id = e2.inbound_message_id
            WHERE e2.clinic_id = c.clinic_id AND e2.id <> r.id AND e2.status <> 'resolved'
              AND e2.staff_notified_at > now() - interval '2 hours'
              AND COALESCE(p2.phone_e164, i2.from_phone) = r.phone) THEN
        UPDATE wa.staff_escalations SET staff_notified_at = now() WHERE id = r.id;
        CONTINUE;
      END IF;
      v_txt := CASE WHEN r.reason = 'booking_not_confirmed'
                    THEN 'BOOKING NOT CONFIRMED: booked in the calendar but no confirmation was sent, please call to confirm (see dashboard alert)'
                    WHEN NULLIF(btrim(COALESCE(r.text_body, '')), '') IS NOT NULL
                    THEN '"' || left(regexp_replace(btrim(r.text_body), '\s+', ' ', 'g'), 80)
                         || CASE WHEN length(btrim(r.text_body)) > 80 THEN '…' ELSE '' END || '"'
                    WHEN r.message_type IS NOT NULL THEN '(sent a ' || r.message_type || ')'
                    ELSE '(needs help)' END;
      s := (cardinality(v_lines) + 1) || ') ' || CASE WHEN r.reason = 'emergency' THEN 'EMERGENCY, call now: ' ELSE '' END || COALESCE(NULLIF(left(regexp_replace(btrim(COALESCE(r.full_name, '')), '\s+', ' ', 'g'), 40), ''), 'Name unknown')
           || ', +' || COALESCE(r.phone, 'no number') || ', ' || to_char(r.created_at AT TIME ZONE c.timezone, 'FMHH12:MI AM') || ': ' || v_txt;
      IF cardinality(v_lines) >= v_max OR length(array_to_string(v_lines || s, ' | ')) > 900 THEN
        v_more := v_more + 1;   -- stays un-notified: goes in the next run
      ELSE
        v_lines := v_lines || s; v_ids := v_ids || r.id; v_last := greatest(v_last, r.id);
        IF r.phone IS NOT NULL THEN v_phones := v_phones || r.phone; END IF;
      END IF;
    END LOOP;
    CONTINUE WHEN cardinality(v_lines) = 0;
    v_list := array_to_string(v_lines, ' | ') || CASE WHEN v_more > 0 THEN ' | +' || v_more || ' more in the next message' ELSE '' END;
    UPDATE wa.staff_escalations SET staff_notified_at = now() WHERE id = ANY (v_ids);
    v_clinics := v_clinics + 1;

    FOR s IN SELECT jsonb_array_elements_text(v_staff) LOOP
      v_phone := wa.normalize_phone(s, COALESCE(c.default_country_code, '91'));
      CONTINUE WHEN v_phone IS NULL;
      v_out := v_out || jsonb_build_object(
        'clinic_id', c.clinic_id, 'patient_phone', v_phone, 'recipient_kind', 'staff',
        'message_kind', 'template', 'message_type', 'staff_patient_needs_help',
        'template_name', COALESCE(t.template_name, 'staff_patient_needs_help_professional'), 'template_language', COALESCE(t.language, 'en'),
        'template_variables', jsonb_build_array(c.clinic_name, cardinality(v_lines)::text, v_list),
        'button_payloads', '[]'::jsonb, 'consent_status', true, 'environment', v_env,
        'idempotency_key', 'staffalert:' || c.clinic_id || ':' || v_last || ':' || v_phone);
    END LOOP;
    PERFORM wa.audit(c.clinic_id, 'system', 'staff_escalation_alert', 'clinic', c.clinic_id::text,
                     jsonb_build_object('patients', cardinality(v_lines), 'more', v_more));
  END LOOP;
  -- 2026-12-01 (audit #4/#37): new CRITICAL system alarms to the owner's WhatsApp, same run (function in 010)
  IF to_regprocedure('wa.fn_owner_alert_sends(jsonb)') IS NOT NULL THEN
    EXECUTE 'SELECT wa.fn_owner_alert_sends($1)' INTO v_owner USING p;
    v_out := v_out || COALESCE(v_owner->'sends', '[]'::jsonb);
  END IF;
  RETURN jsonb_build_object('ok', true, 'clinics', v_clinics, 'sends', v_out);
END $$;

-- VOICE RECEPTIONIST: who is calling? (caller ID → known patient?) so the agent can greet a returning patient by
-- first name and suggest the same doctor, and skip questions. Returns only the first name, the last doctor and up to
-- 3 upcoming appointments of THIS clinic. p: {clinic_slug, phone}
CREATE OR REPLACE FUNCTION wa.fn_voice_caller_info(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE c wa.clinic_config; v_phone text; pt wa.patients; v_first text; v_last record; v_up jsonb; v_msg text; v_wa boolean;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_slug = COALESCE(NULLIF(p->>'clinic_slug', ''), 'pilot-clinic') AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  v_phone := wa.normalize_phone(p->>'phone', COALESCE(c.default_country_code, '91'));
  IF v_phone IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'known', false, 'message', 'No caller number. Treat as a new caller: ask their name and mobile number.');
  END IF;
  SELECT * INTO pt FROM wa.patients WHERE clinic_id = c.clinic_id AND phone_e164 = v_phone;
  IF NOT FOUND OR NULLIF(btrim(COALESCE(pt.full_name, '')), '') IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'known', false, 'caller_phone', '+' || v_phone,
      'message', 'New caller. Ask only their name. Their number is already known (do not ask for it).');
  END IF;
  v_first := split_part(regexp_replace(btrim(pt.full_name), '\s+', ' ', 'g'), ' ', 1);
  SELECT d.doctor_key, d.display_name INTO v_last FROM wa.appointments a JOIN wa.doctors d USING (doctor_id)
   WHERE a.patient_id = pt.patient_id AND a.status IN ('confirmed', 'completed', 'pending')
   ORDER BY a.appointment_start DESC LIMIT 1;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('doctor', x.display_name, 'doctor_id', x.doctor_key,
           'day', to_char(x.appointment_start AT TIME ZONE c.timezone, 'FMDay, FMDD FMMonth'),
           'time', to_char(x.appointment_start AT TIME ZONE c.timezone, 'HH24:MI'), 'booking_uid', x.booking_id) ORDER BY x.appointment_start), '[]'::jsonb)
    INTO v_up
    FROM (SELECT a.*, d.display_name, d.doctor_key FROM wa.appointments a JOIN wa.doctors d USING (doctor_id)
           WHERE a.patient_id = pt.patient_id AND a.status IN ('confirmed', 'pending') AND a.appointment_start > now()
           ORDER BY a.appointment_start LIMIT 3) x;
  v_wa := NOT pt.whatsapp_opted_out AND wa.has_consent(pt.patient_id, 'appointment_updates');
  v_msg := 'Returning patient: greet them as ' || v_first || '. Their number is known (do not ask for it).';
  IF v_last.display_name IS NOT NULL THEN
    v_msg := v_msg || ' Last doctor: ' || v_last.display_name || ' (doctor_id ' || v_last.doctor_key || '); suggest the same doctor.';
  END IF;
  IF jsonb_array_length(v_up) > 0 THEN
    v_msg := v_msg || ' They already have ' || jsonb_array_length(v_up) || ' upcoming appointment(s): '
             || (SELECT string_agg((e->>'doctor') || ' on ' || (e->>'day') || ' at ' || (e->>'time'), '; ') FROM jsonb_array_elements(v_up) e)
             || '. If they call about it, use those details.';
  END IF;
  RETURN jsonb_build_object('ok', true, 'known', true, 'first_name', v_first, 'caller_phone', '+' || v_phone,
    'last_doctor_id', v_last.doctor_key, 'last_doctor', v_last.display_name, 'upcoming', v_up,
    'whatsapp_already_on', v_wa, 'message', v_msg);
END $$;

-- =====================================================================
-- INBOUND MESSAGES (WA-05): opt-out / opt-in / confirm / escalate
-- Classification is done in n8n (keyword rules); actions are atomic here.
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_record_inbound(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_clinic bigint; c wa.clinic_config; m jsonb; v_phone text; v_pid bigint; v_in_id bigint;
  v_cls text; v_reply text; v_esc bigint; v_appt bigint; v_ts timestamptz; v_out jsonb := '[]'::jsonb;
  v_texts jsonb; v_reply_text text; v_auto boolean; v_cool int; v_store boolean; v_pnid text;
  v_btn_appt bigint; ba wa.appointments; v_btn_cfg jsonb; v_handled boolean; v_action text; v_link text;
  v_fu_choice text; v_fu jsonb; v_fu_date text;
BEGIN
  FOR m IN SELECT * FROM jsonb_array_elements(COALESCE(p->'messages', '[]'::jsonb)) LOOP
    -- The WhatsApp number the patient wrote TO identifies the clinic.
    v_pnid := COALESCE(NULLIF(m->>'phone_number_id', ''), NULLIF(p->>'phone_number_id', ''));
    SELECT acc.clinic_id INTO v_clinic FROM wa.whatsapp_accounts acc WHERE acc.phone_number_id = v_pnid;
    IF v_clinic IS NULL THEN
      v_out := v_out || jsonb_build_object('id', m->>'id', 'duplicate', false, 'ignored', true, 'reason', 'UNKNOWN_PHONE_NUMBER_ID');
      PERFORM wa.raise_alert(NULL, 'warning', 'unknown_phone_number_id',
              'Inbound WhatsApp message for a number that is not connected to any clinic: ' || COALESCE(v_pnid, 'none'),
              jsonb_build_object('phone_number_id', v_pnid), 'unknown_pnid:' || COALESCE(v_pnid, 'none'));
      CONTINUE;
    END IF;
    SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = v_clinic;
    v_texts := COALESCE(wa.setting('reply_texts', v_clinic), '{}'::jsonb);
    v_auto  := wa.setting_bool('inbound_auto_replies_enabled', true, v_clinic) AND c.active;
    v_cool  := wa.setting_int('handoff_ack_cooldown_hours', 12, v_clinic);
    v_store := wa.setting_bool('inbound_store_text', true, v_clinic);

    v_phone := wa.normalize_phone('+' || regexp_replace(COALESCE(m->>'from', ''), '^\+', ''), c.default_country_code);
    IF v_phone IS NULL OR COALESCE(m->>'id', '') = '' THEN CONTINUE; END IF;
    v_ts := COALESCE(to_timestamp(NULLIF(m->>'timestamp', '')::double precision), now());
    v_cls := COALESCE(NULLIF(m->>'classification', ''), 'unknown');
    v_reply := NULL; v_esc := NULL; v_appt := NULL; v_handled := false; v_action := NULL; v_link := NULL; ba := NULL;
    v_fu_choice := NULL; v_fu := NULL; v_fu_date := NULL;
    v_btn_appt := CASE WHEN COALESCE(m->>'button_appointment_id', '') ~ '^[0-9]{1,18}$' THEN (m->>'button_appointment_id')::bigint END;

    SELECT patient_id INTO v_pid FROM wa.patients WHERE clinic_id = v_clinic AND phone_e164 = v_phone;

    INSERT INTO wa.inbound_messages(clinic_id, whatsapp_message_id, from_phone, patient_id, message_type, text_body,
                                    button_payload, classification, received_at, appointment_id)
    VALUES (v_clinic, m->>'id', v_phone, v_pid, COALESCE(m->>'type', 'unknown'),
            CASE WHEN v_store THEN left(m->>'text', 2000) END, left(m->>'button_payload', 256), v_cls, v_ts, v_btn_appt)
    ON CONFLICT (whatsapp_message_id) DO NOTHING RETURNING id INTO v_in_id;
    IF v_in_id IS NULL THEN
      v_out := v_out || jsonb_build_object('id', m->>'id', 'duplicate', true); CONTINUE;
    END IF;

    IF v_pid IS NOT NULL THEN
      UPDATE wa.patients SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, v_ts), v_ts) WHERE patient_id = v_pid;
    END IF;

    -- Quick-reply button tap on a reminder: acts on exactly the appointment in the payload, and only if that
    -- appointment belongs to THIS patient at THIS clinic (a forwarded or forged payload does nothing).
    IF v_btn_appt IS NOT NULL AND v_cls IN ('confirm', 'cancel_request', 'reschedule_request') THEN
      v_handled := true;
      v_btn_cfg := COALESCE(wa.setting('reply_buttons', v_clinic), '{}'::jsonb);
      IF v_pid IS NOT NULL THEN
        SELECT * INTO ba FROM wa.appointments WHERE appointment_id = v_btn_appt AND clinic_id = v_clinic AND patient_id = v_pid FOR UPDATE;
      END IF;
      IF ba.appointment_id IS NULL OR ba.status <> 'confirmed' OR ba.appointment_start <= now() THEN
        v_reply := 'appointment_not_active';
      ELSE
        v_appt := ba.appointment_id;
        IF v_cls = 'confirm' THEN
          UPDATE wa.appointments SET patient_confirmed_at = COALESCE(patient_confirmed_at, now()) WHERE appointment_id = ba.appointment_id;
          v_reply := 'confirm_ack';
        ELSIF v_cls = 'cancel_request' AND COALESCE(v_btn_cfg->>'cancel_mode', 'auto') = 'auto' THEN
          -- WA-05 cancels the booking in Cal.com; Cal.com's BOOKING_CANCELLED webhook then sends the normal cancellation template.
          v_action := 'calcom_cancel';
        ELSIF v_cls = 'reschedule_request' AND COALESCE(v_btn_cfg->>'reschedule_mode', 'link') = 'link' THEN
          v_link := COALESCE(NULLIF(v_btn_cfg->>'reschedule_base_url', ''), 'https://cal.com/reschedule/') || ba.booking_id;
          v_reply := 'reschedule_link';
        ELSE   -- staff mode: a person handles it
          INSERT INTO wa.staff_escalations(clinic_id, patient_id, appointment_id, inbound_message_id, reason)
          VALUES (v_clinic, v_pid, ba.appointment_id, v_in_id, v_cls) RETURNING id INTO v_esc;
          PERFORM wa.raise_alert(v_clinic, 'info', 'patient_needs_staff', 'A patient tapped ' || v_cls || ' on a reminder.',
                                 jsonb_build_object('escalation_id', v_esc), 'escalation:' || v_pid || ':' || to_char(now(), 'YYYYMMDDHH24MI'));
          v_reply := CASE WHEN v_cls = 'cancel_request' THEN 'cancel_staff_ack' ELSE 'reschedule_staff_ack' END;
        END IF;
        PERFORM wa.audit(v_clinic, 'patient', 'button_' || v_cls, 'appointment', ba.appointment_id::text,
                         jsonb_build_object('inbound_id', v_in_id, 'action', v_action));
      END IF;
    END IF;

    -- Follow-up button (post-visit message or a follow-up reminder): FU_<CHOICE>:<appointment_id>.
    -- Only the patient's OWN completed visit at THIS clinic can be changed (forwarded/forged payloads do nothing).
    IF v_btn_appt IS NOT NULL AND v_cls = 'followup_choice' THEN
      v_handled := true;
      v_fu_choice := substring(upper(COALESCE(m->>'button_payload', '')) FROM '^(FU_[A-Z_]+):');
      IF v_pid IS NOT NULL THEN
        SELECT * INTO ba FROM wa.appointments WHERE appointment_id = v_btn_appt AND clinic_id = v_clinic AND patient_id = v_pid;
      END IF;
      IF ba.appointment_id IS NULL OR ba.status <> 'completed' OR v_fu_choice IS NULL THEN
        v_reply := 'appointment_not_active';
      ELSE
        v_appt := ba.appointment_id;
        v_fu := wa.followup_set(ba.appointment_id,
                  CASE v_fu_choice WHEN 'FU_WEEK' THEN 7 WHEN 'FU_TWO_WEEKS' THEN 14 WHEN 'FU_MONTH' THEN 30
                                   WHEN 'FU_THREE_MONTHS' THEN 90 WHEN 'FU_NONE' THEN 0 END, 'patient');
        IF NOT COALESCE((v_fu->>'ok')::boolean, false) THEN
          v_reply := 'appointment_not_active';
        ELSIF v_fu->>'status' = 'not_needed' THEN
          v_reply := 'followup_not_needed';
        ELSIF v_fu->>'status' = 'scheduled' THEN
          v_reply := 'followup_set';
          v_fu_date := to_char((v_fu->>'due_date')::date, 'Dy, FMDD Mon YYYY');
        ELSIF v_fu->>'status' = 'booked' THEN
          -- The patient already has their next visit: no reminders needed, but a tap always gets an answer.
          v_reply := 'followup_already_booked';
          SELECT to_char(x.appointment_start AT TIME ZONE x.appointment_timezone, 'Dy, FMDD Mon "at" FMHH12:MI AM') INTO v_fu_date
            FROM wa.followups fx JOIN wa.appointments x ON x.appointment_id = fx.booked_appointment_id
           WHERE fx.followup_id = (v_fu->>'followup_id')::bigint;
        END IF;
        PERFORM wa.audit(v_clinic, 'patient', 'followup_' || lower(v_fu_choice), 'appointment', ba.appointment_id::text,
                         jsonb_build_object('inbound_id', v_in_id, 'result', v_fu->>'status'));
      END IF;
    END IF;

    -- EMERGENCY (2026-11-24): words that may mean a medical emergency. Always answered at once (108), never by the AI,
    -- and staff are alerted immediately (WA-05 starts WA-23 straight away, also at night).
    IF NOT v_handled AND v_cls = 'emergency' THEN
      v_handled := true; v_action := 'emergency';
      SELECT appointment_id INTO v_appt FROM wa.appointments
       WHERE patient_id = v_pid AND status IN ('confirmed', 'pending') AND appointment_start > now() - interval '1 day'
       ORDER BY appointment_start LIMIT 1;
      INSERT INTO wa.staff_escalations(clinic_id, patient_id, appointment_id, inbound_message_id, reason)
      VALUES (v_clinic, v_pid, v_appt, v_in_id, 'emergency') RETURNING id INTO v_esc;
      PERFORM wa.raise_alert(v_clinic, 'critical', 'patient_emergency',
              'A patient wrote words that may mean a medical emergency. They were told to call 108. Please call them now (number in the staff WhatsApp list and on the dashboard).',
              jsonb_build_object('escalation_id', v_esc), 'emergency:' || v_in_id);
      v_reply := 'emergency_ack';
    END IF;

    -- DPDP (2026-11-24): "MY DATA" / "DELETE MY DATA" → a data request with a due date for the front desk (one open per kind).
    IF NOT v_handled AND v_cls IN ('data_access', 'data_erasure') THEN
      v_handled := true; v_action := v_cls;
      IF NOT EXISTS (SELECT 1 FROM wa.data_requests WHERE clinic_id = v_clinic AND phone_e164 = v_phone AND status = 'open'
                        AND kind = CASE v_cls WHEN 'data_access' THEN 'access' ELSE 'erasure' END) THEN
        INSERT INTO wa.data_requests(clinic_id, patient_id, phone_e164, kind, source, inbound_message_id)
        VALUES (v_clinic, v_pid, v_phone, CASE v_cls WHEN 'data_access' THEN 'access' ELSE 'erasure' END, 'whatsapp', v_in_id);
        PERFORM wa.raise_alert(v_clinic, 'warning', 'data_request', 'A patient asked ' || CASE v_cls WHEN 'data_access' THEN 'for a copy of their data' ELSE 'to delete their data' END
                || ' on WhatsApp. Answer it on the dashboard within 7 days.', jsonb_build_object('inbound_id', v_in_id), 'data_request:' || v_in_id);
      END IF;
      v_reply := CASE v_cls WHEN 'data_access' THEN 'data_access_ack' ELSE 'data_erasure_ack' END;
    END IF;

    -- WhatsApp AI receptionist (WA-40): typed messages that used to go to staff are answered by the AI.
    -- STOP / START, button taps, reactions and media keep their fixed handling. A bare "yes / ok" goes to the AI
    -- only while a chat with it is going on (otherwise it confirms the reminder, as before).
    IF NOT v_handled AND v_store AND c.active AND COALESCE(m->>'type', '') = 'text' AND NULLIF(btrim(m->>'text'), '') IS NOT NULL
       AND wa.ai_enabled(v_clinic)
       AND (v_cls IN ('unknown', 'human', 'cancel_request', 'reschedule_request')
            OR (v_cls = 'confirm' AND EXISTS (SELECT 1 FROM wa.ai_conversations ac
                                              WHERE ac.clinic_id = v_clinic AND ac.patient_phone = v_phone
                                                AND ac.last_activity_at > now() - interval '60 minutes'))) THEN
      v_handled := true; v_action := 'ai_turn';
      UPDATE wa.inbound_messages SET ai_state = 'pending' WHERE id = v_in_id;
    END IF;

    IF v_handled THEN
      NULL;
    ELSIF v_cls = 'opt_out' THEN
      IF v_pid IS NULL THEN   -- honour opt-out even from unknown numbers
        INSERT INTO wa.patients(clinic_id, full_name, phone_e164, whatsapp_opted_out, opted_out_at, last_inbound_at)
        VALUES (v_clinic, 'Unknown', v_phone, true, now(), v_ts) RETURNING patient_id INTO v_pid;
        UPDATE wa.inbound_messages SET patient_id = v_pid WHERE id = v_in_id;
      ELSE
        UPDATE wa.patients SET whatsapp_opted_out = true, opted_out_at = now() WHERE patient_id = v_pid;
      END IF;
      PERFORM wa.record_consent(v_pid, 'appointment_updates', 'revoked', 'inbound_message', 'Patient sent an opt-out keyword', 'patient');
      PERFORM wa.record_consent(v_pid, 'feedback', 'revoked', 'inbound_message', 'Patient sent an opt-out keyword', 'patient');
      PERFORM wa.record_consent(v_pid, 'followup', 'revoked', 'inbound_message', 'Patient sent an opt-out keyword', 'patient');
      UPDATE wa.followups SET status = 'cancelled' WHERE patient_id = v_pid AND status = 'scheduled';
      UPDATE wa.reminder_jobs rj SET status = 'cancelled', skip_reason = 'PATIENT_OPTED_OUT'
        FROM wa.appointments x WHERE rj.appointment_id = x.appointment_id AND x.patient_id = v_pid AND rj.status = 'pending';
      PERFORM wa.audit(v_clinic, 'patient', 'opt_out', 'patient', v_pid::text, jsonb_build_object('inbound_id', v_in_id));
      v_reply := 'opt_out_ack';
    ELSIF v_cls = 'opt_in' AND v_pid IS NOT NULL THEN
      UPDATE wa.patients SET whatsapp_opted_out = false, opted_out_at = NULL WHERE patient_id = v_pid;
      PERFORM wa.record_consent(v_pid, 'appointment_updates', 'granted', 'inbound_message', 'Patient sent an opt-in keyword', 'patient');
      PERFORM wa.audit(v_clinic, 'patient', 'opt_in', 'patient', v_pid::text, jsonb_build_object('inbound_id', v_in_id));
      v_reply := 'opt_in_ack';
    ELSIF v_cls = 'confirm' AND v_pid IS NOT NULL THEN
      SELECT appointment_id INTO v_appt FROM wa.appointments
       WHERE patient_id = v_pid AND status = 'confirmed' AND appointment_start > now()
         AND appointment_start < now() + interval '8 days'
       ORDER BY appointment_start LIMIT 1;
      IF v_appt IS NOT NULL THEN
        UPDATE wa.appointments SET patient_confirmed_at = now() WHERE appointment_id = v_appt;
        v_reply := 'confirm_ack';
      ELSE
        v_cls := 'unknown';
      END IF;
    END IF;

    IF NOT v_handled AND v_cls <> 'ignored' AND (v_cls NOT IN ('opt_out', 'opt_in', 'confirm') OR (v_cls = 'opt_in' AND v_pid IS NULL)) THEN
      SELECT appointment_id INTO v_appt FROM wa.appointments
       WHERE patient_id = v_pid AND status IN ('confirmed', 'pending') AND appointment_start > now() - interval '1 day'
       ORDER BY appointment_start LIMIT 1;
      INSERT INTO wa.staff_escalations(clinic_id, patient_id, appointment_id, inbound_message_id, reason)
      VALUES (v_clinic, v_pid, v_appt, v_in_id, v_cls) RETURNING id INTO v_esc;
      PERFORM wa.raise_alert(v_clinic, 'info', 'patient_needs_staff', 'A patient message needs a staff reply (' || v_cls || ').',
                             jsonb_build_object('escalation_id', v_esc), 'escalation:' || COALESCE(v_pid::text, v_phone) || ':' || to_char(now(), 'YYYYMMDDHH24'));
      IF NOT EXISTS (SELECT 1 FROM wa.inbound_messages
                      WHERE clinic_id = v_clinic AND from_phone = v_phone AND reply_key = 'handoff_ack' AND received_at > now() - make_interval(hours => v_cool)) THEN
        v_reply := 'handoff_ack';
      END IF;
    END IF;

    IF NOT v_auto AND NOT (v_reply IN ('emergency_ack', 'data_access_ack', 'data_erasure_ack') AND c.active) THEN v_reply := NULL; END IF;   -- the 108 answer always goes
    v_reply_text := NULL;
    IF v_reply IS NOT NULL THEN
      v_reply_text := replace(replace(replace(COALESCE(v_texts->>v_reply, ''), '{clinic_name}', c.clinic_name),
                              '{clinic_phone}', COALESCE(c.clinic_phone_display, 'the clinic')), '{reschedule_link}', COALESCE(v_link, ''));
      v_reply_text := replace(v_reply_text, '{followup_date}', COALESCE(v_fu_date, 'the date the doctor gave you'));
      IF v_reply_text = '' OR (v_reply = 'reschedule_link' AND v_link IS NULL) THEN v_reply := NULL; v_reply_text := NULL; END IF;
    END IF;
    UPDATE wa.inbound_messages SET reply_key = v_reply, escalation_id = v_esc, appointment_id = COALESCE(v_appt, appointment_id) WHERE id = v_in_id;

    v_out := v_out || jsonb_build_object('id', m->>'id', 'duplicate', false, 'clinic_id', v_clinic, 'from', v_phone, 'patient_id', v_pid,
                                         'classification', v_cls, 'reply_key', v_reply, 'reply_text', v_reply_text,
                                         'escalation_id', v_esc, 'inbound_id', v_in_id, 'environment', wa.clinic_environment(v_clinic),
                                         'action', v_action, 'appointment_id', v_appt);
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'results', v_out);
END $$;

-- Button "Cancel" (cancel_mode auto): what WA-05 needs to cancel the booking in Cal.com with the clinic's own key.
-- Re-checks the appointment so a stale or repeated tap never cancels anything else.
CREATE OR REPLACE FUNCTION wa.fn_inbound_cancel_target(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE a wa.appointments; v_key text;
BEGIN
  SELECT * INTO a FROM wa.appointments
   WHERE appointment_id = NULLIF(p->>'appointment_id', '')::bigint AND clinic_id = NULLIF(p->>'clinic_id', '')::bigint;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'inbound_id', p->>'inbound_id', 'error', 'APPOINTMENT_NOT_FOUND'); END IF;
  IF a.status <> 'confirmed' OR a.appointment_start <= now() THEN RETURN jsonb_build_object('ok', false, 'inbound_id', p->>'inbound_id', 'error', 'APPOINTMENT_NOT_ACTIVE'); END IF;
  IF a.source <> 'calcom' THEN RETURN jsonb_build_object('ok', false, 'inbound_id', p->>'inbound_id', 'error', 'NOT_A_CALCOM_BOOKING'); END IF;
  SELECT secret_value INTO v_key FROM wa.clinic_secrets WHERE clinic_id = a.clinic_id AND secret_name = 'calcom_api_key';
  IF v_key IS NULL THEN RETURN jsonb_build_object('ok', false, 'inbound_id', p->>'inbound_id', 'error', 'CALCOM_KEY_NOT_CONFIGURED'); END IF;
  RETURN jsonb_build_object('ok', true, 'inbound_id', p->>'inbound_id', 'clinic_id', a.clinic_id, 'appointment_id', a.appointment_id,
                            'booking_uid', a.booking_id, 'calcom_api_key', v_key);
END $$;

-- Result of the Cal.com cancel call. Success: nothing to send (Cal.com's webhook triggers the cancellation template).
-- Failure: a person takes over (escalation + alert) and the patient is told; returns the WA-02 input for that reply.
CREATE OR REPLACE FUNCTION wa.fn_inbound_cancel_result(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE c wa.clinic_config; i wa.inbound_messages; v_esc bigint; v_text text;
BEGIN
  SELECT * INTO i FROM wa.inbound_messages WHERE id = NULLIF(p->>'inbound_id', '')::bigint;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'INBOUND_NOT_FOUND'); END IF;
  PERFORM wa.audit(i.clinic_id, 'patient', 'button_cancel_' || CASE WHEN COALESCE((p->>'ok')::boolean, false) THEN 'done' ELSE 'failed' END,
                   'appointment', i.appointment_id::text, jsonb_build_object('inbound_id', i.id, 'error', left(wa.sanitize_text(p->>'error'), 200)));
  IF COALESCE((p->>'ok')::boolean, false) THEN RETURN jsonb_build_object('ok', true, 'send_reply', false); END IF;

  INSERT INTO wa.staff_escalations(clinic_id, patient_id, appointment_id, inbound_message_id, reason)
  VALUES (i.clinic_id, i.patient_id, i.appointment_id, i.id, 'cancel_failed') RETURNING id INTO v_esc;
  PERFORM wa.raise_alert(i.clinic_id, 'warning', 'button_cancel_failed',
          'A patient tapped Cancel but the booking could not be cancelled in the booking calendar. Please cancel it by hand.',
          jsonb_build_object('escalation_id', v_esc, 'appointment_id', i.appointment_id), 'cancel_failed:' || i.id);
  UPDATE wa.inbound_messages SET escalation_id = v_esc, reply_key = 'cancel_failed' WHERE id = i.id;
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = i.clinic_id;
  v_text := replace(replace(COALESCE(wa.setting('reply_texts', i.clinic_id)->>'cancel_failed', ''), '{clinic_name}', c.clinic_name),
                    '{clinic_phone}', COALESCE(c.clinic_phone_display, 'the clinic'));
  IF v_text = '' THEN RETURN jsonb_build_object('ok', true, 'send_reply', false, 'escalation_id', v_esc); END IF;
  RETURN jsonb_build_object('ok', true, 'send_reply', true, 'escalation_id', v_esc,
    'reply', jsonb_build_object('clinic_id', i.clinic_id, 'patient_phone', i.from_phone, 'message_kind', 'text',
             'reply_key', 'cancel_failed', 'text_body', v_text, 'message_type', 'service_reply',
             'idempotency_key', 'reply:cancelfail:' || i.whatsapp_message_id, 'environment', wa.clinic_environment(i.clinic_id),
             'consent_status', true));
END $$;

-- =====================================================================
-- ERRORS, ALERTS, HEALTH, TEMPLATES, REPLAY, RETENTION
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_record_failure(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_id bigint; v_class text := COALESCE(NULLIF(p->>'error_class', ''), 'unknown');
BEGIN
  IF v_class NOT IN ('validation','authentication','authorization','template','rate_limit','network','database',
                     'webhook','configuration','uncertain_delivery','delivery_failed','policy','unknown') THEN v_class := 'unknown'; END IF;
  INSERT INTO wa.failed_jobs(clinic_id, workflow_name, workflow_id, node_name, execution_id, error_class, error_code, error_message,
                             is_retryable, context, webhook_event_id)
  VALUES ((SELECT clinic_id FROM wa.clinic_config WHERE clinic_id = NULLIF(p->>'clinic_id', '')::bigint),
          left(p->>'workflow_name', 120), p->>'workflow_id', left(p->>'node_name', 120), p->>'execution_id', v_class,
          left(p->>'error_code', 60), wa.sanitize_text(p->>'error_message'), COALESCE((p->>'is_retryable')::boolean, false),
          COALESCE(p->'context', '{}'::jsonb), NULLIF(p->>'webhook_event_id', '')::bigint)
  RETURNING id INTO v_id;
  -- Workflow errors are platform problems: the alert goes to the SaaS operator.
  PERFORM wa.raise_alert(NULL, CASE WHEN v_class IN ('authentication','authorization','database','configuration') THEN 'critical' ELSE 'warning' END,
                         'workflow_error', 'Workflow "' || COALESCE(p->>'workflow_name', '?') || '" failed at "' || COALESCE(p->>'node_name', '?') || '" (' || v_class || ').',
                         jsonb_build_object('failed_job_id', v_id, 'execution_id', p->>'execution_id'),
                         'wf_error:' || COALESCE(p->>'workflow_name', '?') || ':' || COALESCE(p->>'node_name', '?') || ':' || to_char(now(), 'YYYYMMDDHH24'));
  IF NULLIF(p->>'webhook_event_id', '') IS NOT NULL THEN
    UPDATE wa.webhook_events SET processing_status = 'failed', last_error = wa.sanitize_text(p->>'error_message')
     WHERE event_id = (p->>'webhook_event_id')::bigint;
  END IF;
  RETURN jsonb_build_object('ok', true, 'failed_job_id', v_id, 'error_class', v_class);
END $$;

-- Alert routing:
--   * patient_needs_staff -> that clinic's staff_alert_email (the clinic answers its own patients)
--   * everything else     -> the platform admin_alert_email (the SaaS operator)
-- Returns one batch per recipient. Alerts without a recipient stay 'new'
-- (visible in the DB and the health check) unless force = true (tests).
CREATE OR REPLACE FUNCTION wa.fn_take_alerts(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v jsonb; v_batches jsonb; v_admin text := NULLIF(wa.setting_text('admin_alert_email', ''), '');
        v_force boolean := COALESCE((p->>'force')::boolean, false);
BEGIN
  WITH routed AS (
    SELECT a.id,
           CASE WHEN a.alert_type = 'patient_needs_staff' AND a.clinic_id IS NOT NULL
                THEN NULLIF(wa.setting_text('staff_alert_email', '', a.clinic_id), '')
                ELSE v_admin END AS email_to
      FROM wa.admin_alerts a WHERE a.status = 'new'
  ), picked AS (
    SELECT a.id, r.email_to FROM wa.admin_alerts a JOIN routed r USING (id)
     WHERE r.email_to IS NOT NULL OR v_force
     ORDER BY CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.id
     LIMIT COALESCE(NULLIF(p->>'limit', '')::int, 20) FOR UPDATE OF a SKIP LOCKED
  ), upd AS (
    UPDATE wa.admin_alerts a SET status = 'notified', notified_at = now() FROM picked WHERE a.id = picked.id
    RETURNING a.id, a.clinic_id, a.severity, a.alert_type, a.message, a.context, a.created_at, picked.email_to
  ) SELECT COALESCE(jsonb_agg(to_jsonb(upd) ORDER BY upd.id), '[]'::jsonb) INTO v FROM upd;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('email_to', email_to, 'count', n, 'alerts', alerts)), '[]'::jsonb) INTO v_batches
    FROM (SELECT x->>'email_to' AS email_to, count(*) n, jsonb_agg(x - 'email_to' ORDER BY (x->>'id')::bigint) alerts
            FROM jsonb_array_elements(v) x WHERE x->>'email_to' IS NOT NULL GROUP BY 1) b;
  RETURN jsonb_build_object('ok', true, 'count', jsonb_array_length(v), 'alerts', v, 'batches', v_batches,
                            'reason', CASE WHEN jsonb_array_length(v) = 0 AND v_admin IS NULL THEN 'NO_ALERT_EMAIL_CONFIGURED' END);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_raise_alert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
BEGIN
  PERFORM wa.raise_alert((SELECT clinic_id FROM wa.clinic_config WHERE clinic_id = NULLIF(p->>'clinic_id', '')::bigint),
                         CASE WHEN p->>'severity' IN ('info','warning','critical') THEN p->>'severity' ELSE 'warning' END,
                         COALESCE(NULLIF(p->>'alert_type', ''), 'generic'), COALESCE(p->>'message', ''),
                         COALESCE(p->'context', '{}'::jsonb), NULLIF(p->>'dedupe_key', ''));
  RETURN jsonb_build_object('ok', true);
END $$;

-- Event type -> doctor -> clinic, plus that clinic's Cal.com API key (used only by the
-- "Get Booking" HTTP node in WA-01; WA-01 does not save successful executions).
CREATE OR REPLACE FUNCTION wa.fn_lookup_doctor(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE d wa.doctors; v_active boolean; v_key text;
BEGIN
  SELECT * INTO d FROM wa.doctors WHERE calcom_event_type_id = NULLIF(p->>'event_type_id', '')::bigint AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_EVENT_TYPE'); END IF;
  v_active := wa.clinic_is_active(d.clinic_id);
  SELECT secret_value INTO v_key FROM wa.clinic_secrets WHERE clinic_id = d.clinic_id AND secret_name = 'calcom_api_key';
  RETURN jsonb_build_object('ok', v_active AND v_key IS NOT NULL,
                            'error', CASE WHEN NOT v_active THEN 'CLINIC_INACTIVE' WHEN v_key IS NULL THEN 'CALCOM_KEY_NOT_CONFIGURED' END,
                            'clinic_id', d.clinic_id, 'doctor_key', d.doctor_key, 'display_name', d.display_name,
                            'calcom_api_key', CASE WHEN v_active THEN v_key END);
EXCEPTION WHEN invalid_text_representation THEN
  RETURN jsonb_build_object('ok', false, 'error', 'INVALID_EVENT_TYPE_ID');
END $$;

-- Re-run a failed Cal.com event (operator action). Returns the stored, PII-free summary.
CREATE OR REPLACE FUNCTION wa.fn_get_event_for_replay(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE e wa.webhook_events; v_payload jsonb;
BEGIN
  SELECT * INTO e FROM wa.webhook_events WHERE event_id = (p->>'event_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'EVENT_NOT_FOUND'); END IF;
  IF e.processing_status NOT IN ('failed', 'received') AND NOT COALESCE((p->>'force')::boolean, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'EVENT_NOT_FAILED', 'status', e.processing_status);
  END IF;
  SELECT payload INTO v_payload FROM wa.webhook_payloads WHERE event_id = e.event_id;
  IF v_payload IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'PAYLOAD_EXPIRED'); END IF;
  UPDATE wa.webhook_events SET processing_status = 'processing', attempts = attempts + 1 WHERE event_id = e.event_id;
  PERFORM wa.audit(NULL, COALESCE(p->>'actor', 'operator'), 'replay_webhook_event', 'webhook_event', e.event_id::text, '{}'::jsonb);
  RETURN jsonb_build_object('ok', true, 'event_id', e.event_id, 'trigger_event', e.event_type,
                            'booking_uid', v_payload->>'uid', 'event_type_id', v_payload->>'eventTypeId', 'summary', v_payload);
END $$;

-- TEST ONLY: make an is_test appointment's pending jobs due now.
CREATE OR REPLACE FUNCTION wa.fn_test_make_due(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE n int;
BEGIN
  UPDATE wa.reminder_jobs rj
     SET scheduled_at = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute'
    FROM wa.appointments a
   WHERE rj.appointment_id = a.appointment_id AND a.is_test AND a.booking_id = p->>'booking_uid'
     AND rj.status = 'pending' AND (NULLIF(p->>'reminder_type', '') IS NULL OR rj.reminder_type = p->>'reminder_type');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'jobs_made_due', n);
END $$;

-- TEST ONLY: simulate an uncertain send for an is_test appointment.
CREATE OR REPLACE FUNCTION wa.fn_test_simulate_uncertain(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_prep jsonb; v_done jsonb; v_again jsonb; v_is_test boolean;
BEGIN
  SELECT a.is_test INTO v_is_test FROM wa.appointments a WHERE a.appointment_id = NULLIF(p->'engine_input'->>'appointment_id', '')::bigint;
  IF NOT COALESCE(v_is_test, false) THEN RETURN jsonb_build_object('ok', false, 'error', 'ONLY_FOR_TEST_APPOINTMENTS'); END IF;
  v_prep := wa.fn_prepare_send((p->'engine_input') || jsonb_build_object('environment', 'DRY_RUN'));
  -- DRY_RUN never reaches 'sending', so flip the row to 'sending' to model a request in flight.
  UPDATE wa.whatsapp_message_logs SET message_status = 'sending', request_started_at = now() WHERE id = (v_prep->>'log_id')::bigint;
  v_done  := wa.fn_complete_send(jsonb_build_object('log_id', v_prep->>'log_id', 'outcome', 'uncertain', 'failure_reason', 'Simulated timeout'));
  v_again := wa.fn_prepare_send((p->'engine_input') || jsonb_build_object('environment', 'DRY_RUN'));
  RETURN jsonb_build_object('ok', true, 'after_timeout', v_done->>'message_status', 'retry_decision', v_again->>'decision');
END $$;

CREATE OR REPLACE FUNCTION wa.fn_health_snapshot(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v jsonb; v_issues jsonb := '[]'::jsonb; v_hb timestamptz;
  v_overdue int; v_stale int; v_unc int; v_dead int; v_open int; v_wh int; v_esc int;
BEGIN
  v_hb := (wa.setting('dispatcher_heartbeat') #>> '{}')::timestamptz;
  SELECT count(*) INTO v_overdue FROM wa.reminder_jobs WHERE status = 'pending' AND next_attempt_at < now() - interval '15 minutes';
  SELECT count(*) INTO v_stale   FROM wa.reminder_jobs WHERE status = 'claimed' AND lease_expires_at < now();
  SELECT count(*) INTO v_unc     FROM wa.whatsapp_message_logs WHERE message_status = 'uncertain';
  SELECT count(*) INTO v_dead    FROM wa.reminder_jobs WHERE status = 'dead' AND updated_at > now() - interval '24 hours';
  SELECT count(*) INTO v_open    FROM wa.failed_jobs WHERE status IN ('open', 'replay_requested');
  SELECT count(*) INTO v_wh      FROM wa.webhook_events WHERE processing_status = 'failed' AND received_at > now() - interval '24 hours';
  SELECT count(*) INTO v_esc     FROM wa.staff_escalations WHERE status = 'open';
  IF v_hb IS NULL OR v_hb < now() - interval '15 minutes' THEN v_issues := v_issues || '"DISPATCHER_NOT_RUNNING"'::jsonb; END IF;
  IF v_overdue > 0 THEN v_issues := v_issues || '"REMINDERS_OVERDUE"'::jsonb; END IF;
  IF v_stale > 0   THEN v_issues := v_issues || '"STALE_CLAIMS"'::jsonb; END IF;
  IF v_unc > 0     THEN v_issues := v_issues || '"UNCERTAIN_MESSAGES"'::jsonb; END IF;
  IF v_wh > 0      THEN v_issues := v_issues || '"WEBHOOK_FAILURES"'::jsonb; END IF;
  -- 2026-12-01 (audit #1): the nightly job writes last_backup_ok; no good backup for 30 h = problem
  IF wa.setting('last_backup_ok') IS NOT NULL
     AND (wa.setting('last_backup_ok') #>> '{}')::timestamptz < now() - interval '30 hours' THEN
    v_issues := v_issues || '"BACKUP_OLD"'::jsonb;
  END IF;
  SELECT jsonb_build_object(
    'ok', jsonb_array_length(v_issues) = 0, 'checked_at', now(), 'issues', v_issues,
    'environment', wa.setting_text('messaging_environment', 'DRY_RUN'),          -- platform cap
    'live_messaging_enabled', wa.setting_bool('live_messaging_enabled', false),  -- platform master switch
    'clinics_active', (SELECT count(*) FROM wa.clinic_config WHERE active),
    'clinics', (SELECT COALESCE(jsonb_agg(jsonb_build_object('clinic_id', c.clinic_id, 'slug', c.clinic_slug, 'active', c.active,
                    'environment', wa.clinic_environment(c.clinic_id),
                    'test_recipient_allowlist', COALESCE(wa.setting('test_recipient_allowlist', c.clinic_id), '[]'::jsonb))
                    ORDER BY c.clinic_id), '[]'::jsonb) FROM wa.clinic_config c),
    'dispatcher_heartbeat', v_hb, 'pending_overdue', v_overdue, 'stale_claims', v_stale,
    'uncertain_messages', v_unc, 'dead_jobs_24h', v_dead, 'open_failed_jobs', v_open,
    'webhook_failures_24h', v_wh, 'open_escalations', v_esc,
    'pending_jobs', (SELECT count(*) FROM wa.reminder_jobs WHERE status = 'pending'),
    'messages_24h', (SELECT COALESCE(jsonb_object_agg(message_status, n), '{}'::jsonb) FROM
                      (SELECT message_status, count(*) n FROM wa.whatsapp_message_logs WHERE created_at > now() - interval '24 hours' GROUP BY 1) x),
    'templates', (SELECT COALESCE(jsonb_object_agg(acc.clinic_id || ':' || acc.environment || ':' || t.template_name, t.approval_status), '{}'::jsonb)
                    FROM wa.whatsapp_templates t JOIN wa.whatsapp_accounts acc USING (account_id)),
    'accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('clinic_id', clinic_id, 'environment', environment, 'waba_id', waba_id,
                    'phone_number_id', phone_number_id, 'graph_api_version', graph_api_version, 'enabled', enabled)
                    ORDER BY clinic_id, environment), '[]'::jsonb)
                   FROM wa.whatsapp_accounts)
  ) INTO v;
  RETURN v;
END $$;

-- Sync approval status from Meta's GET /{waba-id}/message_templates response.
CREATE OR REPLACE FUNCTION wa.fn_sync_templates(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE acc wa.whatsapp_accounts; t jsonb; n int := 0; v_missing jsonb;
BEGIN
  -- Templates are per WhatsApp Business Account, so the caller names the clinic.
  SELECT * INTO acc FROM wa.whatsapp_accounts
   WHERE clinic_id = NULLIF(p->>'clinic_id', '')::bigint AND environment = COALESCE(p->>'environment', 'TEST_API');
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_NOT_CONFIGURED'); END IF;
  FOR t IN SELECT * FROM jsonb_array_elements(COALESCE(p->'templates', '[]'::jsonb)) LOOP
    UPDATE wa.whatsapp_templates
       SET approval_status = CASE WHEN upper(t->>'status') IN ('DRAFT','PENDING','APPROVED','REJECTED','PAUSED','DISABLED','IN_APPEAL','PENDING_DELETION','DELETED','LIMIT_EXCEEDED')
                                  THEN upper(t->>'status') ELSE approval_status END,
           meta_template_id = COALESCE(t->>'id', meta_template_id),
           -- Meta may re-categorise a template (e.g. UTILITY → MARKETING); its category decides the price.
           category = CASE WHEN upper(t->>'category') IN ('UTILITY','MARKETING','AUTHENTICATION') THEN upper(t->>'category') ELSE category END,
           rejection_reason = NULLIF(t->>'rejected_reason', 'NONE'),
           last_synced_at = now()
     WHERE account_id = acc.account_id AND template_name = t->>'name' AND language = t->>'language';
    IF FOUND THEN n := n + 1; END IF;
  END LOOP;
  SELECT COALESCE(jsonb_agg(template_name || ':' || language), '[]'::jsonb) INTO v_missing
    FROM wa.whatsapp_templates wt
   WHERE wt.account_id = acc.account_id
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p->'templates', '[]'::jsonb)) x
                      WHERE x->>'name' = wt.template_name AND x->>'language' = wt.language);
  RETURN jsonb_build_object('ok', true, 'updated', n, 'not_on_meta', v_missing);
END $$;

-- Templates of ONE clinic's WhatsApp account that still need Meta approval (WA-07).
-- Returns ready-to-POST Meta payloads. Meta's own sample templates (test_only) are never submitted.
CREATE OR REPLACE FUNCTION wa.fn_templates_to_submit(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE acc wa.whatsapp_accounts; v_env text := upper(COALESCE(NULLIF(p->>'environment', ''), 'TEST_API')); v_out jsonb;
BEGIN
  SELECT a.* INTO acc FROM wa.whatsapp_accounts a JOIN wa.clinic_config c USING (clinic_id)
   WHERE a.environment = v_env
     AND ((NULLIF(p->>'clinic_id', '') IS NOT NULL AND c.clinic_id = (p->>'clinic_id')::bigint)
       OR (NULLIF(p->>'clinic_slug', '') IS NOT NULL AND c.clinic_slug = p->>'clinic_slug'));
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_NOT_CONFIGURED', 'templates', '[]'::jsonb); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'template_id', t.template_id,
           'url', 'https://graph.facebook.com/' || acc.graph_api_version || '/' || acc.waba_id || '/message_templates',
           'body', jsonb_build_object('name', t.template_name, 'language', t.language, 'category', t.category,
                     'components', jsonb_build_array(
                       jsonb_build_object('type', 'BODY', 'text', t.body_text) ||
                       CASE WHEN cardinality(t.variable_examples) > 0
                            THEN jsonb_build_object('example', jsonb_build_object('body_text', jsonb_build_array(to_jsonb(t.variable_examples))))
                            ELSE '{}'::jsonb END)
                     || CASE WHEN jsonb_array_length(t.buttons) > 0
                             THEN jsonb_build_array(jsonb_build_object('type', 'BUTTONS', 'buttons',
                                    (SELECT jsonb_agg(jsonb_build_object('type', 'QUICK_REPLY', 'text', btn.b->>'text') ORDER BY btn.ord)
                                       FROM jsonb_array_elements(t.buttons) WITH ORDINALITY AS btn(b, ord))))
                             ELSE '[]'::jsonb END))
         ORDER BY t.template_id), '[]'::jsonb) INTO v_out
    FROM wa.whatsapp_templates t
   WHERE t.account_id = acc.account_id AND t.approval_status IN ('DRAFT', 'REJECTED')
     AND NOT EXISTS (SELECT 1 FROM wa.template_catalog k WHERE k.template_name = t.template_name AND k.language = t.language AND k.test_only)
     AND (p->'only' IS NULL OR (p->'only') ? t.template_name);
  RETURN jsonb_build_object('ok', true, 'clinic_id', acc.clinic_id, 'environment', v_env, 'waba_id', acc.waba_id,
                            'count', jsonb_array_length(v_out), 'templates', v_out);
END $$;

-- Result of one Meta create-template call. Success -> PENDING (or the status Meta returns).
CREATE OR REPLACE FUNCTION wa.fn_record_template_submission(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE t wa.whatsapp_templates; v_status text; v_clinic bigint;
BEGIN
  SELECT * INTO t FROM wa.whatsapp_templates WHERE template_id = (p->>'template_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'TEMPLATE_NOT_FOUND'); END IF;
  SELECT clinic_id INTO v_clinic FROM wa.whatsapp_accounts WHERE account_id = t.account_id;
  IF COALESCE(p->>'meta_template_id', '') <> '' THEN
    v_status := upper(COALESCE(NULLIF(p->>'status', ''), 'PENDING'));
    IF v_status NOT IN ('PENDING','APPROVED','REJECTED','PAUSED','DISABLED','IN_APPEAL') THEN v_status := 'PENDING'; END IF;
    UPDATE wa.whatsapp_templates SET approval_status = v_status, meta_template_id = p->>'meta_template_id',
           rejection_reason = NULL, last_synced_at = now() WHERE template_id = t.template_id;
  ELSE
    UPDATE wa.whatsapp_templates SET rejection_reason = left(wa.sanitize_text(p->>'error'), 500), last_synced_at = now()
     WHERE template_id = t.template_id;
    v_status := t.approval_status;
  END IF;
  PERFORM wa.audit(v_clinic, 'template_submission', 'submit_template', 'whatsapp_template', t.template_id::text,
                   jsonb_build_object('template', t.template_name, 'status', v_status, 'error', left(p->>'error', 200)));
  RETURN jsonb_build_object('ok', true, 'template', t.template_name, 'status', v_status,
                            'submitted', COALESCE(p->>'meta_template_id', '') <> '', 'error', NULLIF(p->>'error', ''));
END $$;

-- Manual replay. Uncertain messages need an explicit "resend anyway" from the operator.
CREATE OR REPLACE FUNCTION wa.fn_replay_failed_job(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE f wa.failed_jobs; v_actor text := COALESCE(NULLIF(p->>'actor', ''), 'operator'); v_force boolean := COALESCE((p->>'confirm_resend_uncertain')::boolean, false);
BEGIN
  SELECT * INTO f FROM wa.failed_jobs WHERE id = (p->>'failed_job_id')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND'); END IF;
  IF f.status NOT IN ('open', 'replay_requested') THEN RETURN jsonb_build_object('ok', false, 'error', 'NOT_OPEN', 'status', f.status); END IF;
  IF f.error_class = 'uncertain_delivery' AND NOT v_force THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UNCERTAIN_NEEDS_CONFIRMATION',
                              'hint', 'Check with the patient or WhatsApp Manager first, then pass confirm_resend_uncertain=true.');
  END IF;
  IF f.reminder_job_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_REPLAYABLE', 'hint', 'Only reminder/follow-up jobs can be replayed. Re-send other messages from the source event.');
  END IF;
  IF f.message_log_id IS NOT NULL THEN
    UPDATE wa.whatsapp_message_logs SET message_status = 'failed', is_retryable = true WHERE id = f.message_log_id AND message_status IN ('uncertain', 'failed');
  END IF;
  UPDATE wa.reminder_jobs SET status = 'pending', next_attempt_at = now(), attempt_count = 0, claimed_by = NULL,
                              lease_expires_at = NULL, last_error = NULL
   WHERE id = f.reminder_job_id AND status IN ('dead', 'uncertain', 'skipped');
  UPDATE wa.failed_jobs SET status = 'replayed', replay_count = replay_count + 1, resolved_at = now(), resolved_by = v_actor WHERE id = f.id;
  PERFORM wa.audit(f.clinic_id, v_actor, 'replay_failed_job', 'failed_job', f.id::text, jsonb_build_object('reminder_job_id', f.reminder_job_id, 'forced', v_force));
  RETURN jsonb_build_object('ok', true, 'reminder_job_id', f.reminder_job_id, 'requeued', true);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_cleanup(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE r jsonb := COALESCE(wa.setting('retention_days'), '{}'::jsonb);
  n_pay int; n_txt int; n_mask int; n_evt int; n_aud int; n_alert int; n_ai int := 0; n_call int;
BEGIN
  -- 2026-11-28: WhatsApp AI chat text too (function lives in 002b, which loads after this file)
  IF to_regprocedure('wa.fn_cleanup_ai()') IS NOT NULL THEN EXECUTE 'SELECT wa.fn_cleanup_ai()' INTO n_ai; END IF;
  DELETE FROM wa.webhook_payloads WHERE expires_at < now();                                   GET DIAGNOSTICS n_pay = ROW_COUNT;
  UPDATE wa.inbound_messages SET text_body = NULL
   WHERE text_body IS NOT NULL AND received_at < now() - make_interval(days => COALESCE((r->>'inbound_text')::int, 30));  GET DIAGNOSTICS n_txt = ROW_COUNT;
  -- 2026-11-25: call transcripts (AI receptionist) are deleted after retention_days.voice_transcript (default 90)
  -- 2026-12-01 (audit #27): the call SUMMARY (names, health words) and the AI's extracted details go at the same time
  UPDATE wa.voice_calls SET transcript = NULL, summary = NULL, extracted = '{}'::jsonb
   WHERE (transcript IS NOT NULL OR summary IS NOT NULL OR extracted <> '{}'::jsonb)
     AND started_at < now() - make_interval(days => COALESCE((r->>'voice_transcript')::int, 90)); GET DIAGNOSTICS n_call = ROW_COUNT;
  UPDATE wa.whatsapp_message_logs SET patient_phone = wa.mask_phone(patient_phone)
   WHERE patient_phone !~ '\*' AND created_at < now() - make_interval(days => COALESCE((r->>'message_log_phone')::int, 180)); GET DIAGNOSTICS n_mask = ROW_COUNT;
  DELETE FROM wa.webhook_events e WHERE received_at < now() - make_interval(days => COALESCE((r->>'webhook_events')::int, 90))
     AND processing_status IN ('processed', 'ignored')
     AND NOT EXISTS (SELECT 1 FROM wa.failed_jobs f WHERE f.webhook_event_id = e.event_id);      GET DIAGNOSTICS n_evt = ROW_COUNT;
  DELETE FROM wa.audit_logs WHERE created_at < now() - make_interval(days => COALESCE((r->>'audit_logs')::int, 365)); GET DIAGNOSTICS n_aud = ROW_COUNT;
  DELETE FROM wa.admin_alerts WHERE status <> 'new' AND created_at < now() - interval '90 days'; GET DIAGNOSTICS n_alert = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'payloads_deleted', n_pay, 'inbound_text_purged', n_txt, 'phones_masked', n_mask,
                            'ai_chat_turns_purged', n_ai, 'call_transcripts_purged', n_call,
                            'webhook_events_deleted', n_evt, 'audit_rows_deleted', n_aud, 'alerts_deleted', n_alert);
END $$;

-- Test helpers: only ever touch rows flagged is_test.
CREATE OR REPLACE FUNCTION wa.fn_purge_test_data(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE n int;
BEGIN
  DELETE FROM wa.failed_jobs WHERE reminder_job_id IN (SELECT rj.id FROM wa.reminder_jobs rj JOIN wa.appointments a USING (appointment_id) WHERE a.is_test)
                                OR message_log_id IN (SELECT l.id FROM wa.whatsapp_message_logs l JOIN wa.appointments a USING (appointment_id) WHERE a.is_test);
  UPDATE wa.reminder_jobs SET message_log_id = NULL WHERE appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  DELETE FROM wa.whatsapp_message_logs WHERE appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  DELETE FROM wa.reminder_jobs WHERE appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  DELETE FROM wa.staff_escalations WHERE appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  DELETE FROM wa.followups WHERE source_appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  UPDATE wa.followups SET booked_appointment_id = NULL WHERE booked_appointment_id IN (SELECT appointment_id FROM wa.appointments WHERE is_test);
  DELETE FROM wa.appointments WHERE is_test;
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM wa.webhook_events WHERE source = 'test';
  RETURN jsonb_build_object('ok', true, 'appointments_deleted', n);
END $$;

CREATE OR REPLACE FUNCTION wa.fn_record_test_result(p jsonb) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  INSERT INTO wa.test_results(run_id, scenario, environment, result, details)
  VALUES (p->>'run_id', p->>'scenario', COALESCE(p->>'environment', 'DRY_RUN'), p->>'result', COALESCE(p->'details', '{}'::jsonb))
  RETURNING jsonb_build_object('ok', true, 'id', id, 'scenario', scenario, 'result', result)
$$;

-- Read-only snapshot used by the test workflows to assert outcomes.
CREATE OR REPLACE FUNCTION wa.fn_appointment_snapshot(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT jsonb_build_object(
    'appointment', (SELECT to_jsonb(a) - 'patient_id' FROM wa.appointments a WHERE booking_id = p->>'booking_uid'),
    'jobs', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', rj.id, 'type', rj.reminder_type, 'status', rj.status,
                     'version', rj.schedule_version, 'scheduled_at', rj.scheduled_at, 'skip_reason', rj.skip_reason,
                     'attempts', rj.attempt_count) ORDER BY rj.id), '[]'::jsonb)
               FROM wa.reminder_jobs rj JOIN wa.appointments a USING (appointment_id) WHERE a.booking_id = p->>'booking_uid'),
    'messages', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'type', l.message_type, 'status', l.message_status,
                     'env', l.environment, 'key', l.idempotency_key, 'reason', l.failure_reason) ORDER BY l.id), '[]'::jsonb)
               FROM wa.whatsapp_message_logs l JOIN wa.appointments a USING (appointment_id) WHERE a.booking_id = p->>'booking_uid'))
$$;

-- Copies every ACTIVE catalog template (both styles) a number does not have yet, as DRAFT.
-- Meta's sample (test_only) only goes to TEST numbers, already APPROVED.
CREATE OR REPLACE FUNCTION wa.copy_catalog_templates(p_account bigint, p_env text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  INSERT INTO wa.whatsapp_templates(account_id, message_type, template_name, language, category, body_text,
                                    variable_names, variable_examples, approval_status, style, buttons)
  SELECT p_account, k.message_type, k.template_name, k.language, k.category, k.body_text, k.variable_names, k.variable_examples,
         CASE WHEN k.test_only THEN 'APPROVED' ELSE 'DRAFT' END, k.style, k.buttons
    FROM wa.template_catalog k
   WHERE k.active AND NOT (k.test_only AND p_env = 'LIVE')
  ON CONFLICT (account_id, template_name, language) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- =====================================================================
-- PLATFORM ADMIN API (WA-06): onboard and manage clinics.
-- One entry point; p->>'action' selects the operation. Called only after the
-- platform admin token is verified. Never returns stored secrets; a new staff
-- token is returned ONCE, at creation/rotation.
-- Clinic is named by p->>'clinic_slug' or p->>'clinic_id'.
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_platform_action(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_action text := p->>'action';
  v_actor text  := left(COALESCE(NULLIF(p->>'actor', ''), 'platform_admin'), 80);
  c wa.clinic_config; v_clinic bigint; v_token text; d jsonb; v_env text; v_acc bigint; n int;
  -- Settings a clinic may override. Everything else is platform-only (dispatcher, retention, ...).
  v_clinic_keys text[] := ARRAY['messaging_environment','test_recipient_allowlist','reminder_offsets_minutes','reminder_past_due_policy',
                                'reminder_min_lead_minutes','job_max_lateness_minutes','quiet_hours','followup','feedback',
                                'inbound_auto_replies_enabled','inbound_store_text','handoff_ack_cooldown_hours','reply_texts',
                                'staff_alert_email','max_attempts','reply_buttons','ai_receptionist',
                                'followup_tracking','staff_whatsapp_numbers','message_budget','staff_alerts'];
BEGIN
  IF v_action IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'MISSING_ACTION'); END IF;

  -- ------------------------------------------------------------ onboard_clinic
  IF v_action = 'onboard_clinic' THEN
    IF EXISTS (SELECT 1 FROM wa.clinic_config WHERE clinic_slug = p->>'clinic_slug') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_EXISTS',
                                'clinic_id', (SELECT clinic_id FROM wa.clinic_config WHERE clinic_slug = p->>'clinic_slug'));
    END IF;
    BEGIN
      IF p->>'timezone' IS NOT NULL THEN PERFORM now() AT TIME ZONE (p->>'timezone'); END IF;
    EXCEPTION WHEN others THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_TIMEZONE');
    END;
    BEGIN
      INSERT INTO wa.clinic_config(clinic_slug, clinic_name, clinic_phone_display, contact_email, timezone, default_country_code,
                                   clinic_maps_url, message_style)
      VALUES (p->>'clinic_slug', p->>'clinic_name', NULLIF(p->>'clinic_phone_display', ''), lower(NULLIF(p->>'contact_email', '')),
              COALESCE(NULLIF(p->>'timezone', ''), 'Asia/Kolkata'), COALESCE(NULLIF(p->>'default_country_code', ''), '91'),
              NULLIF(btrim(p->>'clinic_maps_url'), ''), COALESCE(NULLIF(p->>'message_style', ''), 'professional'))
      RETURNING * INTO c;
      FOR d IN SELECT * FROM jsonb_array_elements(COALESCE(p->'doctors', '[]'::jsonb)) LOOP
        INSERT INTO wa.doctors(clinic_id, doctor_key, display_name, calcom_event_type_id)
        VALUES (c.clinic_id, d->>'doctor_key', d->>'display_name', NULLIF(d->>'calcom_event_type_id', '')::bigint);
      END LOOP;
    EXCEPTION
      WHEN unique_violation THEN RETURN jsonb_build_object('ok', false, 'error', 'DUPLICATE_VALUE', 'detail', SQLERRM);
      WHEN check_violation OR not_null_violation OR invalid_text_representation THEN
        RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT', 'detail', SQLERRM);
    END;
    -- Safe starting point: this clinic can only DRY_RUN until it is promoted.
    INSERT INTO wa.automation_settings(clinic_id, setting_key, setting_value, description, updated_by) VALUES
      (c.clinic_id, 'messaging_environment', '"DRY_RUN"', 'Clinic environment (capped by the platform setting).', v_actor),
      (c.clinic_id, 'live_messaging_enabled', 'false', 'Clinic LIVE switch. Set only via authorize_live.', v_actor),
      (c.clinic_id, 'test_recipient_allowlist', '[]', 'Numbers allowed in TEST_API for this clinic.', v_actor),
      (c.clinic_id, 'staff_alert_email', to_jsonb(COALESCE(lower(NULLIF(p->>'staff_alert_email', '')), '')), 'Where this clinic gets "patient needs staff" alerts.', v_actor);
    v_token := wa.random_token();
    INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES (c.clinic_id, 'staff_api_token_sha256', wa.sha256_hex(v_token));
    IF COALESCE(p->>'calcom_api_key', '') <> '' THEN
      INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES (c.clinic_id, 'calcom_api_key', p->>'calcom_api_key');
    END IF;
    PERFORM wa.audit(c.clinic_id, v_actor, 'onboard_clinic', 'clinic', c.clinic_id::text,
                     jsonb_build_object('slug', c.clinic_slug, 'doctors', jsonb_array_length(COALESCE(p->'doctors', '[]'::jsonb))));
    RETURN jsonb_build_object('ok', true, 'clinic_id', c.clinic_id, 'clinic_slug', c.clinic_slug,
                              'staff_api_token', v_token, 'staff_api_token_note', 'Shown once. Give it to the clinic; it is stored only as a hash.',
                              'environment', wa.clinic_environment(c.clinic_id),
                              'message_style', c.message_style,
                              'calcom_key_configured', COALESCE(p->>'calcom_api_key', '') <> '',
                              'missing_for_messages', to_jsonb(ARRAY_REMOVE(ARRAY[
                                 CASE WHEN c.clinic_phone_display IS NULL THEN 'clinic_phone_display' END,
                                 CASE WHEN c.clinic_maps_url IS NULL THEN 'clinic_maps_url' END], NULL)));
  END IF;

  -- every other action works on an existing clinic
  SELECT * INTO c FROM wa.clinic_config
   WHERE (NULLIF(p->>'clinic_id', '') IS NOT NULL AND clinic_id = (p->>'clinic_id')::bigint)
      OR (NULLIF(p->>'clinic_slug', '') IS NOT NULL AND clinic_slug = p->>'clinic_slug');
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  v_clinic := c.clinic_id;

  -- ------------------------------------------------------------ add_doctor
  IF v_action = 'add_doctor' THEN
    BEGIN
      INSERT INTO wa.doctors(clinic_id, doctor_key, display_name, calcom_event_type_id)
      VALUES (v_clinic, p->>'doctor_key', p->>'display_name', NULLIF(p->>'calcom_event_type_id', '')::bigint);
    EXCEPTION
      WHEN unique_violation THEN RETURN jsonb_build_object('ok', false, 'error', 'DUPLICATE_VALUE', 'detail', SQLERRM);
      WHEN check_violation OR not_null_violation OR invalid_text_representation THEN
        RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT', 'detail', SQLERRM);
    END;
    PERFORM wa.audit(v_clinic, v_actor, 'add_doctor', 'doctor', p->>'doctor_key', '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'doctor_key', p->>'doctor_key');

  -- ------------------------------------------------------------ set_doctor_booking_url
  -- The doctor's own booking page, sent in follow-up reminders ("" removes it).
  ELSIF v_action = 'set_doctor_booking_url' THEN
    BEGIN
      UPDATE wa.doctors SET booking_url = NULLIF(btrim(p->>'booking_url'), '')
       WHERE clinic_id = v_clinic AND doctor_key = p->>'doctor_key';
      IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'DOCTOR_NOT_FOUND'); END IF;
    EXCEPTION WHEN check_violation THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT', 'detail', 'booking_url must start with https://');
    END;
    PERFORM wa.audit(v_clinic, v_actor, 'set_doctor_booking_url', 'doctor', p->>'doctor_key', '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'doctor_key', p->>'doctor_key');

  -- ------------------------------------------------------------ set_calcom_key
  ELSIF v_action = 'set_calcom_key' THEN
    IF length(COALESCE(p->>'calcom_api_key', '')) < 16 THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT'); END IF;
    INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES (v_clinic, 'calcom_api_key', p->>'calcom_api_key')
    ON CONFLICT (clinic_id, secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value, updated_at = now();
    PERFORM wa.audit(v_clinic, v_actor, 'set_calcom_key', 'clinic', v_clinic::text, '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic);

  -- ------------------------------------------------------------ rotate_staff_token
  ELSIF v_action = 'rotate_staff_token' THEN
    v_token := wa.random_token();
    INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES (v_clinic, 'staff_api_token_sha256', wa.sha256_hex(v_token))
    ON CONFLICT (clinic_id, secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value, updated_at = now();
    PERFORM wa.audit(v_clinic, v_actor, 'rotate_staff_token', 'clinic', v_clinic::text, '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'staff_api_token', v_token,
                              'staff_api_token_note', 'Shown once. The previous token no longer works.');

  -- ------------------------------------------------------------ register_whatsapp
  -- After the clinic connects its number (Meta Embedded Signup). LIVE numbers start DISABLED.
  ELSIF v_action = 'register_whatsapp' THEN
    v_env := upper(COALESCE(NULLIF(p->>'environment', ''), 'TEST_API'));
    IF v_env NOT IN ('TEST_API', 'LIVE') THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_ENVIRONMENT'); END IF;
    BEGIN
      INSERT INTO wa.whatsapp_accounts(clinic_id, environment, waba_id, phone_number_id, display_phone_number,
                                       graph_api_version, n8n_credential_name, enabled)
      VALUES (v_clinic, v_env, p->>'waba_id', p->>'phone_number_id', NULLIF(p->>'display_phone_number', ''),
              COALESCE(NULLIF(p->>'graph_api_version', ''), 'v27.0'),
              CASE WHEN v_env = 'LIVE' THEN 'WA – LIVE sender' ELSE 'WA – TEST sender' END, v_env = 'TEST_API')
      ON CONFLICT (clinic_id, environment) DO UPDATE
        SET waba_id = EXCLUDED.waba_id, phone_number_id = EXCLUDED.phone_number_id,
            display_phone_number = EXCLUDED.display_phone_number, graph_api_version = EXCLUDED.graph_api_version,
            enabled = CASE WHEN EXCLUDED.environment = 'LIVE' THEN false ELSE wa.whatsapp_accounts.enabled END,
            live_authorized_at = CASE WHEN EXCLUDED.environment = 'LIVE' THEN NULL ELSE wa.whatsapp_accounts.live_authorized_at END,
            live_authorized_by = CASE WHEN EXCLUDED.environment = 'LIVE' THEN NULL ELSE wa.whatsapp_accounts.live_authorized_by END
      RETURNING account_id INTO v_acc;
    EXCEPTION
      WHEN unique_violation THEN RETURN jsonb_build_object('ok', false, 'error', 'PHONE_NUMBER_ALREADY_CONNECTED');
      WHEN check_violation OR not_null_violation THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT', 'detail', SQLERRM);
    END;
    -- Each WABA needs its own approved copy of every template (both styles): start them as DRAFT.
    n := wa.copy_catalog_templates(v_acc, v_env);
    PERFORM wa.audit(v_clinic, v_actor, 'register_whatsapp', 'whatsapp_account', v_acc::text, jsonb_build_object('environment', v_env));
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'account_id', v_acc, 'environment', v_env,
                              'templates_added', n, 'enabled', v_env = 'TEST_API');

  -- ------------------------------------------------------------ authorize_live
  -- The deliberate, audited step that lets ONE clinic send real messages.
  ELSIF v_action = 'authorize_live' THEN
    IF NOT COALESCE((p->>'confirm')::boolean, false) OR COALESCE(p->>'authorized_by', '') = '' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'CONFIRMATION_REQUIRED', 'hint', 'Pass confirm=true and authorized_by=<name>.');
    END IF;
    UPDATE wa.whatsapp_accounts SET live_authorized_at = now(), live_authorized_by = left(p->>'authorized_by', 80), enabled = true
     WHERE clinic_id = v_clinic AND environment = 'LIVE' RETURNING account_id INTO v_acc;
    IF v_acc IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'LIVE_ACCOUNT_NOT_REGISTERED'); END IF;
    INSERT INTO wa.automation_settings(clinic_id, setting_key, setting_value, updated_by) VALUES
      (v_clinic, 'live_messaging_enabled', 'true', v_actor), (v_clinic, 'messaging_environment', '"LIVE"', v_actor)
    ON CONFLICT (clinic_id, setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now(), updated_by = EXCLUDED.updated_by;
    PERFORM wa.audit(v_clinic, v_actor, 'authorize_live', 'whatsapp_account', v_acc::text, jsonb_build_object('authorized_by', p->>'authorized_by'));
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'environment', wa.clinic_environment(v_clinic),
                              'note', 'Effective environment is still capped by the platform messaging_environment / live_messaging_enabled.');

  -- ------------------------------------------------------------ set_clinic_setting
  ELSIF v_action = 'set_clinic_setting' THEN
    IF NOT (p->>'setting_key' = ANY (v_clinic_keys)) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'SETTING_NOT_CLINIC_LEVEL', 'allowed', to_jsonb(v_clinic_keys));
    END IF;
    IF p->>'setting_key' = 'messaging_environment' AND p->>'setting_value' NOT IN ('DRY_RUN', 'TEST_API') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'USE_AUTHORIZE_LIVE_FOR_LIVE');
    END IF;
    IF NOT (p ? 'setting_value') THEN RETURN jsonb_build_object('ok', false, 'error', 'MISSING_SETTING_VALUE'); END IF;
    INSERT INTO wa.automation_settings(clinic_id, setting_key, setting_value, updated_by)
    VALUES (v_clinic, p->>'setting_key', p->'setting_value', v_actor)
    ON CONFLICT (clinic_id, setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now(), updated_by = EXCLUDED.updated_by;
    PERFORM wa.audit(v_clinic, v_actor, 'set_clinic_setting', 'setting', p->>'setting_key', '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'setting_key', p->>'setting_key');

  -- ------------------------------------------------------------ update_clinic_profile
  -- What patients see: name, phone, Maps link, style (and contact email / timezone). Only fields sent are changed.
  ELSIF v_action = 'update_clinic_profile' THEN
    IF p ? 'timezone' THEN
      BEGIN PERFORM now() AT TIME ZONE (p->>'timezone');
      EXCEPTION WHEN others THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_TIMEZONE'); END;
    END IF;
    BEGIN
      UPDATE wa.clinic_config SET
        clinic_name          = CASE WHEN p ? 'clinic_name' THEN p->>'clinic_name' ELSE clinic_name END,
        clinic_phone_display = CASE WHEN p ? 'clinic_phone_display' THEN NULLIF(btrim(p->>'clinic_phone_display'), '') ELSE clinic_phone_display END,
        clinic_maps_url      = CASE WHEN p ? 'clinic_maps_url' THEN NULLIF(btrim(p->>'clinic_maps_url'), '') ELSE clinic_maps_url END,
        message_style        = CASE WHEN p ? 'message_style' THEN p->>'message_style' ELSE message_style END,
        contact_email        = CASE WHEN p ? 'contact_email' THEN lower(NULLIF(p->>'contact_email', '')) ELSE contact_email END,
        timezone             = CASE WHEN p ? 'timezone' THEN p->>'timezone' ELSE timezone END
      WHERE clinic_id = v_clinic RETURNING * INTO c;
    EXCEPTION WHEN check_violation OR not_null_violation THEN
      RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT', 'detail', SQLERRM);
    END;
    PERFORM wa.audit(v_clinic, v_actor, 'update_clinic_profile', 'clinic', v_clinic::text,
                     (SELECT jsonb_object_agg(k, true) FROM jsonb_object_keys(p) k WHERE k NOT IN ('action','actor','clinic_id','clinic_slug')));
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'clinic_name', c.clinic_name, 'clinic_phone_display', c.clinic_phone_display,
                              'clinic_maps_url', c.clinic_maps_url, 'message_style', c.message_style);

  -- ------------------------------------------------------------ refresh_templates
  -- After the catalog changes: give this clinic's numbers any new templates (as DRAFT), then submit them with WA-07.
  ELSIF v_action = 'refresh_templates' THEN
    SELECT COALESCE(sum(wa.copy_catalog_templates(account_id, environment)), 0) INTO n FROM wa.whatsapp_accounts WHERE clinic_id = v_clinic;
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'templates_added', n);

  -- ------------------------------------------------------------ set_clinic_active
  ELSIF v_action = 'set_clinic_active' THEN
    IF jsonb_typeof(p->'active') <> 'boolean' THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_INPUT'); END IF;
    UPDATE wa.clinic_config SET active = (p->>'active')::boolean WHERE clinic_id = v_clinic;
    PERFORM wa.audit(v_clinic, v_actor, CASE WHEN (p->>'active')::boolean THEN 'clinic_activated' ELSE 'clinic_suspended' END,
                     'clinic', v_clinic::text, jsonb_build_object('reason', left(p->>'reason', 200)));
    RETURN jsonb_build_object('ok', true, 'clinic_id', v_clinic, 'active', (p->>'active')::boolean);

  -- ------------------------------------------------------------ get_clinic (no secrets)
  ELSIF v_action = 'get_clinic' THEN
    RETURN jsonb_build_object('ok', true, 'clinic', to_jsonb(c),
      'environment', wa.clinic_environment(v_clinic), 'live_enabled', wa.clinic_live_enabled(v_clinic),
      'doctors', (SELECT COALESCE(jsonb_agg(jsonb_build_object('doctor_key', doctor_key, 'display_name', display_name,
                    'calcom_event_type_id', calcom_event_type_id, 'active', active) ORDER BY doctor_id), '[]'::jsonb)
                    FROM wa.doctors WHERE clinic_id = v_clinic),
      'whatsapp_accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('environment', environment, 'phone_number_id', phone_number_id,
                    'display_phone_number', display_phone_number, 'enabled', enabled, 'live_authorized_at', live_authorized_at)), '[]'::jsonb)
                    FROM wa.whatsapp_accounts WHERE clinic_id = v_clinic),
      'templates', (SELECT COALESCE(jsonb_object_agg(acc.environment || ':' || t.template_name, t.approval_status), '{}'::jsonb)
                    FROM wa.whatsapp_templates t JOIN wa.whatsapp_accounts acc USING (account_id) WHERE acc.clinic_id = v_clinic),
      'calcom_key_configured', EXISTS (SELECT 1 FROM wa.clinic_secrets WHERE clinic_id = v_clinic AND secret_name = 'calcom_api_key'),
      'settings', (SELECT COALESCE(jsonb_object_agg(setting_key, setting_value), '{}'::jsonb) FROM wa.automation_settings WHERE clinic_id = v_clinic));
  END IF;

  RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_ACTION', 'action', v_action);
END $$;

-- =====================================================================
-- DOCTOR AWAY (2026-11-24): a doctor has to leave urgently during working hours.
-- WA-24 (front desk) → fn_doctor_away {mode: preview|apply} → Cal.com cancel per booking → fn_doctor_away_result
-- → the patient gets ONE kind "doctor_unavailable" message with a link to book a new time (no generic "cancelled"
-- template: the appointment is already cancelled here before Cal.com's webhook arrives, so WA-01 does nothing).
-- If Cal.com refuses a cancel, that appointment is put back (confirmed + reminders) and listed for staff.
-- p: {clinic_id (from the verified token, never the body), doctor_key, date YYYY-MM-DD, from HH:MI, to HH:MI,
--     reason, mode, actor}
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_doctor_away(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; d wa.doctors;
  v_mode text := lower(COALESCE(NULLIF(p->>'mode', ''), 'preview'));
  v_date date; v_from time; v_to time; v_start timestamptz; v_end timestamptz; v_eff timestamptz;
  v_reason text := left(COALESCE(NULLIF(btrim(p->>'reason'), ''), 'Doctor unavailable (urgent)'), 200);
  v_actor text := left(COALESCE(NULLIF(btrim(p->>'actor'), ''), 'front desk'), 80);
  v_key text; v_link text; r record; v_list jsonb := '[]'::jsonb; v_items jsonb := '[]'::jsonb; v_wa boolean; v_n int := 0;
  v_all boolean; v_docs bigint[];
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = NULLIF(p->>'clinic_id', '')::bigint AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  IF v_mode NOT IN ('preview', 'apply') THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_MODE', 'message', 'mode must be preview or apply'); END IF;
  v_all := lower(btrim(COALESCE(p->>'doctor_key', ''))) = 'all';   -- CLINIC CLOSED: every doctor
  IF v_all THEN
    SELECT * INTO d FROM wa.doctors WHERE clinic_id = c.clinic_id AND active ORDER BY doctor_id LIMIT 1;
    SELECT array_agg(doctor_id) INTO v_docs FROM wa.doctors WHERE clinic_id = c.clinic_id AND active;
  ELSE
    SELECT * INTO d FROM wa.doctors WHERE clinic_id = c.clinic_id AND active AND lower(doctor_key) = lower(btrim(COALESCE(p->>'doctor_key', '')));
    v_docs := ARRAY[d.doctor_id];
  END IF;
  IF d.doctor_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'DOCTOR_NOT_FOUND', 'message', 'Choose one of this clinic''s doctors.'); END IF;
  IF COALESCE(p->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_DATE', 'message', 'Date must be YYYY-MM-DD.'); END IF;
  IF COALESCE(NULLIF(p->>'from', ''), '00:00') !~ '^\d{2}:\d{2}$' OR COALESCE(NULLIF(p->>'to', ''), '23:59') !~ '^\d{2}:\d{2}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_TIME', 'message', 'Times must be HH:MM (24 hour).');
  END IF;
  BEGIN
    v_date := (p->>'date')::date; v_from := COALESCE(NULLIF(p->>'from', ''), '00:00')::time; v_to := COALESCE(NULLIF(p->>'to', ''), '23:59')::time;
  EXCEPTION WHEN others THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_DATE', 'message', 'That date or time does not exist.');
  END;
  IF v_to <= v_from THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_RANGE', 'message', '"To" must be later than "from".'); END IF;
  v_start := (v_date + v_from) AT TIME ZONE c.timezone;
  v_end   := (v_date + v_to)   AT TIME ZONE c.timezone;
  IF v_end <= now() THEN RETURN jsonb_build_object('ok', false, 'error', 'IN_THE_PAST', 'message', 'That time is already over.'); END IF;
  IF v_date > (now() AT TIME ZONE c.timezone)::date + 60 THEN RETURN jsonb_build_object('ok', false, 'error', 'TOO_FAR', 'message', 'Only the next 60 days.'); END IF;
  v_eff := greatest(v_start, now());   -- appointments that already started are left alone
  SELECT secret_value INTO v_key FROM wa.clinic_secrets WHERE clinic_id = c.clinic_id AND secret_name = 'calcom_api_key';

  FOR r IN SELECT a.*, pt.full_name, pt.phone_e164, pt.whatsapp_opted_out
             FROM wa.appointments a JOIN wa.patients pt USING (patient_id)
            WHERE a.clinic_id = c.clinic_id AND a.doctor_id = ANY (v_docs) AND a.status = 'confirmed'
              AND a.appointment_start >= v_eff AND a.appointment_start < v_end
            ORDER BY a.appointment_start
            FOR UPDATE OF a LOOP
    v_link := wa.doctor_booking_link(r.doctor_id);
    v_wa := NOT r.whatsapp_opted_out AND wa.has_consent(r.patient_id, 'appointment_updates');
    v_list := v_list || jsonb_build_object(
      'appointment_id', r.appointment_id, 'booking_uid', r.booking_id,
      'time', to_char(r.appointment_start AT TIME ZONE r.appointment_timezone, 'FMHH12:MI AM'),
      'patient', COALESCE(NULLIF(btrim(r.attendee_name), ''), NULLIF(btrim(r.full_name), ''), 'Name unknown'), 'phone', r.phone_e164, 'is_test', r.is_test,
      'whatsapp', v_wa AND v_link IS NOT NULL,
      'why_no_whatsapp', CASE WHEN r.whatsapp_opted_out THEN 'stopped WhatsApp' WHEN NOT v_wa THEN 'did not agree to WhatsApp'
                              WHEN v_link IS NULL THEN 'doctor has no booking link' END);
    IF v_mode = 'apply' THEN
      UPDATE wa.appointments SET status = 'cancelled', schedule_version = schedule_version + 1, updated_at = now()
       WHERE appointment_id = r.appointment_id;
      PERFORM wa.cancel_pending_jobs(r.appointment_id, 'DOCTOR_UNAVAILABLE');
      PERFORM wa.audit(c.clinic_id, v_actor, 'doctor_away_cancel', 'appointment', r.appointment_id::text,
                       jsonb_build_object('doctor', CASE WHEN v_all THEN 'all' ELSE d.doctor_key END, 'reason', v_reason, 'booking_uid', r.booking_id,
                                          'message_type', CASE WHEN v_all THEN 'clinic_closed' ELSE 'doctor_unavailable' END));
      v_items := v_items || jsonb_build_object('clinic_id', c.clinic_id, 'appointment_id', r.appointment_id,
                                               'booking_uid', r.booking_id, 'calcom_api_key', v_key, 'reason', v_reason);
    END IF;
    v_n := v_n + 1;
  END LOOP;

  IF v_mode = 'apply' THEN
    PERFORM wa.audit(c.clinic_id, v_actor, CASE WHEN v_all THEN 'clinic_closed' ELSE 'doctor_away' END, 'doctor', CASE WHEN v_all THEN 'all' ELSE d.doctor_id::text END,
                     jsonb_build_object('date', v_date, 'from', v_from, 'to', v_to, 'reason', v_reason, 'appointments', v_n));
  END IF;
  RETURN jsonb_build_object('ok', true, 'mode', v_mode, 'clinic_id', c.clinic_id, 'doctor_key', CASE WHEN v_all THEN 'all' ELSE d.doctor_key END,
    'doctor', CASE WHEN v_all THEN 'All doctors (clinic closed)' ELSE d.display_name END, 'all_doctors', v_all,
    'date', v_date, 'from', to_char(v_from, 'HH24:MI'), 'to', to_char(v_to, 'HH24:MI'), 'timezone', c.timezone,
    'label', CASE WHEN v_all THEN 'Clinic closed' ELSE d.display_name END || ', ' || to_char(v_date, 'Dy FMDD Mon') || ', ' || to_char(v_from, 'FMHH12:MI AM') || ' to ' || to_char(v_to, 'FMHH12:MI AM'),
    'event_type_id', d.calcom_event_type_id,
    'has_booking_link', NOT EXISTS (SELECT 1 FROM wa.doctors x WHERE x.doctor_id = ANY (v_docs) AND wa.doctor_booking_link(x.doctor_id) IS NULL),
    'calcom_api_key', CASE WHEN v_mode = 'apply' THEN v_key END,   -- for blocking the calendar; WA-24 never returns it
    'count', v_n, 'appointments', v_list, 'items', v_items,
    'message', CASE WHEN v_n = 0 THEN 'No booked patients in this time. The calendar is still blocked so nobody new can book.'
                    WHEN v_mode = 'preview' THEN v_n || ' patient(s) will be cancelled and told on WhatsApp where possible.'
                    ELSE v_n || ' appointment(s) are being cancelled.' END);
END $$;

-- One booking after the Cal.com cancel. p: {clinic_id, appointment_id, calcom_ok, calcom_error}
-- ok   → the patient's "doctor_unavailable" message input for WA-02 (send = true), or why not
-- fail → the appointment is put back exactly as it was (confirmed, reminders again) and staff must call
CREATE OR REPLACE FUNCTION wa.fn_doctor_away_result(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE a wa.appointments; v_ctx jsonb; v_ok boolean := COALESCE((p->>'calcom_ok')::boolean, false); v_type text;
BEGIN
  SELECT * INTO a FROM wa.appointments WHERE appointment_id = NULLIF(p->>'appointment_id', '')::bigint
     AND clinic_id = NULLIF(p->>'clinic_id', '')::bigint FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND', 'send', false); END IF;
  IF NOT EXISTS (SELECT 1 FROM wa.audit_logs l WHERE l.entity_type = 'appointment' AND l.entity_id = a.appointment_id::text
                    AND l.action = 'doctor_away_cancel') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_A_DOCTOR_AWAY_CANCEL', 'send', false);
  END IF;
  IF NOT v_ok THEN
    IF a.status = 'cancelled' THEN
      UPDATE wa.appointments SET status = 'confirmed', schedule_version = schedule_version + 1, updated_at = now()
       WHERE appointment_id = a.appointment_id;
      PERFORM wa.fn_schedule_reminders(jsonb_build_object('appointment_id', a.appointment_id));
      PERFORM wa.audit(a.clinic_id, 'system', 'doctor_away_restored', 'appointment', a.appointment_id::text,
                       jsonb_build_object('calcom_error', left(COALESCE(p->>'calcom_error', ''), 300)));
      PERFORM wa.raise_alert(a.clinic_id, 'warning', 'doctor_away_cancel_failed',
              'Doctor away: the booking calendar did not cancel booking ' || a.booking_id || '. It is still booked: please call the patient.',
              jsonb_build_object('appointment_id', a.appointment_id), 'doctor_away_fail:' || a.appointment_id);
    END IF;
    RETURN jsonb_build_object('ok', true, 'appointment_id', a.appointment_id, 'outcome', 'calcom_failed', 'send', false,
                              'message', 'The booking calendar did not cancel it: still booked, call the patient');
  END IF;
  v_type := COALESCE((SELECT l.details->>'message_type' FROM wa.audit_logs l WHERE l.entity_type = 'appointment'
                        AND l.entity_id = a.appointment_id::text AND l.action = 'doctor_away_cancel' ORDER BY l.id DESC LIMIT 1), 'doctor_unavailable');
  v_ctx := wa.fn_message_context(jsonb_build_object('appointment_id', a.appointment_id, 'message_type', v_type,
                                                    'idempotency_key', 'away:' || a.booking_id));
  IF NOT COALESCE((v_ctx->>'ok')::boolean, false) THEN
    RETURN jsonb_build_object('ok', true, 'appointment_id', a.appointment_id, 'outcome', 'cancelled', 'send', false,
                              'message', 'Cancelled. No WhatsApp: ' || COALESCE(v_ctx->>'error', 'unknown') || ' ' || COALESCE(v_ctx->>'variables', ''));
  END IF;
  IF NOT COALESCE((v_ctx->>'consent_status')::boolean, false) THEN
    RETURN jsonb_build_object('ok', true, 'appointment_id', a.appointment_id, 'outcome', 'cancelled', 'send', false,
                              'message', 'Cancelled. No WhatsApp consent: call the patient');
  END IF;
  RETURN jsonb_build_object('ok', true, 'appointment_id', a.appointment_id, 'outcome', 'cancelled', 'send', true,
                            'message', 'Cancelled. WhatsApp message on its way', 'engine', v_ctx);
END $$;

-- What happened to the appointments of one doctor-away run (for the dashboard / staff). p: {clinic_id, appointment_ids[]}
CREATE OR REPLACE FUNCTION wa.fn_doctor_away_status(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT jsonb_build_object('ok', true, 'appointments', COALESCE(jsonb_agg(x ORDER BY x->>'start'), '[]'::jsonb))
    FROM (
      SELECT jsonb_build_object(
        'appointment_id', a.appointment_id, 'start', a.appointment_start,
        'time', to_char(a.appointment_start AT TIME ZONE a.appointment_timezone, 'FMHH12:MI AM'),
        'patient', COALESCE(NULLIF(btrim(pt.full_name), ''), 'Name unknown'), 'phone', pt.phone_e164,
        'status', a.status,
        'whatsapp', (SELECT l.message_status FROM wa.whatsapp_message_logs l WHERE l.idempotency_key = 'away:' || a.booking_id
                      ORDER BY l.id DESC LIMIT 1),
        'whatsapp_reason', (SELECT l.failure_reason FROM wa.whatsapp_message_logs l WHERE l.idempotency_key = 'away:' || a.booking_id
                             ORDER BY l.id DESC LIMIT 1)) AS x
        FROM wa.appointments a JOIN wa.patients pt USING (patient_id)
       WHERE a.clinic_id = NULLIF(p->>'clinic_id', '')::bigint
         AND a.appointment_id IN (SELECT jsonb_array_elements_text(COALESCE(p->'appointment_ids', '[]'::jsonb))::bigint)
    ) s
$$;

-- The front-desk dashboard's token (WA-24 accepts it as source 'desk'). Shown once; only the SHA-256 is stored.
CREATE OR REPLACE FUNCTION wa.fn_rotate_desk_token(p_clinic_slug text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_clinic bigint; v_token text := wa.random_token();
BEGIN
  SELECT clinic_id INTO v_clinic FROM wa.clinic_config WHERE clinic_slug = p_clinic_slug;
  IF v_clinic IS NULL THEN RAISE EXCEPTION 'clinic % not found', p_clinic_slug; END IF;
  INSERT INTO wa.clinic_secrets(clinic_id, secret_name, secret_value) VALUES (v_clinic, 'desk_api_token_sha256', wa.sha256_hex(v_token))
  ON CONFLICT (clinic_id, secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value, updated_at = now();
  PERFORM wa.audit(v_clinic, 'operator', 'rotate_desk_token', 'clinic', v_clinic::text, '{}'::jsonb);
  RETURN v_token;
END $$;

-- =====================================================================
-- DPDP DATA REQUESTS (2026-11-24). Patients can ask for a copy of their data or to delete it ("MY DATA",
-- "DELETE MY DATA" on WhatsApp, or staff record a request from a call / visit). The front desk sees open requests
-- with a due date and acts on them from the dashboard (WA-25): export, erase, done or rejected (with a note).
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_patient_data_export(p_clinic bigint, p_patient bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT jsonb_build_object(
    'generated_at', now(),
    'clinic', (SELECT jsonb_build_object('name', clinic_name, 'phone', clinic_phone_display) FROM wa.clinic_config WHERE clinic_id = p_clinic),
    'patient', (SELECT jsonb_build_object('name', full_name, 'phone', phone_e164, 'email', email, 'whatsapp_stopped', whatsapp_opted_out,
                                          'first_seen', created_at) FROM wa.patients WHERE patient_id = p_patient AND clinic_id = p_clinic),
    'consents', COALESCE((SELECT jsonb_agg(jsonb_build_object('purpose', purpose, 'status', status, 'how', source, 'when', recorded_at) ORDER BY recorded_at)
                            FROM wa.patient_consents WHERE patient_id = p_patient), '[]'::jsonb),
    'appointments', COALESCE((SELECT jsonb_agg(jsonb_build_object('doctor', d.display_name, 'start', a.appointment_start, 'status', a.status,
                                                                  'booked_at', a.created_at) ORDER BY a.appointment_start)
                                FROM wa.appointments a LEFT JOIN wa.doctors d USING (doctor_id) WHERE a.patient_id = p_patient AND a.clinic_id = p_clinic), '[]'::jsonb),
    'whatsapp_sent', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', message_type, 'when', created_at, 'status', message_status) ORDER BY created_at)
                                 FROM wa.whatsapp_message_logs WHERE patient_id = p_patient AND clinic_id = p_clinic), '[]'::jsonb),
    'whatsapp_received', COALESCE((SELECT jsonb_agg(jsonb_build_object('when', received_at, 'text', text_body) ORDER BY received_at)
                                     FROM wa.inbound_messages WHERE patient_id = p_patient AND clinic_id = p_clinic), '[]'::jsonb),
    'note', 'Messages older than the retention period are already deleted automatically. Calendar bookings are also kept in the clinic''s booking calendar.')
$$;

-- Anonymise one patient of one clinic. Appointment rows stay (without name / number) so the clinic's counts stay right.
CREATE OR REPLACE FUNCTION wa.fn_patient_erase(p_clinic bigint, p_patient bigint, p_actor text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE pt wa.patients; v_uids jsonb;
BEGIN
  SELECT * INTO pt FROM wa.patients WHERE patient_id = p_patient AND clinic_id = p_clinic FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'PATIENT_NOT_FOUND'); END IF;
  SELECT COALESCE(jsonb_agg(booking_id), '[]'::jsonb) INTO v_uids FROM wa.appointments
   WHERE patient_id = p_patient AND status IN ('confirmed', 'pending') AND appointment_start > now();
  UPDATE wa.reminder_jobs rj SET status = 'cancelled', skip_reason = 'PATIENT_DATA_ERASED'
    FROM wa.appointments x WHERE rj.appointment_id = x.appointment_id AND x.patient_id = p_patient AND rj.status = 'pending';
  UPDATE wa.followups SET status = 'cancelled' WHERE patient_id = p_patient AND status = 'scheduled';
  PERFORM wa.record_consent(p_patient, purpose, 'revoked', 'staff', 'Data erasure: patient asked for their data to be deleted', left(p_actor, 80))
     FROM unnest(ARRAY['appointment_updates', 'feedback', 'followup']) AS purpose;
  IF pt.phone_e164 IS NOT NULL THEN
    UPDATE wa.inbound_messages SET text_body = NULL, from_phone = 'erased' WHERE clinic_id = p_clinic AND from_phone = pt.phone_e164;
    UPDATE wa.whatsapp_message_logs SET patient_phone = NULL WHERE clinic_id = p_clinic AND patient_phone = pt.phone_e164;
    DELETE FROM wa.ai_turns WHERE clinic_id = p_clinic AND patient_phone = pt.phone_e164;
    DELETE FROM wa.ai_conversations WHERE clinic_id = p_clinic AND patient_phone = pt.phone_e164;
    UPDATE wa.data_requests SET phone_e164 = NULL WHERE clinic_id = p_clinic AND phone_e164 = pt.phone_e164;
  END IF;
  UPDATE wa.inbound_messages SET text_body = NULL WHERE patient_id = p_patient;
  UPDATE wa.whatsapp_message_logs SET patient_phone = NULL WHERE patient_id = p_patient;
  UPDATE wa.appointments SET attendee_name = 'Deleted patient' WHERE clinic_id = p_clinic AND patient_id = p_patient;   -- audit #14
  UPDATE wa.patients SET full_name = 'Deleted patient', phone_e164 = NULL, email = NULL, whatsapp_opted_out = true,
                         opted_out_at = COALESCE(opted_out_at, now()), updated_at = now()
   WHERE patient_id = p_patient;
  PERFORM wa.audit(p_clinic, left(p_actor, 80), 'patient_erased', 'patient', p_patient::text, jsonb_build_object('future_bookings', v_uids));
  RETURN jsonb_build_object('ok', true, 'patient_id', p_patient, 'calcom_bookings_to_delete', v_uids,
    'message', 'Deleted from this system. ' || CASE WHEN jsonb_array_length(v_uids) > 0
      THEN 'Also cancel their ' || jsonb_array_length(v_uids) || ' upcoming booking(s) in the booking calendar and delete them there.'
      ELSE 'Also delete their past bookings in the booking calendar if the clinic does not need them.' END);
END $$;

-- Front desk actions on a request (WA-25, desk token). p: {clinic_id (from the token), request_id, action, note, actor}
--   list | export | erase | done | reject | record (new request from a call/visit: phone, kind, source)
CREATE OR REPLACE FUNCTION wa.fn_data_request_action(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_clinic bigint := NULLIF(p->>'clinic_id', '')::bigint; v_action text := lower(COALESCE(p->>'action', ''));
  v_actor text := left(COALESCE(NULLIF(btrim(p->>'actor'), ''), 'front desk'), 80); v_note text := left(NULLIF(btrim(p->>'note'), ''), 500);
  r wa.data_requests; c wa.clinic_config; v_phone text; v_pid bigint; v_res jsonb;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = v_clinic;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  IF v_action = 'list' THEN
    RETURN jsonb_build_object('ok', true, 'requests', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', d.id, 'kind', d.kind, 'status', d.status, 'source', d.source, 'patient', COALESCE(pt.full_name, 'Unknown'), 'phone', d.phone_e164,
      'created_at', d.created_at, 'due_at', d.due_at, 'overdue', d.status = 'open' AND d.due_at < now(), 'note', d.note,
      'closed_at', d.closed_at, 'closed_by', d.closed_by, 'has_patient', d.patient_id IS NOT NULL) ORDER BY (d.status = 'open') DESC, d.due_at)
      FROM wa.data_requests d LEFT JOIN wa.patients pt ON pt.patient_id = d.patient_id
     WHERE d.clinic_id = v_clinic AND (d.status = 'open' OR d.closed_at > now() - interval '30 days')), '[]'::jsonb));
  END IF;
  IF v_action = 'record' THEN
    v_phone := wa.normalize_phone(p->>'phone', COALESCE(c.default_country_code, '91'));
    IF v_phone IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_PHONE', 'message', 'Enter the patient''s mobile number.'); END IF;
    IF COALESCE(p->>'kind', '') NOT IN ('access', 'erasure', 'correction', 'withdraw_consent', 'grievance') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_KIND');
    END IF;
    SELECT patient_id INTO v_pid FROM wa.patients WHERE clinic_id = v_clinic AND phone_e164 = v_phone;
    INSERT INTO wa.data_requests(clinic_id, patient_id, phone_e164, kind, source, note)
    VALUES (v_clinic, v_pid, v_phone, p->>'kind', COALESCE(NULLIF(p->>'source', ''), 'phone'), v_note) RETURNING * INTO r;
    PERFORM wa.audit(v_clinic, v_actor, 'data_request_recorded', 'data_request', r.id::text, jsonb_build_object('kind', r.kind));
    RETURN jsonb_build_object('ok', true, 'request_id', r.id, 'message', 'Request recorded. Answer it by ' || to_char(r.due_at AT TIME ZONE c.timezone, 'Dy FMDD Mon'));
  END IF;

  SELECT * INTO r FROM wa.data_requests WHERE id = NULLIF(p->>'request_id', '')::bigint AND clinic_id = v_clinic FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'REQUEST_NOT_FOUND'); END IF;
  IF v_action = 'export' THEN
    IF r.patient_id IS NULL THEN RETURN jsonb_build_object('ok', true, 'data', jsonb_build_object('note', 'No patient record for this number: the clinic holds no data about them in this system.')); END IF;
    PERFORM wa.audit(v_clinic, v_actor, 'patient_data_exported', 'data_request', r.id::text, '{}'::jsonb);
    RETURN jsonb_build_object('ok', true, 'data', wa.fn_patient_data_export(v_clinic, r.patient_id));
  END IF;
  IF r.status <> 'open' THEN RETURN jsonb_build_object('ok', false, 'error', 'ALREADY_CLOSED', 'message', 'This request is already closed.'); END IF;
  IF v_action = 'erase' THEN
    IF r.kind <> 'erasure' THEN RETURN jsonb_build_object('ok', false, 'error', 'NOT_AN_ERASURE_REQUEST'); END IF;
    IF r.patient_id IS NULL THEN v_res := jsonb_build_object('ok', true, 'message', 'No patient record for this number: nothing to delete.');
    ELSE v_res := wa.fn_patient_erase(v_clinic, r.patient_id, v_actor); END IF;
    UPDATE wa.data_requests SET status = 'done', closed_at = now(), closed_by = v_actor, phone_e164 = NULL,
                                note = COALESCE(v_note, note, 'Erased') WHERE id = r.id;
    RETURN v_res || jsonb_build_object('request_id', r.id);
  END IF;
  IF v_action IN ('done', 'reject') THEN
    IF v_action = 'reject' AND v_note IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'NOTE_REQUIRED', 'message', 'Write why it is rejected.'); END IF;
    UPDATE wa.data_requests SET status = CASE WHEN v_action = 'done' THEN 'done' ELSE 'rejected' END, closed_at = now(), closed_by = v_actor,
                                note = COALESCE(v_note, note) WHERE id = r.id;
    PERFORM wa.audit(v_clinic, v_actor, 'data_request_' || v_action, 'data_request', r.id::text, jsonb_build_object('note', v_note));
    RETURN jsonb_build_object('ok', true, 'request_id', r.id);
  END IF;
  RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_ACTION');
END $$;


-- =====================================================================
-- DOCTOR RUNNING LATE (2026-11-25): tell today's remaining patients of one doctor (or all) that the doctor is about
-- N minutes late, with a link to move their booking. Nothing is cancelled. p: {clinic_id (from the token), doctor_key | 'all',
-- minutes 5..240, mode preview|apply, actor}. apply returns WA-02 inputs ("sends") for patients with WhatsApp consent.
-- Sending the same delay twice the same day does nothing (key late:<uid>:<day>:<minutes>); a new delay is a new message.
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_doctor_late(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; v_mode text := lower(COALESCE(NULLIF(p->>'mode', ''), 'preview')); v_min int; v_all boolean; v_docs bigint[];
  v_actor text := left(COALESCE(NULLIF(btrim(p->>'actor'), ''), 'front desk'), 80); v_day date; r record; v_ctx jsonb;
  v_list jsonb := '[]'::jsonb; v_sends jsonb := '[]'::jsonb; v_wa boolean; v_name text;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = NULLIF(p->>'clinic_id', '')::bigint AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  IF v_mode NOT IN ('preview', 'apply') THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_MODE'); END IF;
  IF COALESCE(p->>'minutes', '') !~ '^\d{1,3}$' OR (p->>'minutes')::int NOT BETWEEN 5 AND 240 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_MINUTES', 'message', 'Delay must be 5 to 240 minutes.');
  END IF;
  v_min := (p->>'minutes')::int;
  v_all := lower(btrim(COALESCE(p->>'doctor_key', ''))) = 'all';
  SELECT array_agg(doctor_id), string_agg(display_name, ', ') INTO v_docs, v_name FROM wa.doctors
   WHERE clinic_id = c.clinic_id AND active AND (v_all OR lower(doctor_key) = lower(btrim(COALESCE(p->>'doctor_key', ''))));
  IF v_docs IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'DOCTOR_NOT_FOUND', 'message', 'Choose one of this clinic''s doctors.'); END IF;
  v_day := (now() AT TIME ZONE c.timezone)::date;
  FOR r IN SELECT a.*, pt.full_name, pt.phone_e164, pt.whatsapp_opted_out
             FROM wa.appointments a JOIN wa.patients pt USING (patient_id)
            WHERE a.clinic_id = c.clinic_id AND a.doctor_id = ANY (v_docs) AND a.status = 'confirmed'
              AND a.appointment_start >= now() - interval '10 minutes' AND (a.appointment_start AT TIME ZONE c.timezone)::date = v_day
            ORDER BY a.appointment_start LOOP
    v_wa := NOT r.whatsapp_opted_out AND wa.has_consent(r.patient_id, 'appointment_updates');
    v_list := v_list || jsonb_build_object('appointment_id', r.appointment_id, 'time', to_char(r.appointment_start AT TIME ZONE r.appointment_timezone, 'FMHH12:MI AM'),
      'patient', COALESCE(NULLIF(btrim(r.attendee_name), ''), NULLIF(btrim(r.full_name), ''), 'Name unknown'), 'phone', r.phone_e164, 'whatsapp', v_wa, 'is_test', r.is_test);
    IF v_mode = 'apply' AND v_wa THEN
      v_ctx := wa.fn_message_context(jsonb_build_object('appointment_id', r.appointment_id, 'message_type', 'doctor_running_late',
                 'idempotency_key', 'late:' || r.booking_id || ':' || to_char(v_day, 'YYYYMMDD') || ':' || v_min,
                 'extra', jsonb_build_object('delay_minutes', v_min::text)));
      IF COALESCE((v_ctx->>'ok')::boolean, false) THEN v_sends := v_sends || v_ctx; END IF;
    END IF;
  END LOOP;
  IF v_mode = 'apply' THEN
    PERFORM wa.audit(c.clinic_id, v_actor, 'doctor_running_late', 'doctor', CASE WHEN v_all THEN 'all' ELSE v_docs[1]::text END,
                     jsonb_build_object('minutes', v_min, 'patients', jsonb_array_length(v_list), 'messages', jsonb_array_length(v_sends)));
  END IF;
  RETURN jsonb_build_object('ok', true, 'mode', v_mode, 'doctor', CASE WHEN v_all THEN 'All doctors' ELSE v_name END, 'minutes', v_min,
    'count', jsonb_array_length(v_list), 'appointments', v_list, 'sends', v_sends,
    'message', CASE WHEN jsonb_array_length(v_list) = 0 THEN 'No more patients today for this doctor.'
                    WHEN v_mode = 'preview' THEN jsonb_array_length(v_list) || ' patient(s) today. Those with WhatsApp get the message; call the others.'
                    ELSE jsonb_array_length(v_sends) || ' WhatsApp message(s) on their way.' END);
END $$;

-- =====================================================================
-- VOICE CALLS (2026-11-25): store every AI receptionist call for the dashboard (calls, transcripts, results,
-- sentiment, duration, minutes). Input = OmniDimension post-call webhook body (WA-27) OR one row of the call-log API.
-- The agent id decides the clinic (platform setting voice_agents {"<agent_id>": "<clinic_slug>"}).
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.fn_record_voice_call(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  v_id bigint := COALESCE(NULLIF(p->>'call_id', ''), NULLIF(p->>'id', ''))::bigint;
  v_agent bigint := COALESCE(NULLIF(p->>'bot_id', ''), NULLIF(p->>'agent_id', ''), NULLIF(p->>'bot', ''))::bigint;
  v_rep jsonb := COALESCE(p->'call_report', '{}'::jsonb);
  v_slug text; c wa.clinic_config; v_lines text[]; v_dir text := lower(COALESCE(p->>'call_direction', ''));
  v_from text; v_to text; v_caller text; v_pid bigint; v_start timestamptz; v_dur int; v_tools jsonb; v_ex jsonb;
  v_outcome text; v_doc text; v_sent text; v_t jsonb; v_act text; v_ok boolean; v_text text;
BEGIN
  IF v_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'NO_CALL_ID'); END IF;
  v_slug := COALESCE(wa.setting('voice_agents')->>COALESCE(v_agent::text, ''), NULLIF(p->>'clinic_slug', ''));
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_slug = v_slug;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_AGENT', 'agent_id', v_agent); END IF;
  v_lines := ARRAY(SELECT jsonb_array_elements_text(COALESCE(wa.setting('voice_agent_lines', c.clinic_id), '["918000000000"]'::jsonb)));
  v_from := regexp_replace(COALESCE(p->>'from_number', ''), '[^0-9]', '', 'g');
  v_to   := regexp_replace(COALESCE(p->>'to_number', ''), '[^0-9]', '', 'g');
  v_caller := CASE WHEN v_from = ANY (v_lines) THEN v_to ELSE v_from END;
  v_caller := wa.normalize_phone(NULLIF(v_caller, ''), COALESCE(c.default_country_code, '91'));
  SELECT patient_id INTO v_pid FROM wa.patients WHERE clinic_id = c.clinic_id AND phone_e164 = v_caller;
  -- webhook: "YYYY-MM-DD HH:MM:SS" UTC; call-log API: "MM/DD/YYYY HH:MM:SS" (UTC)
  v_start := CASE WHEN COALESCE(p->>'start_time', p->>'call_date', '') ~ '^\d{4}-' THEN (COALESCE(p->>'start_time', p->>'call_date') || '+00')::timestamptz
                  WHEN COALESCE(p->>'time_of_call', '') ~ '^\d{2}/' THEN (to_timestamp(p->>'time_of_call', 'MM/DD/YYYY HH24:MI:SS') AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                  ELSE now() END;
  v_dur := round(COALESCE(NULLIF(p->>'call_duration_in_seconds', '')::numeric,
                          CASE WHEN COALESCE(p->>'call_duration', '') ~ '^\d+(\.\d+)?$' THEN (p->>'call_duration')::numeric END, 0));
  v_tools := COALESCE(v_rep->'tool_calls', '[]'::jsonb);
  v_ex := COALESCE(v_rep->'extracted_variables', p->'extracted_variables', '{}'::jsonb);
  IF jsonb_typeof(v_ex) <> 'object' THEN v_ex := '{}'::jsonb; END IF;
  v_sent := initcap(NULLIF(COALESCE(v_rep->>'sentiment', p->>'sentiment_score'), ''));
  v_text := COALESCE(NULLIF(v_rep->>'full_conversation', ''), replace(NULLIF(p->>'call_conversation', ''), '<br/>', E'\n'));

  -- what happened: the clinic's own tools are the truth; the extracted status is the fallback (call-log rows)
  FOR v_t IN SELECT * FROM jsonb_array_elements(v_tools) LOOP
    v_act := lower(COALESCE(v_t->'input'->>'action', ''));
    v_ok := COALESCE(v_t->>'status', '') = 'success' AND COALESCE((v_t->'output'->>'http_status')::int, 200) < 300
            AND COALESCE(v_t->'output'->>'response', '') NOT LIKE '%"ok":false%' AND COALESCE(v_t->'output'->>'response', '') NOT LIKE '%"ok": false%';
    IF v_ok AND v_act = 'book_appointment' THEN v_outcome := 'booked'; v_doc := COALESCE(v_t->'input'->>'doctor_id', v_doc);
    ELSIF v_ok AND v_act = 'cancel_appointment' THEN v_outcome := 'cancelled'; v_doc := COALESCE(v_t->'input'->>'doctor_id', v_doc);
    ELSIF v_ok AND v_act = 'reschedule_appointment' THEN v_outcome := 'rescheduled'; v_doc := COALESCE(v_t->'input'->>'doctor_id', v_doc);
    ELSIF v_outcome IS NULL AND v_act IN ('check_availability', 'find_booking') THEN v_outcome := 'enquiry'; v_doc := COALESCE(v_t->'input'->>'doctor_id', v_doc);
    END IF;
  END LOOP;
  IF v_outcome IS NULL THEN
    v_outcome := CASE lower(COALESCE(v_ex->>'appointment_status', ''))
                   WHEN 'booked' THEN 'booked' WHEN 'cancelled' THEN 'cancelled' WHEN 'rescheduled' THEN 'rescheduled' ELSE NULL END;
  END IF;
  IF COALESCE((p->>'transferred')::boolean, false) OR COALESCE((p->>'is_call_transfer')::boolean, false) THEN v_outcome := COALESCE(v_outcome, 'transferred'); END IF;
  IF v_text ~* '(108|emergency|ambulance|chest pain|gunde noppi)' AND v_outcome IS NULL THEN v_outcome := 'emergency'; END IF;
  v_outcome := COALESCE(v_outcome, CASE WHEN lower(COALESCE(p->>'call_status', '')) = 'completed' THEN 'enquiry' ELSE 'none' END);
  IF v_doc IS NULL AND COALESCE(v_ex->>'doctor_name', '') ~* 'ravi' THEN v_doc := 'ravi'; END IF;
  IF v_doc IS NULL AND COALESCE(v_ex->>'doctor_name', '') ~* 'ram' THEN v_doc := 'ram'; END IF;

  INSERT INTO wa.voice_calls(verified, call_id, clinic_id, agent_id, direction, caller_phone, patient_id, started_at, duration_s, status, hangup_source,
                             sentiment, summary, transcript, outcome, doctor_key, extracted, tools, cost_usd, transferred, low_interaction)
  VALUES (COALESCE((p->>'_verified')::boolean, false), v_id, c.clinic_id, v_agent, NULLIF(v_dir, ''), v_caller, v_pid, v_start, v_dur, NULLIF(p->>'call_status', ''),
          NULLIF(NULLIF(p->>'hangup_source', ''), 'false'), v_sent,
          left(COALESCE(NULLIF(v_rep->>'summary', ''), NULLIF(p->>'sentiment_analysis_details', '')), 2000), left(v_text, 20000),
          v_outcome, v_doc, v_ex,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', x->>'name', 'action', x->'input'->>'action', 'status', x->>'status',
                                                        'ms', x->>'duration_ms')), '[]'::jsonb) FROM jsonb_array_elements(v_tools) x),
          NULLIF(p->>'call_cost', '')::numeric,
          COALESCE((p->>'transferred')::boolean, (p->>'is_call_transfer')::boolean, false), COALESCE((p->>'low_interaction')::boolean, false))
  ON CONFLICT (call_id) DO UPDATE SET
    verified = voice_calls.verified OR COALESCE((p->>'_verified')::boolean, false),
    sentiment = COALESCE(EXCLUDED.sentiment, voice_calls.sentiment), summary = COALESCE(EXCLUDED.summary, voice_calls.summary),
    transcript = COALESCE(EXCLUDED.transcript, voice_calls.transcript),
    outcome = CASE WHEN voice_calls.outcome IN ('enquiry', 'none') THEN EXCLUDED.outcome ELSE voice_calls.outcome END,
    cost_usd = COALESCE(EXCLUDED.cost_usd, voice_calls.cost_usd), duration_s = COALESCE(EXCLUDED.duration_s, voice_calls.duration_s);
  RETURN jsonb_build_object('ok', true, 'call_id', v_id, 'outcome', v_outcome, 'clinic_id', c.clinic_id);
END $$;

-- Wallet snapshot from the OmniDimension balance API (WA-27 sync). p = the API's JSON body.
CREATE OR REPLACE FUNCTION wa.fn_save_voice_balance(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
BEGIN
  IF NOT COALESCE((p->>'success')::boolean, false) THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_BALANCE_ANSWER'); END IF;
  INSERT INTO wa.platform_settings(setting_key, setting_value, description)
  VALUES ('voice_balance', jsonb_build_object('amount_usd', p->'balance'->'amount', 'minutes', p->'estimated_minutes_remaining',
            'rate_usd', p->'rates_per_minute_usd', 'plan', p->'plan'->>'name', 'checked_at', now()), 'Last OmniDimension wallet check (WA-27).')
  ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now();
  RETURN jsonb_build_object('ok', true);
END $$;

-- WA-27: the OmniDimension API key and agent ids (n8n only; never shown). key is null until the operator saves one.
CREATE OR REPLACE FUNCTION wa.fn_voice_api(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT jsonb_build_object('has_key', EXISTS (SELECT 1 FROM wa.app_secrets WHERE secret_name = 'omnidim_api_key'),
    'key', (SELECT secret_value FROM wa.app_secrets WHERE secret_name = 'omnidim_api_key'),
    'base', 'https://omnidim.io/api/v1',
    'agents', COALESCE((SELECT jsonb_agg(k) FROM jsonb_object_keys(COALESCE(wa.setting('voice_agents'), '{}'::jsonb)) k), '[]'::jsonb))
$$;

INSERT INTO wa.schema_migrations(version) VALUES ('002_functions') ON CONFLICT DO NOTHING;
COMMIT;
