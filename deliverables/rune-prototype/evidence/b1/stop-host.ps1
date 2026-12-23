param([Parameter(Mandatory=$true)][string]$HostHome, [string]$Reason = 'b1-test-cleanup')
$ErrorActionPreference = 'Stop'
$file = Get-ChildItem (Join-Path $HostHome 'skylight') -Filter 'host-*.json' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($null -eq $file) { Write-Output 'NO_DISCOVERY'; exit 1 }
$d = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
$headers = @{ 'x-skylight-token' = $d.token }
$body = '{"action":"host.shutdown","params":{"reason":"' + $Reason + '"},"client":{"kind":"shell"}}'
$answer = Invoke-RestMethod -Uri ($d.url + '/rpc') -Method Post -Headers $headers -ContentType 'application/json' -Body $body
Write-Output ("SHUTDOWN pid=" + $d.pid + " answer=" + ($answer | ConvertTo-Json -Compress))
