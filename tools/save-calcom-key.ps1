# Saves the pilot clinic's Cal.com API key into the database.
# Copy the key in Cal.com first (Copy button), then run this. It reads the key from
# the clipboard, never prints it, and clears the clipboard afterwards.
$key = (Get-Clipboard -Raw)
if ($null -eq $key) { $key = '' }
$key = $key.Trim()
if (-not $key.StartsWith('cal_')) {
  Write-Host "The clipboard does not hold a Cal.com key (it should start with cal_)." -ForegroundColor Red
  Write-Host "Go to Cal.com, click Copy on the key, then run this again." -ForegroundColor Yellow
  exit 1
}
$sql = "SELECT CASE WHEN (r->>'ok')::boolean THEN 'SAVED OK' ELSE 'FAILED: ' || (r->>'error') END FROM (SELECT wa.fn_platform_action(jsonb_build_object('action','set_calcom_key','actor','owner','clinic_slug','pilot-clinic','calcom_api_key', :'k')) r) x;"
$out = $sql | docker exec -i wa-postgres psql -U wa_owner -d whatsapp_automation -At -v "k=$key"
$key = $null
Set-Clipboard -Value ' '
if ($out -eq 'SAVED OK') { Write-Host "SAVED OK - the Cal.com key is stored for pilot-clinic (clipboard cleared)." -ForegroundColor Green } else { Write-Host "Problem: $out" -ForegroundColor Red }
