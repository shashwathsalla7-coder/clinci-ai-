-- 009 (2026-12-01, bug audit #37): WhatsApp template for system alarms to the clinic owner / operator
-- (backup failed, AI credit empty, booking not confirmed by the calendar, WhatsApp key rejected, ...).
-- Approved by the owner in chat on 1 Dec 2026. Copied as DRAFT to every connected WhatsApp number; submitted with
-- tools/whatsapp-setup.mjs <clinic> submit_templates <env> owner_system_alert_professional
SET client_encoding TO 'UTF8';
BEGIN;
INSERT INTO wa.template_catalog(message_type, template_name, language, category, body_text, variable_names, variable_examples, test_only, style, active, buttons)
VALUES ('owner_system_alert', 'owner_system_alert_professional', 'en', 'UTILITY',
$tpl$Clinic system alert for {{1}}:

{{2}}

Please open the clinic dashboard and check Alerts. This message is sent automatically.$tpl$,
  ARRAY['clinic_name','alert_text']::text[],
  ARRAY['Ravi Ram Clinic','The nightly backup failed. Docker may not be running.']::text[],
  false, 'professional', true, '[]'::jsonb)
ON CONFLICT (template_name, language) DO NOTHING;
SELECT wa.copy_catalog_templates(account_id, environment) FROM wa.whatsapp_accounts;
INSERT INTO wa.schema_migrations(version) VALUES ('009_owner_alert_template') ON CONFLICT DO NOTHING;
COMMIT;
