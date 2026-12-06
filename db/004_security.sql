-- =====================================================================
-- Least-privilege role for n8n.
-- n8n connects as wa_app, which can ONLY run the wa.fn_* functions and
-- read tables (for test assertions). It cannot write tables directly and
-- cannot read wa.app_secrets or wa.clinic_secrets. Functions run as their owner (SECURITY DEFINER).
--
-- Set the password yourself afterwards, inside psql (never in chat):
--     \password wa_app
-- =====================================================================
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wa_app') THEN
    CREATE ROLE wa_app LOGIN;
  END IF;
END $$;

REVOKE ALL ON SCHEMA wa FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA wa FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wa FROM PUBLIC;

GRANT USAGE ON SCHEMA wa TO wa_app;
GRANT SELECT ON ALL TABLES IN SCHEMA wa TO wa_app;
REVOKE SELECT ON wa.app_secrets FROM wa_app;
REVOKE SELECT ON wa.clinic_secrets FROM wa_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA wa TO wa_app;

INSERT INTO wa.schema_migrations(version) VALUES ('004_security') ON CONFLICT DO NOTHING;
COMMIT;
