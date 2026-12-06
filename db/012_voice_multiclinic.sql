-- 012 (2026-12-03): Priya (voice AI) for MANY clinics.
-- Before: Priya's two calendar workflows had the pilot clinic's doctors, booking ids and Priya's own phone number
-- written into their code. Now each Priya sends her clinic_slug and the workflows read everything from here:
--   * the clinic's active doctors (doctor_key, name, booking type, two per-doctor booking-form flags)
--   * Priya's own phone line(s) for that clinic (setting voice_agent_lines), so an outbound call's patient is found
--   * the calendar key: the clinic's key, or a doctor's own key when that doctor's booking type lives in another
--     calendar account (wa.doctor_secrets; never readable by the dashboard login)
SET client_encoding TO 'UTF8';
BEGIN;

-- per-doctor booking-form differences (were "if doctor is ravi" in code)
ALTER TABLE wa.doctors ADD COLUMN IF NOT EXISTS voice_email_required boolean NOT NULL DEFAULT false;   -- booking form needs an email
ALTER TABLE wa.doctors ADD COLUMN IF NOT EXISTS calcom_whatsapp_field boolean NOT NULL DEFAULT true;   -- form has phone + whatsapp_consent fields

-- a doctor's own calendar key (only when the doctor is in a different calendar account than the clinic's key)
CREATE TABLE IF NOT EXISTS wa.doctor_secrets (
  doctor_id       bigint      PRIMARY KEY REFERENCES wa.doctors(doctor_id),
  calcom_api_key  text        NOT NULL CHECK (length(calcom_api_key) >= 16),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON wa.doctor_secrets FROM PUBLIC;

-- Priya's own line(s): platform default none, pilot = today's number (was AGENT_LINES in the workflow code)
INSERT INTO wa.platform_settings (setting_key, setting_value, description)
VALUES ('voice_agent_lines', '[]'::jsonb, 'The clinic''s own voice-AI phone numbers (digits). On an outbound call the patient is the OTHER number.')
ON CONFLICT (setting_key) DO NOTHING;
INSERT INTO wa.automation_settings (clinic_id, setting_key, setting_value, description, updated_by)
SELECT clinic_id, 'voice_agent_lines', '["918000000000"]'::jsonb, 'Priya''s number', 'migration 012'
  FROM wa.clinic_config WHERE clinic_slug = 'pilot-clinic'
ON CONFLICT (clinic_id, setting_key) DO NOTHING;

-- pilot: Dr Ravi's booking type is in another calendar account (needs email, no WhatsApp field) - audit #19/#20
UPDATE wa.doctors d SET voice_email_required = true, calcom_whatsapp_field = false
  FROM wa.clinic_config c
 WHERE c.clinic_id = d.clinic_id AND c.clinic_slug = 'pilot-clinic' AND d.doctor_key = 'ravi'
   AND d.calcom_event_type_id = 7242057;

-- Everything the voice workflows need for ONE clinic. p: { clinic_slug, doctor }  ("Dr Ravi", "ravi", ...)
-- "auth" is the calendar key for the requested doctor (doctor's own key, else the clinic's), or null.
CREATE OR REPLACE FUNCTION wa.fn_voice_clinic(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE c wa.clinic_config; v_doc text; d wa.doctors; v_key text; v_docs jsonb;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_slug = NULLIF(btrim(COALESCE(p->>'clinic_slug', '')), '') AND active;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND',
      'message', 'This clinic is not set up for calls. Say sorry and that the clinic team will call them back.');
  END IF;
  SELECT COALESCE(jsonb_object_agg(x.doctor_key, jsonb_build_object('doctor_name', x.display_name, 'eventTypeId', x.calcom_event_type_id,
           'email_required', x.voice_email_required, 'whatsapp_field', x.calcom_whatsapp_field) ORDER BY x.doctor_key), '{}'::jsonb)
    INTO v_docs
    FROM wa.doctors x WHERE x.clinic_id = c.clinic_id AND x.active AND x.calcom_event_type_id IS NOT NULL;
  -- "Dr. Ravi" / "doctor ravi" / "RAVI" -> ravi
  v_doc := regexp_replace(regexp_replace(lower(btrim(COALESCE(p->>'doctor', ''))), '^(dr\.?|doctor)\s*', ''), '[^a-z0-9_]', '', 'g');
  IF v_doc <> '' THEN
    SELECT * INTO d FROM wa.doctors WHERE clinic_id = c.clinic_id AND doctor_key = v_doc AND active AND calcom_event_type_id IS NOT NULL;
    IF FOUND THEN
      SELECT calcom_api_key INTO v_key FROM wa.doctor_secrets WHERE doctor_id = d.doctor_id;
      IF v_key IS NULL THEN
        SELECT secret_value INTO v_key FROM wa.clinic_secrets WHERE clinic_id = c.clinic_id AND secret_name = 'calcom_api_key';
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'clinic_id', c.clinic_id, 'clinic_slug', c.clinic_slug, 'clinic_name', c.clinic_name,
    'timezone', c.timezone, 'doctors', v_docs,
    'agent_lines', COALESCE(wa.setting('voice_agent_lines', c.clinic_id), '[]'::jsonb),
    'auth', CASE WHEN v_key IS NOT NULL THEN 'Bearer ' || v_key END);
END $$;
REVOKE ALL ON FUNCTION wa.fn_voice_clinic(jsonb) FROM PUBLIC;

INSERT INTO wa.schema_migrations(version) VALUES ('012_voice_multiclinic') ON CONFLICT DO NOTHING;
COMMIT;
