# Creates (or replaces) the Cal.com webhook on an event type, pointing at our WA-01 router
# through the given public base URL. Signs with calcom_webhook_secret. Prints no secrets.
param([Parameter(Mandatory)][string]$BaseUrl, [int]$EventTypeId = 1000001, [switch]$DeleteOnly)
$db = { param($q) (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c $q).Trim() }
$key = & $db "SELECT s.secret_value FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='pilot-clinic' AND s.secret_name='calcom_api_key'"
$secret = & $db "SELECT secret_value FROM wa.app_secrets WHERE secret_name='calcom_webhook_secret'"
$h = @{ Authorization = "Bearer $key"; 'Content-Type' = 'application/json' }
$base = "https://api.cal.com/v2/event-types/$EventTypeId/webhooks"
function Fail($e) { $m=''; try { $m = (New-Object IO.StreamReader($e.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}; 'FAILED status=' + $e.Exception.Response.StatusCode.value__ + ' ' + $m }
try {
  $existing = Invoke-RestMethod -Uri $base -Headers $h -TimeoutSec 30
  foreach ($w in $existing.data) {
    if ($w.subscriberUrl -like '*trycloudflare.com/webhook/wa/calcom' -or $w.subscriberUrl -like '*/webhook/wa/calcom') {
      Invoke-RestMethod -Method Delete -Uri "$base/$($w.id)" -Headers $h -TimeoutSec 30 | Out-Null
      Write-Output ('removed old webhook ' + $w.id)
    }
  }
  if (-not $DeleteOnly) {
    $body = @{ active = $true; subscriberUrl = ($BaseUrl.TrimEnd('/') + '/webhook/wa/calcom'); secret = $secret;
      triggers = @('BOOKING_CREATED','BOOKING_RESCHEDULED','BOOKING_CANCELLED','BOOKING_REQUESTED','BOOKING_REJECTED','MEETING_ENDED') } | ConvertTo-Json
    $r = Invoke-RestMethod -Method Post -Uri $base -Headers $h -Body $body -TimeoutSec 30
    Write-Output ('created webhook ' + $r.data.id + ' -> ' + $r.data.subscriberUrl + ' active=' + $r.data.active + ' triggers=' + ($r.data.triggers -join ','))
  }
} catch { Write-Output (Fail $_) }
$key = $null; $secret = $null
