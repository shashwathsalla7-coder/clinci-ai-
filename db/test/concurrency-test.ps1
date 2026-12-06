# Scenario 21 on REAL PostgreSQL: two dispatchers claim at the same moment.
# Creates 10 due jobs on is_test appointments, then two parallel sessions each claim up to 6
# inside an open transaction (locks held for 3 s). They must get disjoint sets: 6 + 4.
# Cleans up its own test rows. Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File db\test\concurrency-test.ps1
$ErrorActionPreference = 'Stop'
$psql = { param($sql) docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -v ON_ERROR_STOP=1 -Atc $sql }

& $psql "UPDATE wa.platform_settings SET setting_value='false' WHERE setting_key='dispatcher_enabled'" | Out-Null   # keep WA-21 out of the way
try {
  $due = & $psql "SELECT count(*) FROM wa.reminder_jobs WHERE status='pending' AND next_attempt_at <= now()"
  if ([int]$due -gt 0) { "STOP: $due real job(s) are due right now; run this test when none are due."; exit 2 }
  & $psql "SELECT wa.fn_purge_test_data('{}'::jsonb)" | Out-Null
  & $psql @"
DO `$`$
DECLARE i int; r jsonb;
BEGIN
  FOR i IN 1..10 LOOP
    r := wa.fn_apply_booking_state(jsonb_build_object('booking_uid','conc_'||i,'event_type_id',7242057,
          'start', (now() + interval '3 days' + i * interval '1 hour')::text, 'end', (now() + interval '3 days 30 minutes' + i * interval '1 hour')::text,
          'booking_status','accepted','attendee_name','Concurrency Test','attendee_phone','+919876543210','is_test',true));
    PERFORM wa.fn_schedule_reminders(jsonb_build_object('appointment_id', r->>'appointment_id'));
    PERFORM wa.fn_test_make_due(jsonb_build_object('booking_uid','conc_'||i,'reminder_type','reminder_24h'));
  END LOOP;
END `$`$;
"@ | Out-Null
  & $psql "UPDATE wa.platform_settings SET setting_value='true' WHERE setting_key='dispatcher_enabled'" | Out-Null

  $claim = {
    param($w)
    docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -Atc "BEGIN; SELECT string_agg(j->>'job_id', ',') FROM jsonb_array_elements((wa.fn_claim_due_jobs(jsonb_build_object('worker_id', '$w', 'batch_size', 6)))->'jobs') j; SELECT pg_sleep(3); COMMIT;"
  }
  $a = Start-Job -ScriptBlock $claim -ArgumentList 'concA'
  $b = Start-Job -ScriptBlock $claim -ArgumentList 'concB'
  $ra = (Receive-Job -Wait $a | Where-Object { $_ -match '^\d' }) -split ','
  $rb = (Receive-Job -Wait $b | Where-Object { $_ -match '^\d' }) -split ','
  $overlap = $ra | Where-Object { $rb -contains $_ }
  "Worker A claimed: $($ra -join ',')"
  "Worker B claimed: $($rb -join ',')"
  if (($ra.Count + $rb.Count) -eq 10 -and -not $overlap) { "PASS: two concurrent dispatchers claimed disjoint job sets" }
  else { "FAIL: overlap=[$($overlap -join ',')] total=$($ra.Count + $rb.Count)"; exit 1 }
}
finally {
  & $psql "UPDATE wa.platform_settings SET setting_value='true' WHERE setting_key='dispatcher_enabled'" | Out-Null
  & $psql "SELECT wa.fn_purge_test_data('{}'::jsonb)" | Out-Null
}
