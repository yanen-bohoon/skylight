# 第四批性能采样（release；统计口径对齐仓库 perf 思路）。
#
# 指标：进程 PrivateMemorySize64 / WorkingSet64（单进程整树，含 UI；无 Electron 分进程）、
# CPU 秒差/墙钟（% 单核）、GPU Process Memory Dedicated/Shared、启动到窗口可见 + 应用自报
# FIRST_SCREEN_MS（on_ready）、滚动场景的帧 CPU（release + Rune tooling 的 --trace/--frames）。
#
# 模式：
#   -Mode idle     真实隔离 Host（空会话），只读接入，静置采样
#   -Mode stream   fixture Host 持续 900 行/s（等价负载，见 host-fixture-load.mjs），只读接入
#   -Mode scroll   release headless 滚动脚本 + --frames，抓 frame cpu 汇总
#   -Mode startup  启动 release 窗口，测窗口可见与 FIRST_SCREEN_MS
#
# 示例：
#   powershell -File perf-p4.ps1 -Mode idle -HostHome D:\skylight-p4-host\home -Seconds 10
#   powershell -File perf-p4.ps1 -Mode stream -HostHome D:\skylight-retest-round-p4 -Seconds 20
#   powershell -File perf-p4.ps1 -Mode scroll -Seconds 10
#   powershell -File perf-p4.ps1 -Mode startup -HostHome D:\skylight-p4-host\home
param(
  [ValidateSet('idle', 'stream', 'scroll', 'startup')][string]$Mode = 'idle',
  [string]$HostHome = 'D:\skylight-p4-host\home',
  [int]$Seconds = 10,
  [string]$OutDir = 'D:\rune-ref-work\perf-p4'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$appDir = Join-Path $root 'deliverables\rune-prototype\app'
$exe = Join-Path 'D:\rune-target' 'release\rune-skylight-prototype.exe'
if (-not (Test-Path $exe)) { throw "missing release exe: $exe (run cargo build --release)" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if ($Mode -eq 'scroll') {
  $script = Join-Path $root 'deliverables\rune-prototype\scripts\interaction-scroll-loop.json'
  $frames = [Math]::Max(120, $Seconds * 60)
  $trace = Join-Path $OutDir "scroll-trace-$stamp.jsonl"
  $err = Join-Path $OutDir "scroll-$stamp.err.log"
  $out = Join-Path $OutDir "scroll-$stamp.out.log"
  $p = Start-Process -FilePath $exe -ArgumentList @(
    '--scene','log-2000','--size','1280x820','--scale','1',
    '--frames',"$frames",'--trace',$trace,'--script',$script
  ) -PassThru -Wait -RedirectStandardOutput $out -RedirectStandardError $err
  $cpu = Select-String -Path $err -Pattern 'frame cpu mean' | Select-Object -Last 1 | ForEach-Object { $_.Line }
  $p99 = Select-String -Path $err -Pattern 'frame cpu p99' | Select-Object -Last 1 | ForEach-Object { $_.Line }
  @(
    "MODE scroll",
    "EXE $exe",
    "FRAMES $frames",
    "TRACE $trace",
    "FRAME_CPU $cpu",
    "FRAME_CPU_P99 $p99",
    "EXIT $($p.ExitCode)"
  ) | Set-Content -Path (Join-Path $OutDir "summary-$stamp.txt") -Encoding UTF8
  Write-Output "SCROLL_SUMMARY $(Join-Path $OutDir "summary-$stamp.txt")"
  exit $p.ExitCode
}

$env:SKYLIGHT_SOURCE = 'host'
$env:SKYLIGHT_HOME = $HostHome
$stdout = Join-Path $OutDir "$Mode-$stamp.out.log"
$stderr = Join-Path $OutDir "$Mode-$stamp.err.log"
$p = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
$created = Get-Date
$visibleAt = $null
for ($i = 0; $i -lt 500; $i++) {
  Start-Sleep -Milliseconds 20
  $p.Refresh()
  if ($p.MainWindowHandle -ne 0) { $visibleAt = [int]((Get-Date) - $created).TotalMilliseconds; break }
}
Start-Sleep -Milliseconds 1200
$firstScreen = $null
if (Test-Path $stderr) {
  $line = Select-String -Path $stderr -Pattern 'FIRST_SCREEN_MS=(\d+)' | Select-Object -Last 1
  if ($null -ne $line) { $firstScreen = [int]$line.Matches[0].Groups[1].Value }
}
if ($Mode -eq 'startup') {
  $proc = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
  $mem = if ($proc) { $proc.PrivateMemorySize64 } else { 0 }
  @(
    "MODE startup",
    "EXE $exe",
    "WINDOW_VISIBLE_MS $visibleAt",
    "FIRST_SCREEN_MS $firstScreen",
    "PRIVATE_BYTES_AFTER_VISIBLE $mem"
  ) | Set-Content -Path (Join-Path $OutDir "summary-$stamp.txt") -Encoding UTF8
  if ($proc) { $proc.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 800 }
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
  Write-Output "STARTUP_SUMMARY $(Join-Path $OutDir "summary-$stamp.txt")"
  exit 0
}

$csv = Join-Path $OutDir "$Mode-samples-$stamp.csv"
"t_ms,cpu_s,working_set,private_bytes,threads,handles,gpu_dedicated,gpu_shared" | Set-Content -Path $csv -Encoding UTF8
$started = Get-Date
$baseCpu = $null
while (((Get-Date) - $started).TotalSeconds -lt $Seconds) {
  $q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
  if ($null -eq $q) { break }
  if ($null -eq $baseCpu) { $baseCpu = $q.CPU }
  $gpu = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like "*pid_$($p.Id)*" } | Select-Object -First 1
  $ded = if ($null -ne $gpu) { [int64]$gpu.DedicatedUsage } else { '' }
  $shr = if ($null -ne $gpu) { [int64]$gpu.SharedUsage } else { '' }
  $ms = [int](((Get-Date) - $started).TotalMilliseconds)
  "$ms,$($q.CPU),$($q.WorkingSet64),$($q.PrivateMemorySize64),$($q.Threads.Count),$($q.HandleCount),$ded,$shr" |
    Add-Content -Path $csv -Encoding UTF8
  Start-Sleep -Milliseconds 500
}
$end = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
$cpuDelta = if ($null -ne $end -and $null -ne $baseCpu) { [math]::Round($end.CPU - $baseCpu, 3) } else { '' }
$wall = [math]::Round(((Get-Date) - $started).TotalSeconds, 3)
$last = Get-Content $csv -Tail 1
@(
  "MODE $Mode",
  "EXE $exe",
  "HOST_HOME $HostHome",
  "SECONDS $Seconds",
  "WINDOW_VISIBLE_MS $visibleAt",
  "FIRST_SCREEN_MS $firstScreen",
  "CPU_DELTA_S $cpuDelta",
  "WALL_S $wall",
  "CPU_CORE_PERCENT $(if ($null -ne $cpuDelta -and $wall -gt 0) { [math]::Round(100 * $cpuDelta / $wall, 1) } else { '' })",
  "LAST_SAMPLE $last",
  "SAMPLES $csv"
) | Set-Content -Path (Join-Path $OutDir "summary-$stamp.txt") -Encoding UTF8
if ($null -ne $end) { $end.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 800 }
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
Write-Output "SUMMARY $(Join-Path $OutDir "summary-$stamp.txt")"
