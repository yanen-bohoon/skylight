$ErrorActionPreference = 'Stop'
$root = 'D:\rune-followup-official\one'
$appHome = Join-Path $root 'home'
$out = Join-Path $root 'out'
Remove-Item -Recurse -Force -Path $root -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $appHome,$out | Out-Null
$exe = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Skylight') -Filter '*.exe' | Where-Object { $_.Name -ne 'node.exe' } | Select-Object -First 1).FullName
$events = @'
[
 {"t":3.0,"type":"tap","key":"new-session"},
 {"t":3.8,"type":"tap","key":"new-session-choice-1"},
 {"t":4.6,"type":"tap","key":"ssh-mode"},
 {"t":5.2,"type":"tap","key":"dropdown-option-1"},
 {"t":6.0,"type":"tap","key":"ssh-host"},
 {"t":6.4,"type":"paste","text":"127.0.0.1"},
 {"t":7.0,"type":"tap","key":"ssh-port"},
 {"t":7.4,"type":"key","name":"a","cmd":true},
 {"t":7.8,"type":"paste","text":"2223"},
 {"t":8.4,"type":"tap","key":"ssh-user"},
 {"t":8.8,"type":"paste","text":"a001"},
 {"t":9.4,"type":"tap","key":"ssh-identity"},
 {"t":9.8,"type":"paste","text":"C:\\Users\\Administrator\\.ssh\\mac_id_ed25519"},
 {"t":10.6,"type":"tap","key":"ssh-name"},
 {"t":11.0,"type":"paste","text":"mac-busy"},
 {"t":12.0,"type":"tap","key":"ssh-open"},
 {"t":18.0,"type":"tap","key":"tab-ssh-1"},
 {"t":19.0,"type":"tap","key":"ssh-input"},
 {"t":19.4,"type":"paste","text":"echo READY-ONE"},
 {"t":19.8,"type":"tap","key":"ssh-send"},
 {"t":23.0,"type":"mark","name":"end"}
]
'@
$script = Join-Path $root 'script.json'
[IO.File]::WriteAllText($script, $events, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$env:SKYLIGHT_HOME = $appHome
$env:SKYLIGHT_INSTANCE = 'followup-one'
$env:SKYLIGHT_P1_METRICS = '1'
$env:SKYLIGHT_R3_FRAME_LOG = (Join-Path $out 'frames.csv')
$env:SKYLIGHT_STDERR_LOG = '1'
$p = Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru -RedirectStandardOutput (Join-Path $out 'stdout.log') -RedirectStandardError (Join-Path $out 'stderr.log')
"pid=$($p.Id)"
$disc = $null
for ($i=0; $i -lt 100; $i++) {
  $f = Get-ChildItem -LiteralPath (Join-Path $appHome 'skylight') -Filter 'host-*.json' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { $disc = $f; break }
  Start-Sleep -Milliseconds 200
}
if (-not $disc) { "NO_DISCOVERY"; Get-Content (Join-Path $out 'stderr.log') -ErrorAction SilentlyContinue | Select-Object -Last 20; exit 1 }
$j = Get-Content -LiteralPath $disc.FullName -Raw | ConvertFrom-Json
"disc=$($disc.FullName) url=$($j.url)"
function Rpc([string]$action, $paramsObj) {
  $body = @{ action = $action; params = $paramsObj; client = @{ kind = 'shell' } } | ConvertTo-Json -Compress -Depth 8
  try {
    return Invoke-RestMethod -Uri ($j.url + '/rpc') -Method Post -Headers @{ 'x-skylight-token' = $j.token } -ContentType 'application/json' -Body $body -TimeoutSec 10
  } catch { return @{ ok = $false; http_error = $_.Exception.Message } }
}
Start-Sleep -Seconds 14
$s = Rpc 'sessions.list' @{}
"SESSIONS_AT14=" + ($s | ConvertTo-Json -Compress -Depth 6)
Start-Sleep -Seconds 10
$s2 = Rpc 'sessions.list' @{}
"SESSIONS_AT24=" + ($s2 | ConvertTo-Json -Compress -Depth 6)
$snap = Rpc 'ssh.snapshot' @{ sessionId = 'ssh-1'; maxRows = 40; maxChars = 4000 }
"SNAP=" + ($snap | ConvertTo-Json -Compress -Depth 6)
$rd = Rpc 'ssh.read' @{ sessionId = 'ssh-1'; mode = 'transcript'; limit = 20 }
"TRANSCRIPT=" + ($rd | ConvertTo-Json -Compress -Depth 6)
$closed = $p.CloseMainWindow()
"close=$closed"
if (-not $p.WaitForExit(8000)) { "still running kill own"; Stop-Process -Id $p.Id -Force }
Start-Sleep -Seconds 2
"STDOUT:"; Get-Content (Join-Path $out 'stdout.log') -ErrorAction SilentlyContinue
"STDERR-TAIL:"; Get-Content (Join-Path $out 'stderr.log') -ErrorAction SilentlyContinue | Select-Object -Last 12
"PROCS:"; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*followup-one*' -or $_.ProcessId -eq $p.Id } | Select-Object ProcessId,Name,CommandLine | Format-Table -AutoSize | Out-String -Width 220
