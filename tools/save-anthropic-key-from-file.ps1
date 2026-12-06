# Reads the Anthropic API key the user pasted into Desktop\anthropic-key.txt, stores it as the platform
# secret anthropic_api_key, then deletes the file. Never prints the key.
$f = Join-Path ([Environment]::GetFolderPath('Desktop')) 'anthropic-key.txt'
if (-not (Test-Path $f)) { Write-Output 'NO_FILE'; exit 1 }
$key = ((Get-Content $f -Raw) -replace '\s', '')
if (-not $key.StartsWith('sk-ant-')) { Write-Output ('NOT_AN_ANTHROPIC_KEY (length ' + $key.Length + ')'); exit 1 }
$sql = "INSERT INTO wa.app_secrets(secret_name, secret_value) VALUES ('anthropic_api_key', :'k') ON CONFLICT (secret_name) DO UPDATE SET secret_value = EXCLUDED.secret_value; SELECT 'SAVED OK';"
$out = $sql | docker exec -i wa-postgres psql -U wa_owner -d whatsapp_automation -At -v "k=$key"
$len = $key.Length
$key = $null
if (($out | Select-Object -Last 1) -eq 'SAVED OK') { Remove-Item $f -Force; Write-Output ('SAVED OK (key length ' + $len + ', file deleted)') } else { Write-Output ('PROBLEM: ' + ($out -join ' ')) }
