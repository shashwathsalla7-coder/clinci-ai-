# Generic Cal.com v2 call with the pilot clinic's stored key (never printed). For checking API shapes.
#   tools\calcom-api.ps1 -Method GET -Path "/v2/slots?eventTypeId=1&start=2026-11-16&end=2026-11-17&timeZone=Asia/Kolkata" -Version 2024-09-04
#   tools\calcom-api.ps1 -Method POST -Path "/v2/bookings" -Version 2024-08-13 -BodyFile body.json
param([string]$Method = 'GET', [Parameter(Mandatory)][string]$Path, [string]$Version = '2024-08-13', [string]$BodyFile, [int]$Max = 1500)
$key = (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c "SELECT s.secret_value FROM wa.clinic_secrets s JOIN wa.clinic_config c USING (clinic_id) WHERE c.clinic_slug='pilot-clinic' AND s.secret_name='calcom_api_key'").Trim()
$h = @{ Authorization = "Bearer $key"; 'cal-api-version' = $Version; 'Content-Type' = 'application/json' }
try {
  $a = @{ Method = $Method; Uri = "https://api.cal.com$Path"; Headers = $h; TimeoutSec = 30 }
  if ($BodyFile) { $a.Body = [IO.File]::ReadAllText($BodyFile) }
  $r = Invoke-RestMethod @a
  $j = $r | ConvertTo-Json -Depth 8 -Compress
  Write-Output ('OK ' + $j.Substring(0, [Math]::Min($Max, $j.Length)))
} catch {
  $m = ''; try { $m = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}
  Write-Output ('FAILED status=' + $_.Exception.Response.StatusCode.value__ + ' ' + $m.Substring(0, [Math]::Min($Max, $m.Length)))
}
$key = $null
