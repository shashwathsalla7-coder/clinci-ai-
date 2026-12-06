-- 006 (2026-11-24): read-only login for the clinic dashboard.
-- It can READ the clinic data the dashboard shows and nothing else:
--   * no secrets (app_secrets, clinic_secrets), no raw webhook payloads, no AI prompts
--   * no INSERT/UPDATE/DELETE, no function execution
-- The password is NOT in this file; dashboard/setup-db-role.mjs sets a random one and writes dashboard/.env.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wa_dashboard') THEN
    CREATE ROLE wa_dashboard LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 5;
  END IF;
END $$;
ALTER ROLE wa_dashboard SET default_transaction_read_only = on;
ALTER ROLE wa_dashboard SET statement_timeout = '10s';
REVOKE ALL ON ALL TABLES IN SCHEMA wa FROM wa_dashboard;
GRANT USAGE ON SCHEMA wa TO wa_dashboard;
GRANT SELECT ON wa.clinic_config, wa.doctors, wa.patients, wa.patient_consents, wa.appointments,
  wa.reminder_jobs, wa.whatsapp_message_logs, wa.inbound_messages, wa.staff_escalations,
  wa.followups, wa.failed_jobs, wa.admin_alerts, wa.whatsapp_templates, wa.whatsapp_accounts,
  wa.webhook_events, wa.automation_settings, wa.platform_settings, wa.data_requests, wa.voice_calls, wa.audit_logs TO wa_dashboard;

-- Functions: 004 revoked PUBLIC execute once, but functions re-created later got PUBLIC execute back by default.
-- Many are SECURITY DEFINER (run as owner, can read secrets), so only wa_app (and the owner) may run them.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA wa FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA wa TO wa_app;
ALTER DEFAULT PRIVILEGES FOR ROLE wa_owner IN SCHEMA wa REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE wa_owner IN SCHEMA wa GRANT EXECUTE ON FUNCTIONS TO wa_app;

-- Desk token rotation is for the operator only (dashboard/setup-desk-token.mjs runs it as wa_owner).
REVOKE EXECUTE ON FUNCTION wa.fn_rotate_desk_token(text) FROM PUBLIC, wa_app;

INSERT INTO wa.schema_migrations(version) VALUES ('006_dashboard_role') ON CONFLICT DO NOTHING;
