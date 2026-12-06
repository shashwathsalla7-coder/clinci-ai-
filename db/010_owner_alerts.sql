-- 010 (2026-12-01, bug audit #4 / #37): CRITICAL system alarms reach the clinic owner on WhatsApp.
-- WA-23 (every 10 min) already sends the staff "patients need a call" list; it now also sends new critical alarms
-- (backup failed, AI credit empty, booking not confirmed, WhatsApp/calendar key rejected, ...) with the approved
-- template owner_system_alert to the clinic's staff_whatsapp_numbers. Alarms of the whole platform (no clinic)
-- go through the first active clinic that can send (the operator's pilot clinic).
-- Each alarm is sent once (whatsapp_notified_at); nothing is sent until Meta approved the template; quiet hours apply.
SET client_encoding TO 'UTF8';
BEGIN;
ALTER TABLE wa.admin_alerts ADD COLUMN IF NOT EXISTS whatsapp_notified_at timestamptz;

CREATE OR REPLACE FUNCTION wa.fn_owner_alert_sends(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; t wa.whatsapp_templates; v_staff jsonb; v_env text; q jsonb; v_s time; v_e time; v_now time;
  v_platform_taken boolean := false; v_ids bigint[]; v_lines text[]; v_more int; v_text text; v_last bigint; s text; v_phone text;
  v_out jsonb := '[]'::jsonb; r record; v_quiet boolean;
BEGIN
  FOR c IN SELECT * FROM wa.clinic_config WHERE active ORDER BY clinic_id LOOP
    v_staff := COALESCE(wa.setting('staff_whatsapp_numbers', c.clinic_id), '[]'::jsonb);
    CONTINUE WHEN jsonb_array_length(v_staff) = 0;
    v_env := wa.clinic_environment(c.clinic_id);
    t := NULL;
    SELECT t2.* INTO t FROM wa.whatsapp_templates t2 JOIN wa.whatsapp_accounts acc USING (account_id)
     WHERE acc.clinic_id = c.clinic_id AND acc.environment = CASE WHEN v_env = 'LIVE' THEN 'LIVE' ELSE 'TEST_API' END
       AND t2.message_type = 'owner_system_alert'
     ORDER BY (t2.approval_status = 'APPROVED') DESC, t2.updated_at DESC LIMIT 1;
    CONTINUE WHEN t.template_id IS NULL OR (t.approval_status <> 'APPROVED' AND v_env <> 'DRY_RUN');
    -- this clinic can send: it also carries the platform's own alarms (only the first such clinic)
    IF NOT COALESCE((p->>'force')::boolean, false) THEN
      q := wa.setting('quiet_hours', c.clinic_id);
      IF q IS NOT NULL AND COALESCE((q->>'enabled')::boolean, false) THEN
        v_s := (q->>'start')::time; v_e := (q->>'end')::time; v_now := (now() AT TIME ZONE c.timezone)::time;
        v_quiet := CASE WHEN v_s > v_e THEN (v_now >= v_s OR v_now < v_e) ELSE (v_now >= v_s AND v_now < v_e) END;
        IF v_quiet THEN v_platform_taken := true; CONTINUE; END IF;
      END IF;
    END IF;

    v_ids := '{}'; v_lines := '{}'; v_more := 0; v_last := 0;
    FOR r IN SELECT a.id, a.message FROM wa.admin_alerts a
              WHERE a.severity = 'critical' AND a.status <> 'acknowledged' AND a.whatsapp_notified_at IS NULL
                -- these already reach staff through the patient list (escalations): no second message
                AND a.alert_type NOT IN ('patient_emergency', 'patient_needs_staff', 'booking_not_confirmed')
                AND a.created_at > now() - interval '24 hours'
                AND (a.clinic_id = c.clinic_id OR (a.clinic_id IS NULL AND NOT v_platform_taken))
              ORDER BY a.id FOR UPDATE OF a SKIP LOCKED LOOP
      s := left(regexp_replace(btrim(COALESCE(r.message, '')), '\s+', ' ', 'g'), 300);
      IF cardinality(v_lines) >= 3 OR length(array_to_string(v_lines || s, ' | ')) > 850 THEN
        v_more := v_more + 1;   -- all are marked: the rest is on the dashboard
      ELSE
        v_lines := v_lines || s;
      END IF;
      v_ids := v_ids || r.id; v_last := greatest(v_last, r.id);
    END LOOP;
    v_platform_taken := true;
    CONTINUE WHEN cardinality(v_ids) = 0;
    UPDATE wa.admin_alerts SET whatsapp_notified_at = now() WHERE id = ANY (v_ids);
    v_text := array_to_string(v_lines, ' | ') || CASE WHEN v_more > 0 THEN ' | +' || v_more || ' more on the dashboard' ELSE '' END;

    FOR s IN SELECT jsonb_array_elements_text(v_staff) LOOP
      v_phone := wa.normalize_phone(s, COALESCE(c.default_country_code, '91'));
      CONTINUE WHEN v_phone IS NULL;
      v_out := v_out || jsonb_build_object(
        'clinic_id', c.clinic_id, 'patient_phone', v_phone, 'recipient_kind', 'staff',
        'message_kind', 'template', 'message_type', 'owner_system_alert',
        'template_name', t.template_name, 'template_language', t.language,
        'template_variables', jsonb_build_array(c.clinic_name, v_text),
        'button_payloads', '[]'::jsonb, 'consent_status', true, 'environment', v_env,
        'idempotency_key', 'owneralert:' || c.clinic_id || ':' || v_last || ':' || v_phone);
    END LOOP;
    PERFORM wa.audit(c.clinic_id, 'system', 'owner_alert_whatsapp', 'clinic', c.clinic_id::text,
                     jsonb_build_object('alerts', cardinality(v_ids)));
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'sends', v_out);
END $$;
REVOKE ALL ON FUNCTION wa.fn_owner_alert_sends(jsonb) FROM PUBLIC;
INSERT INTO wa.schema_migrations(version) VALUES ('010_owner_alerts') ON CONFLICT DO NOTHING;
COMMIT;
