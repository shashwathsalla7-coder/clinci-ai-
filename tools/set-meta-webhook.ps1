# Points the Meta app's WhatsApp webhook at <BaseUrl>/webhook/wa/meta (Meta verifies it with our verify token).
# Keeps the fields that are already subscribed. Secrets come from wa.app_secrets and are never printed.
param([Parameter(Mandatory)][string]$BaseUrl, [string]$AppId = '9000000000000003')
$db = { param($n) (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c "SELECT secret_value FROM wa.app_secrets WHERE secret_name='$n'").Trim() }
$sec = & $db 'meta_app_secret'; $tok = & $db 'meta_webhook_verify_token'
$h = @{ Authorization = "Bearer $AppId|$sec" }
$uri = "https://graph.facebook.com/v27.0/$AppId/subscriptions"
function Fail($e) { $m = ''; try { $m = (New-Object IO.StreamReader($e.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}; 'FAILED status=' + $e.Exception.Response.StatusCode.value__ + ' ' + $m.Substring(0, [Math]::Min(400, $m.Length)) }
try {
  $cur = Invoke-RestMethod -Uri $uri -Headers $h -TimeoutSec 30
  $w = $cur.data | Where-Object { $_.object -eq 'whatsapp_business_account' }
  $fields = if ($w) { ($w.fields | ForEach-Object { $_.name }) -join ',' } else { 'messages' }
  if ($fields -notmatch '(^|,)messages(,|$)') { $fields = $fields + ',messages' }
  $body = @{ object = 'whatsapp_business_account'; callback_url = ($BaseUrl.TrimEnd('/') + '/webhook/wa/meta'); verify_token = $tok; fields = $fields; include_values = 'true' }
  $r = Invoke-RestMethod -Method Post -Uri $uri -Headers $h -Body $body -TimeoutSec 60
  Write-Output ('SET success=' + $r.success)
  $now = Invoke-RestMethod -Uri $uri -Headers $h -TimeoutSec 30
  foreach ($s in $now.data) { Write-Output ("object={0} active={1} callback={2} has_messages={3}" -f $s.object, $s.active, $s.callback_url, [bool](($s.fields | ForEach-Object { $_.name }) -contains 'messages')) }
} catch { Write-Output (Fail $_) }
$sec = $null; $tok = $null
