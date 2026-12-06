// Test clean-up (2026-12-01, bug audit #2). Live test scripts run against the REAL database; when they finish they
// call cleanupTestNoise() so their fake emergencies, alerts, failures and escalations do not bury real ones.
// Only rows created since the test started AND belonging to the test (fake numbers / e2e bookings / e2e clinic)
// are closed. Nothing is deleted: alerts → acknowledged, escalations → resolved, failed jobs/events → ignored.
import { spawnSync } from 'node:child_process';

const psql = (q) => {
  const r = spawnSync('docker', ['exec', '-i', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1'], { input: q, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr.trim().slice(0, 300));
  return r.stdout.trim();
};
const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'";

export function dbNow() { return psql('SELECT now();'); }

// since: timestamp from dbNow() taken before the test; phonePrefixes: fake numbers used; bookingPrefix: fake booking ids
export function cleanupTestNoise({ since, phonePrefixes = [], bookingPrefix = null, testClinics = [] }) {
  const likes = phonePrefixes.map((p) => `x LIKE ${lit(p + '%')}`).join(' OR ') || 'false';
  const out = psql(`
BEGIN;
CREATE TEMP TABLE t_esc AS
  SELECT e.id FROM wa.staff_escalations e
    LEFT JOIN wa.patients pt ON pt.patient_id = e.patient_id
    LEFT JOIN wa.inbound_messages im ON im.id = e.inbound_message_id
    LEFT JOIN wa.clinic_config c ON c.clinic_id = e.clinic_id
   WHERE e.created_at >= ${lit(since)}::timestamptz
     AND ((SELECT bool_or(${likes}) FROM unnest(ARRAY[pt.phone_e164, im.from_phone]) AS u(x))
          OR c.clinic_slug = ANY (ARRAY[${testClinics.map(lit).join(',') || "''"}]::text[]));
UPDATE wa.staff_escalations SET status = 'resolved', resolved_at = now() WHERE id IN (SELECT id FROM t_esc) AND status <> 'resolved';
UPDATE wa.admin_alerts a SET status = 'acknowledged'
 WHERE a.created_at >= ${lit(since)}::timestamptz AND a.status = 'new'
   AND ((a.context->>'escalation_id') ~ '^[0-9]+$' AND (a.context->>'escalation_id')::bigint IN (SELECT id FROM t_esc)
        OR a.clinic_id IN (SELECT clinic_id FROM wa.clinic_config WHERE clinic_slug = ANY (ARRAY[${testClinics.map(lit).join(',') || "''"}]::text[]))
        ${bookingPrefix ? `OR a.alert_type IN ('workflow_error', 'calcom_event_not_routable', 'unknown_phone_number_id', 'health_check')` : ''});
${bookingPrefix ? `UPDATE wa.webhook_events SET processing_status = 'ignored' WHERE received_at >= ${lit(since)}::timestamptz AND processing_status = 'failed' AND external_id LIKE ${lit(bookingPrefix + '%')};
UPDATE wa.failed_jobs SET status = 'ignored', resolved_at = now(), resolved_by = 'test clean-up' WHERE created_at >= ${lit(since)}::timestamptz AND status = 'open';` : ''}
SELECT 'cleaned ' || (SELECT count(*) FROM t_esc) || ' escalation(s)';
COMMIT;`);
  return out.split('\n').filter((l) => l.startsWith('cleaned')).join(' ');
}
