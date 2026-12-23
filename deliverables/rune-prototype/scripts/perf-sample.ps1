# 性能采样骨架（第四批统一测；本脚本只保证可重复启动与原始数据落盘）。
#
# 负载口径对齐仓库现有基线：
#   scripts/bench-log-render.mjs     900 行/s、1000 字符/行、33ms 批、16ms 帧预算（60Hz）
#   test/log-render-budget.test.mjs  8ms 视口帧预算；2 万行与缓冲无关的承诺
# 原型侧：SKYLIGHT_PERF_FEED=行/秒 开启追加载荷（每 33ms 约 30 行、每行 ~1000 字符，
# 2000 行环形上限），窗口默认贴底。
#
# 用法：
#   powershell -File perf-sample.ps1 -Build                 # 构建 release 后窗口采样 10s
#   powershell -File perf-sample.ps1 -Seconds 30 -LinesPerSecond 900
#   powershell -File perf-sample.ps1 -Headless              # 用 debug 的 --trace 采帧 CPU（release 无 tooling）
param(
  [switch]$Build,
  [int]$Seconds = 10,
  [int]$LinesPerSecond = 900,
  [switch]$Headless,
  [string]$OutDir = 'D:\rune-ref-work\perf'
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$app = Join-Path $repo 'deliverables\rune-prototype\app'
$env:CARGO_TARGET_DIR = 'D:\rune-target'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if ($Build) {
  & (Join-Path $PSScriptRoot 'dx12/prepare.ps1')
  Push-Location $app
  try { cargo build --release; if ($LASTEXITCODE -ne 0) { throw "release build exit $LASTEXITCODE" } }
  finally { Pop-Location }
}
$env:SKYLIGHT_PERF_FEED = "$LinesPerSecond"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ($Headless) {
  $exe = Join-Path $env:CARGO_TARGET_DIR 'debug\rune-skylight-prototype.exe'
  $frames = [Math]::Max(60, $Seconds * 60)
  $trace = Join-Path $OutDir "trace-$stamp.jsonl"
  $err = Join-Path $OutDir "headless-$stamp.err.log"
  $out = Join-Path $OutDir "headless-$stamp.out.log"
  $p = Start-Process -FilePath $exe -ArgumentList @(
    '--scene','log-active','--size','1280x820','--scale','1',
    '--frames',"$frames",'--trace',$trace
  ) -PassThru -Wait -RedirectStandardOutput $out -RedirectStandardError $err
  $cpu = Select-String -Path $err -Pattern 'frame cpu' | Select-Object -Last 1 | ForEach-Object { $_.Line }
  @(
    "MODE headless",
    "EXE $exe",
    "FRAMES $frames",
    "LINES_PER_SECOND $LinesPerSecond",
    "TRACE $trace",
    "FRAME_CPU $cpu",
    "EXIT $($p.ExitCode)"
  ) | Set-Content -Path (Join-Path $OutDir "summary-$stamp.txt") -Encoding UTF8
  Write-Output "HEADLESS_SUMMARY $(Join-Path $OutDir "summary-$stamp.txt")"
  exit $p.ExitCode
}
$exe = Join-Path $env:CARGO_TARGET_DIR 'release\rune-skylight-prototype.exe'
if (-not (Test-Path $exe)) { throw "missing $exe; run with -Build first (release has no tooling flags)" }
$csv = Join-Path $OutDir "samples-$stamp.csv"
$p = Start-Process -FilePath $exe -ArgumentList @('--scene','log-active') -PassThru
"t_ms,cpu_s,working_set,private_bytes,threads,handles" | Set-Content -Path $csv -Encoding UTF8
$started = Get-Date
Start-Sleep -Milliseconds 2000
while (((Get-Date) - $started).TotalSeconds -lt $Seconds) {
  $q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
  if ($null -eq $q) { break }
  $ms = [int](((Get-Date) - $started).TotalMilliseconds)
  "$ms,$($q.CPU),$($q.WorkingSet64),$($q.PrivateMemorySize64),$($q.Threads.Count),$($q.HandleCount)" |
    Add-Content -Path $csv -Encoding UTF8
  Start-Sleep -Milliseconds 500
}
$q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
if ($null -ne $q) { $q.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 1200 }
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
@(
  "MODE windowed-release",
  "EXE $exe",
  "SECONDS $Seconds",
  "LINES_PER_SECOND $LinesPerSecond",
  "SAMPLES $csv",
  "NOTE 数值待第四批统一测；release 不含 Rune tooling，窗口采样只看进程 CPU/内存"
) | Set-Content -Path (Join-Path $OutDir "summary-$stamp.txt") -Encoding UTF8
Write-Output "WINDOW_SUMMARY $(Join-Path $OutDir "summary-$stamp.txt")"
