$ErrorActionPreference = 'Stop'
$root = 'D:\rune-followup-official\smoke'
$appHome = Join-Path $root 'home'
$out = Join-Path $root 'out'
New-Item -ItemType Directory -Force -Path $appHome,$out | Out-Null
$exe = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Skylight') -Filter '*.exe' | Where-Object { $_.Name -ne 'node.exe' } | Select-Object -First 1).FullName
"exe=$exe"
$env:SKYLIGHT_HOME = $appHome
$env:SKYLIGHT_INSTANCE = 'followup-smoke'
$env:SKYLIGHT_P1_METRICS = '1'
$env:SKYLIGHT_R3_FRAME_LOG = (Join-Path $out 'frames.csv')
$env:SKYLIGHT_STDERR_LOG = '1'
$script = Join-Path $root 'script.json'
[IO.File]::WriteAllText($script, '[{"t":1.5,"type":"mark","name":"smoke-start"},{"t":4.0,"type":"mark","name":"smoke-end"}]', (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$p = Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru -RedirectStandardOutput (Join-Path $out 'stdout.log') -RedirectStandardError (Join-Path $out 'stderr.log')
"pid=$($p.Id)"
$disc = $null
for ($i=0; $i -lt 100; $i++) {
  $f = Get-ChildItem -LiteralPath (Join-Path $appHome 'skylight') -Filter 'host-*.json' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { $disc = $f; break }
  Start-Sleep -Milliseconds 200
}
if (-not $disc) { "NO_DISCOVERY"; Get-Content (Join-Path $out 'stderr.log') -ErrorAction SilentlyContinue; exit 1 }
"discovery=$($disc.FullName)"
$j = Get-Content -LiteralPath $disc.FullName -Raw | ConvertFrom-Json
"url=$($j.url) pid=$($j.pid)"
try { $h = Invoke-RestMethod -Uri ($j.url + '/health') -TimeoutSec 5; "health=$($h | ConvertTo-Json -Compress)" } catch { "health-err=$($_.Exception.Message)" }
Start-Sleep -Seconds 4
try { $st = Invoke-RestMethod -Uri ($j.url + '/rpc') -Method Post -Headers @{ 'x-skylight-token' = $j.token } -ContentType 'application/json' -Body '{"action":"sessions.list","params":{},"client":{"kind":"shell"}}' -TimeoutSec 5; "sessions=$($st | ConvertTo-Json -Compress -Depth 4)" } catch { "rpc-err=$($_.Exception.Message)" }
$closed = $p.CloseMainWindow()
"close=$closed"
if (-not $p.WaitForExit(8000)) { "still running, kill own pid"; Stop-Process -Id $p.Id -Force }
"exit=$($p.ExitCode)"
Start-Sleep -Seconds 2
"stderr-tail:"
Get-Content -LiteralPath (Join-Path $out 'stderr.log') -ErrorAction SilentlyContinue | Select-Object -Last 15
"stdout:"
Get-Content -LiteralPath (Join-Path $out 'stdout.log') -ErrorAction SilentlyContinue | Select-Object -Last 15
"skylight-dir:"
Get-ChildItem -LiteralPath (Join-Path $appHome 'skylight') -ErrorAction SilentlyContinue | Select-Object Name,Length | Format-Table -AutoSize | Out-String
"procs:"
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*followup-smoke*' -or $_.ProcessId -eq $p.Id } | Select-Object ProcessId,Name,CommandLine | Format-Table -AutoSize | Out-String -Width 200
