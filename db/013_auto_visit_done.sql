-- 013 (2026-12-04): follow-ups even when reception forgets "Visit done".
-- A confirmed appointment that nobody marked is treated as VISITED auto_visit_done.after_hours (default 4) after it
-- ended: it becomes completed (completed_by 'auto: not marked by staff') and the post-visit follow-up (and feedback,
-- if switched on) is planned exactly as if reception had tapped Visit done. Reception can still change an
-- auto-marked visit to "Did not come" (fn_complete_consultation in 002 allows that one correction); the pending
-- post-visit message is then cancelled.
-- Only appointments that END after this migration ran are touched (setting "since"): old history is never back-filled.
-- Test bookings (is_test) are left alone. Runs every 5 minutes from WA-21 (fn_recover_stale_claims).
SET client_encoding TO 'UTF8';
BEGIN;

INSERT INTO wa.platform_settings (setting_key, setting_value, description)
VALUES ('auto_visit_done', jsonb_build_object('enabled', true, 'after_hours', 4, 'since', now()),
        'Unmarked visits count as done after_hours after the appointment ended (follow-up then goes out). since = first appointment end it applies to.')
ON CONFLICT (setting_key) DO NOTHING;

CREATE OR REPLACE FUNCTION wa.fn_auto_visit_done() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE r record; cfg jsonb; v_res jsonb; v_done int := 0; v_fu int := 0; v_clinics jsonb := '{}'::jsonb;
BEGIN
  FOR r IN SELECT a.appointment_id, a.clinic_id, a.appointment_end
             FROM wa.appointments a JOIN wa.clinic_config c USING (clinic_id)
            WHERE a.status = 'confirmed' AND NOT a.is_test AND c.active
              AND a.appointment_end < now() - interval '1 hour'           -- cheap pre-filter; exact hours per clinic below
              AND a.appointment_end > now() - interval '3 days'
            ORDER BY a.appointment_end
            LIMIT 200 LOOP
    cfg := COALESCE(wa.setting('auto_visit_done', r.clinic_id), '{}'::jsonb);
    CONTINUE WHEN NOT COALESCE((cfg->>'enabled')::boolean, false);
    CONTINUE WHEN r.appointment_end >= now() - make_interval(hours => COALESCE((cfg->>'after_hours')::int, 4));
    CONTINUE WHEN cfg ? 'since' AND r.appointment_end <= (cfg->>'since')::timestamptz;
    v_res := wa.fn_complete_consultation(jsonb_build_object('appointment_id', r.appointment_id, 'outcome', 'completed',
                                                            'completed_by', 'auto: not marked by staff'));
    CONTINUE WHEN NOT COALESCE((v_res->>'changed')::boolean, false);
    v_done := v_done + 1;
    IF COALESCE((wa.fn_schedule_followup(jsonb_build_object('appointment_id', r.appointment_id))->>'scheduled')::boolean, false) THEN
      v_fu := v_fu + 1;
    END IF;
    PERFORM wa.fn_schedule_feedback(jsonb_build_object('appointment_id', r.appointment_id));
    v_clinics := jsonb_set(v_clinics, ARRAY[r.clinic_id::text], to_jsonb(COALESCE((v_clinics->>r.clinic_id::text)::int, 0) + 1));
  END LOOP;
  -- tell reception (dashboard alert, once a day per clinic) so a patient who did not come can be corrected
  FOR r IN SELECT key::bigint AS clinic_id, value::int AS n FROM jsonb_each_text(v_clinics) LOOP
    PERFORM wa.raise_alert(r.clinic_id, 'info', 'visits_auto_marked',
      r.n || ' visit(s) were not marked, so they were counted as done and the follow-up message was planned. '
        || 'If a patient did NOT come, open the appointment and tap "Did not come".',
      jsonb_build_object('count', r.n), 'auto_visit_done:' || to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYYMMDD'));
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'auto_marked', v_done, 'followups_planned', v_fu);
END $$;
REVOKE ALL ON FUNCTION wa.fn_auto_visit_done() FROM PUBLIC;

INSERT INTO wa.schema_migrations(version) VALUES ('013_auto_visit_done') ON CONFLICT DO NOTHING;
COMMIT;
