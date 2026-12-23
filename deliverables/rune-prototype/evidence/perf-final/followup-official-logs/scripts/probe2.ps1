$ErrorActionPreference = 'Stop'
$root = 'D:\rune-followup-official\two'
$appHome = Join-Path $root 'home'
$out = Join-Path $root 'out'
Remove-Item -Recurse -Force -Path $root -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $appHome,$out | Out-Null
$exe = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Skylight') -Filter '*.exe' | Where-Object { $_.Name -ne 'node.exe' } | Select-Object -First 1).FullName
$events = @'
[
 {"t":4.0,"type":"tap","key":"tab-ssh-1"},
 {"t":7.0,"type":"mark","name":"after-tab1"},
 {"t":8.0,"type":"tap","key":"tab-ssh-2"},
 {"t":11.0,"type":"mark","name":"after-tab2"},
 {"t":12.0,"type":"tap","key":"layout-toggle"},
 {"t":14.0,"type":"mark","name":"after-split"},
 {"t":15.0,"type":"tap","key":"layout-toggle"},
 {"t":17.0,"type":"mark","name":"end"}
]
'@
$script = Join-Path $root 'script.json'
[IO.File]::WriteAllText($script, $events, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$env:SKYLIGHT_HOME = $appHome
$env:SKYLIGHT_INSTANCE = 'followup-two'
$env:SKYLIGHT_P1_METRICS = '1'
$env:SKYLIGHT_R3_FRAME_LOG = (Join-Path $out 'frames.csv')
$env:SKYLIGHT_STDERR_LOG = '1'
$p = Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru -RedirectStandardOutput (Join-Path $out 'stdout.log') -RedirectStandardError (Join-Path $out 'stderr.log')
"pid=$($p.Id)"
$disc = $null
for ($i=0; $i -lt 100; $i++) {
  $f = Get-ChildItem -LiteralPath (Join-Path $appHome 'skylight') -Filter 'host-*.json' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { $disc = $f; break }
  Start-Sleep -Milliseconds 100
}
$j = Get-Content -LiteralPath $disc.FullName -Raw | ConvertFrom-Json
"host=$($j.pid) url=$($j.url)"
function Rpc([string]$action, $paramsObj) {
  $body = @{ action = $action; params = $paramsObj; client = @{ kind = 'shell' } } | ConvertTo-Json -Compress -Depth 8
  try { return Invoke-RestMethod -Uri ($j.url + '/rpc') -Method Post -Headers @{ 'x-skylight-token' = $j.token } -ContentType 'application/json' -Body $body -TimeoutSec 15 }
  catch { return @{ ok = $false; err = $_.Exception.Message } }
}
for ($i=0; $i -lt 50; $i++) { $h = Rpc 'host.status' @{}; if ($h.ok) { break }; Start-Sleep -Milliseconds 100 }
"hoststatus=" + ($h | ConvertTo-Json -Compress -Depth 5)
$common = @{ host = '127.0.0.1'; port = 2223; user = 'a001'; identityFile = 'C:\Users\Administrator\.ssh\mac_id_ed25519' }
$p1 = $common.Clone(); $p1.name = 'mac-busy'
$r1 = Rpc 'ssh.open' $p1
"OPEN1=" + ($r1 | ConvertTo-Json -Compress -Depth 5)
$p2 = $common.Clone(); $p2.name = 'mac-idle'
$r2 = Rpc 'ssh.open' $p2
"OPEN2=" + ($r2 | ConvertTo-Json -Compress -Depth 5)
Start-Sleep -Milliseconds 1500
$list = Rpc 'sessions.list' @{}
"LIST=" + ($list | ConvertTo-Json -Compress -Depth 6)
# send hello via RPC to both
foreach ($sid in 'ssh-1','ssh-2') {
  $w = Rpc 'ssh.write' @{ sessionId = $sid; data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("echo HELLO-$sid`r")); encoding = 'base64' }
  "WRITE-$sid=" + ($w | ConvertTo-Json -Compress -Depth 4)
}
Start-Sleep -Seconds 20
"SNAP1=" + ((Rpc 'ssh.snapshot' @{ sessionId='ssh-1'; maxRows=10 } ) | ConvertTo-Json -Compress -Depth 5)
"SNAP2=" + ((Rpc 'ssh.snapshot' @{ sessionId='ssh-2'; maxRows=10 } ) | ConvertTo-Json -Compress -Depth 5)
"LIST2=" + ((Rpc 'sessions.list' @{}) | ConvertTo-Json -Compress -Depth 4)
$closed = $p.CloseMainWindow()
"close=$closed"
if (-not $p.WaitForExit(8000)) { Stop-Process -Id $p.Id -Force }
Start-Sleep -Seconds 2
"STDOUT:"; Get-Content (Join-Path $out 'stdout.log') -ErrorAction SilentlyContinue
"METRICS:"; Get-Content (Join-Path $out 'stderr.log') -ErrorAction SilentlyContinue | Select-String -Pattern 'P1_METRICS|P2_METRICS' | Select-Object -Last 16
"PROCS:"; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*followup-two*' -or $_.ProcessId -eq $p.Id } | Select-Object ProcessId,Name | Format-Table -AutoSize | Out-String
