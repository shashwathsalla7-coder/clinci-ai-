-- 011 (2026-12-01, bug audit P2): the "needs a person" list closes itself, staff can mark it done,
-- and reminders skipped while the system was off raise ONE alarm.
--   #6/#26  fn_auto_close_escalations (called by WA-23 every 10 min) + fn_resolve_escalation (dashboard "Done")
--   #13     fn_alert_late_reminders (called by WA-21 every 5 min through fn_recover_stale_claims)
SET client_encoding TO 'UTF8';
BEGIN;
ALTER TABLE wa.reminder_jobs ADD COLUMN IF NOT EXISTS late_alerted_at timestamptz;

-- Closes escalations nobody needs any more:
--   * the patient booked / cancelled / moved an appointment after asking for help (the question got answered)
--   * nothing happened for staff_alerts.auto_close_hours (default 48 h); emergencies after 7 days
-- Closed ones stay in the table (status resolved, assigned_to says why) for the record.
CREATE OR REPLACE FUNCTION wa.fn_auto_close_escalations() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE n_ans int; n_old int;
BEGIN
  UPDATE wa.staff_escalations e SET status = 'resolved', resolved_at = now(), assigned_to = 'auto: patient booked or changed an appointment after this'
   WHERE e.status <> 'resolved' AND e.reason <> 'emergency'
     AND EXISTS (SELECT 1 FROM wa.appointments a JOIN wa.patients ap ON ap.patient_id = a.patient_id
                  WHERE a.clinic_id = e.clinic_id
                    -- same person: the escalation's patient, or (unknown number then) the phone that wrote to us
                    AND (a.patient_id = e.patient_id
                         OR ap.phone_e164 = (SELECT i.from_phone FROM wa.inbound_messages i WHERE i.id = e.inbound_message_id))
                    AND (a.created_at > e.created_at
                         OR (a.status IN ('cancelled', 'rescheduled', 'completed') AND a.updated_at > e.created_at)));
  GET DIAGNOSTICS n_ans = ROW_COUNT;
  UPDATE wa.staff_escalations e SET status = 'resolved', resolved_at = now(),
         assigned_to = CASE WHEN e.reason = 'emergency' THEN 'auto: closed after 7 days' ELSE 'auto: closed after '
                            || COALESCE((wa.setting('staff_alerts', e.clinic_id)->>'auto_close_hours')::int, 48) || ' h' END
   WHERE e.status <> 'resolved'
     AND e.created_at < now() - CASE WHEN e.reason = 'emergency' THEN interval '7 days'
                                     ELSE make_interval(hours => COALESCE((wa.setting('staff_alerts', e.clinic_id)->>'auto_close_hours')::int, 48)) END;
  GET DIAGNOSTICS n_old = ROW_COUNT;
  IF n_ans + n_old > 0 THEN
    PERFORM wa.audit(NULL, 'system', 'escalations_auto_closed', 'staff_escalation', NULL,
                     jsonb_build_object('answered', n_ans, 'old', n_old));
  END IF;
  RETURN n_ans + n_old;
END $$;

-- Dashboard "Done" button (through WA-33 and the desk token: clinic_id comes from the token, never the browser).
CREATE OR REPLACE FUNCTION wa.fn_resolve_escalation(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE v_clinic bigint := NULLIF(p->>'clinic_id', '')::bigint; v_id bigint; v_actor text := left(COALESCE(NULLIF(btrim(p->>'actor'), ''), 'staff'), 80);
BEGIN
  BEGIN v_id := NULLIF(p->>'escalation_id', '')::bigint; EXCEPTION WHEN others THEN v_id := NULL; END;
  IF v_clinic IS NULL OR v_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'BAD_REQUEST'); END IF;
  UPDATE wa.staff_escalations SET status = 'resolved', resolved_at = now(), assigned_to = v_actor
   WHERE id = v_id AND clinic_id = v_clinic AND status <> 'resolved';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', EXISTS (SELECT 1 FROM wa.staff_escalations WHERE id = v_id AND clinic_id = v_clinic),
                              'error', CASE WHEN EXISTS (SELECT 1 FROM wa.staff_escalations WHERE id = v_id AND clinic_id = v_clinic)
                                            THEN NULL ELSE 'NOT_FOUND' END, 'already_done', true);
  END IF;
  PERFORM wa.audit(v_clinic, v_actor, 'escalation_done', 'staff_escalation', v_id::text, '{}'::jsonb);
  RETURN jsonb_build_object('ok', true, 'escalation_id', v_id);
END $$;

-- Reminders skipped as TOO_LATE (the system was off / asleep when they were due) -> one critical alarm per batch,
-- which also reaches the owner's WhatsApp (010). Each skipped reminder is counted once (late_alerted_at).
CREATE OR REPLACE FUNCTION wa.fn_alert_late_reminders() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE r record; v_total int := 0;
BEGIN
  FOR r IN SELECT a.clinic_id, array_agg(j.id) AS ids, count(*)::int AS n,
                  count(*) FILTER (WHERE j.reminder_type LIKE 'reminder%')::int AS n_rem
             FROM wa.reminder_jobs j JOIN wa.appointments a USING (appointment_id)
            WHERE j.skip_reason = 'TOO_LATE' AND j.late_alerted_at IS NULL AND NOT a.is_test
              AND j.updated_at > now() - interval '3 days'
            GROUP BY a.clinic_id LOOP
    PERFORM wa.raise_alert(r.clinic_id, 'critical', 'reminders_skipped_system_off',
      r.n || ' WhatsApp message(s) were NOT sent because the system was off or asleep when they were due'
        || CASE WHEN r.n_rem > 0 THEN ' (' || r.n_rem || ' appointment reminder(s))' ELSE '' END
        || '. Please check today''s patients on the dashboard and call them if needed. Keep the computer on (or move to the server).',
      jsonb_build_object('reminder_job_ids', to_jsonb(r.ids)), 'too_late:' || r.ids[array_upper(r.ids, 1)]);
    UPDATE wa.reminder_jobs SET late_alerted_at = now() WHERE id = ANY (r.ids);
    v_total := v_total + r.n;
  END LOOP;
  RETURN v_total;
END $$;

REVOKE ALL ON FUNCTION wa.fn_auto_close_escalations(), wa.fn_resolve_escalation(jsonb), wa.fn_alert_late_reminders() FROM PUBLIC;
INSERT INTO wa.schema_migrations(version) VALUES ('011_p2_fixes') ON CONFLICT DO NOTHING;
COMMIT;
