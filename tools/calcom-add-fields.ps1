# Adds the two booking questions WhatsApp automation needs to a Cal.com event type:
# required phone number (attendeePhoneNumber) + checkbox whatsapp_consent. Never prints the key.
param([int]$EventTypeId = 1000001)
$key = (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c "SELECT s.secret_value FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='pilot-clinic' AND s.secret_name='calcom_api_key'").Trim()
$h = @{ Authorization = "Bearer $key"; 'cal-api-version' = '2026-06-12'; 'Content-Type' = 'application/json' }
$body = @{ bookingFields = @(
  @{ field = 'attendeePhoneNumber'; slug = 'attendeePhoneNumber'; required = $true; hidden = $false; label = 'WhatsApp number' },
  @{ field = 'custom'; slug = 'whatsapp_consent'; type = 'checkbox'; label = 'Send me appointment updates on WhatsApp'; required = $false; hidden = $false },
  @{ field = 'custom'; slug = 'feedback_consent'; type = 'checkbox'; label = 'Ask me for feedback after my visit on WhatsApp'; required = $false; hidden = $false }
) } | ConvertTo-Json -Depth 6
try {
  $r = Invoke-RestMethod -Method Patch -Uri "https://api.cal.com/v2/event-types/$EventTypeId" -Headers $h -Body $body -TimeoutSec 30
  Write-Output ('PATCH ' + $r.status)
} catch {
  $msg = ''
  try { $sr = New-Object IO.StreamReader($_.Exception.Response.GetResponseStream()); $msg = $sr.ReadToEnd() } catch {}
  Write-Output ('PATCH_FAILED status=' + $_.Exception.Response.StatusCode.value__ + ' ' + $msg)
}
$key = $null
