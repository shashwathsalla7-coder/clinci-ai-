-- 008 (2026-12-01, bug audit #14): each appointment keeps the name of the person it is FOR.
-- A son booking for his mother from his own phone: the patient record (one per phone number) stays his,
-- the appointment says "Saraswathi". Messages, reminders, the dashboard and the doctor's list use this name.
BEGIN;
ALTER TABLE wa.appointments ADD COLUMN IF NOT EXISTS attendee_name text;
UPDATE wa.appointments a SET attendee_name = p.full_name
  FROM wa.patients p
 WHERE p.patient_id = a.patient_id AND a.attendee_name IS NULL
   AND p.full_name IS NOT NULL AND p.full_name NOT IN ('Unknown', 'Patient');
INSERT INTO wa.schema_migrations(version) VALUES ('008_appointment_name') ON CONFLICT DO NOTHING;
COMMIT;
