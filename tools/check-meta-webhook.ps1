# Read-only: asks Meta which webhook callback URL and fields the app is subscribed to.
# Uses the app's own secret from wa.app_secrets (never printed). Prints only URL host/path, fields, active flag.
param([string]$AppId = '9000000000000003')
$sec = (docker exec wa-postgres psql -U wa_owner -d whatsapp_automation -At -c "SELECT secret_value FROM wa.app_secrets WHERE secret_name='meta_app_secret'").Trim()
try {
  $r = Invoke-RestMethod -Uri "https://graph.facebook.com/v27.0/$AppId/subscriptions" -Headers @{ Authorization = "Bearer $AppId|$sec" } -TimeoutSec 30
  if (-not $r.data -or $r.data.Count -eq 0) { Write-Output 'NO_SUBSCRIPTIONS' }
  foreach ($s in $r.data) {
    Write-Output ("object={0} active={1} callback={2} fields={3}" -f $s.object, $s.active, $s.callback_url, (($s.fields | ForEach-Object { $_.name }) -join ','))
  }
} catch {
  $m = ''; try { $m = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}
  Write-Output ('FAILED status=' + $_.Exception.Response.StatusCode.value__ + ' ' + $m.Substring(0, [Math]::Min(300, $m.Length)))
}
$sec = $null
