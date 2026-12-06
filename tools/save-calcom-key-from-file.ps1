# Reads the Cal.com key the user pasted into Desktop\calcom-key.txt, saves it for
# the clinic (default pilot-clinic), then deletes the file. Never prints the key.
#   powershell -File tools\save-calcom-key-from-file.ps1 [clinic-slug]
param([string]$Slug = 'pilot-clinic')
if ($Slug -notmatch '^[a-z0-9-]{3,60}$') { Write-Output 'BAD_CLINIC_NAME'; exit 1 }
$f = Join-Path ([Environment]::GetFolderPath('Desktop')) 'calcom-key.txt'
if (-not (Test-Path $f)) { Write-Output 'NO_FILE'; exit 1 }
$key = ((Get-Content $f -Raw) -replace '\s', '')
if (-not $key.StartsWith('cal_')) { Write-Output ('NOT_A_KEY (length ' + $key.Length + ')'); exit 1 }
$sql = "SELECT CASE WHEN (r->>'ok')::boolean THEN 'SAVED OK' ELSE 'FAILED: ' || (r->>'error') END FROM (SELECT wa.fn_platform_action(jsonb_build_object('action','set_calcom_key','actor','owner','clinic_slug','$Slug','calcom_api_key', :'k')) r) x;"
$out = $sql | docker exec -i wa-postgres psql -U wa_owner -d whatsapp_automation -At -v "k=$key"
$len = $key.Length
$key = $null
if ($out -eq 'SAVED OK') { Remove-Item $f -Force; Write-Output ('SAVED OK (key length ' + $len + ', file deleted)') } else { Write-Output ('PROBLEM: ' + $out) }
