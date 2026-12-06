# Checks the pilot clinic's stored Cal.com key works, and lists its event types
# (id, title, slug, booking fields). Never prints the key.
$key = (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c "SELECT s.secret_value FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='pilot-clinic' AND s.secret_name='calcom_api_key'").Trim()
$h = @{ Authorization = "Bearer $key"; 'cal-api-version' = '2024-06-14' }
try {
  $r = Invoke-RestMethod -Uri 'https://api.cal.com/v2/event-types' -Headers $h -TimeoutSec 30
  Write-Output 'KEY_WORKS'
  foreach ($e in $r.data) {
    $fields = ($e.bookingFields | ForEach-Object { $_.slug + $(if ($_.name) { '/' + $_.name } else { '' }) + ':' + $_.type + $(if ($_.required) { '*' } else { '' }) }) -join ', '
    Write-Output ("{0} | {1} | {2} | fields: {3}" -f $e.id, $e.title, $e.slug, $fields)
  }
} catch {
  Write-Output ('KEY_FAILED status=' + $_.Exception.Response.StatusCode.value__)
}
$key = $null
