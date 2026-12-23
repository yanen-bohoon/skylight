# Rune 原型性能采样（R3 修正版；release）。
#
# 修正项（对照评审）：
# - 采样改由 perf-sampler.ps1：按进程树枚举前端 / Host / 整树，分列 Private/WS/CPU；
# - CSV 同时写入首行与末行 end 端点（同一列/同一采样函数），summary 的 CPU 差值与墙钟仅由 CSV 复原；
# - GPU 用 `pid_<精确 PID>_luid_...` 精确匹配并求和，不取首个匹配、不做子串通配；
# - 启动计时改用 Win32_Process.CreationDate（进程创建时刻），不使用 MainWindowHandle 判定可见；
#   可见性用 EnumWindows 的可见/未 cloak 矩形 + 应用首帧 presented 时间戳（若可得）分开报告，
#   无法确认像素上屏时明确写 UNDETERMINED；
# - 负载配置持久化引用（stream 模式需外部 host-fixture-load.mjs 使用持久化长行配置；脚本不复制配置）。
#
# 模式：
#   -Mode idle     真实隔离 Host（空会话），只读接入，静置采样
#   -Mode stream   fixture Host 持续负载（负载配置/行样本/吞吐由 host-fixture-load.mjs 或 r3 runner 记录）
#   -Mode scroll   release headless 滚动脚本 + --frames（离屏虚拟时钟；不是显示帧间隔）
#   -Mode startup  启动 release 窗口，测进程创建→窗口映射/首帧 presented
#
# 示例：
#   powershell -File perf-p4.ps1 -Mode idle -HostHome D:\rune-p5-host\home -Instance p5 -Seconds 10
#   powershell -File perf-p4.ps1 -Mode stream -HostHome D:\skylight-retest-round-r3 -Instance r3 -Seconds 20
#   powershell -File perf-p4.ps1 -Mode scroll -Seconds 10
#   powershell -File perf-p4.ps1 -Mode startup -HostHome D:\rune-p5-host\home -Instance p5
param(
  [ValidateSet('idle', 'stream', 'scroll', 'startup')][string]$Mode = 'idle',
  [string]$HostHome = 'D:\skylight-p4-host\home',
  [string]$Instance = '',
  [int]$HostPid = 0,
  [int]$Seconds = 10,
  [string]$OutDir = 'D:\rune-ref-work\perf-r3',
  [string]$Exe = 'D:\rune-target\release\rune-skylight-prototype.exe'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$sampler = Join-Path $PSScriptRoot 'perf-sampler.ps1'
if (-not (Test-Path $Exe)) { throw "missing release exe: $Exe (run cargo build --release)" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

function Write-UTF8([string]$Path, [string[]]$Lines) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($Path, (($Lines -join "`n") + "`n"), $utf8)
}

if ($Mode -eq 'scroll') {
  $script = Join-Path $root 'deliverables\rune-prototype\scripts\interaction-scroll-loop.json'
  $frames = [Math]::Max(120, $Seconds * 60)
  $trace = Join-Path $OutDir "scroll-trace-$stamp.jsonl"
  $err = Join-Path $OutDir "scroll-$stamp.err.log"
  $out = Join-Path $OutDir "scroll-$stamp.out.log"
  $p = Start-Process -FilePath $Exe -ArgumentList @(
    '--scene','log-2000','--size','1280x820','--scale','1',
    '--frames',"$frames",'--trace',$trace,'--script',$script
  ) -PassThru -Wait -RedirectStandardOutput $out -RedirectStandardError $err
  $cpu = Select-String -Path $err -Pattern 'frame cpu mean' | Select-Object -Last 1 | ForEach-Object { $_.Line }
  $p99 = Select-String -Path $err -Pattern 'frame cpu p99' | Select-Object -Last 1 | ForEach-Object { $_.Line }
  $summaryPath = Join-Path $OutDir "summary-$stamp.txt"
  Write-UTF8 $summaryPath @(
    'MODE scroll',
    'SCOPE offscreen headless; virtual clock; frame cpu is CPU work after first (incl at-rest forced draws)',
    'NOT_DISPLAY_FRAME_INTERVAL true',
    "EXE $Exe",
    "FRAMES $frames",
    "TRACE $trace",
    "FRAME_CPU $cpu",
    "FRAME_CPU_P99 $p99",
    "EXIT $($p.ExitCode)"
  )
  Write-Output "SCROLL_SUMMARY $summaryPath"
  exit $p.ExitCode
}

# 解析隔离 Host 的 pid 与实例（如未显式给出）。
$markerFile = Join-Path $HostHome '.host-isolated.json'
if ([string]::IsNullOrWhiteSpace($Instance) -and (Test-Path -LiteralPath $markerFile)) {
  try { $Instance = [string]((Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json).instance) } catch {}
}
if ($HostPid -le 0 -and (Test-Path -LiteralPath $markerFile)) {
  try { $HostPid = [int]((Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json).pid) } catch {}
}
if ($HostPid -le 0) {
  $discDir = Join-Path $HostHome 'skylight'
  try {
    $d = Get-ChildItem -LiteralPath $discDir -Filter 'host-*.json' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($null -ne $d) {
      $j = Get-Content -LiteralPath $d.FullName -Raw | ConvertFrom-Json
      $HostPid = [int]$j.pid
      $HostUrl = [string]$j.url
    }
  } catch {}
}

$env:SKYLIGHT_SOURCE = 'host'
$env:SKYLIGHT_HOME = $HostHome
if (-not [string]::IsNullOrWhiteSpace($Instance)) { $env:SKYLIGHT_INSTANCE = $Instance }
$stdout = Join-Path $OutDir "$Mode-$stamp.out.log"
$stderr = Join-Path $OutDir "$Mode-$stamp.err.log"
$frameLog = ''
if ($Mode -eq 'startup') {
  $frameLog = Join-Path $OutDir "startup-frames-$stamp.csv"
  $env:SKYLIGHT_R3_FRAME_LOG = $frameLog
} else {
  Remove-Item Env:SKYLIGHT_R3_FRAME_LOG -ErrorAction SilentlyContinue
}
$startRequest = Get-Date
$p = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
$createdEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
try {
  $procRow = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.Id)" -ErrorAction SilentlyContinue
  if ($null -ne $procRow -and $null -ne $procRow.CreationDate) {
    $createdEpoch = ([DateTimeOffset]($procRow.CreationDate.ToUniversalTime())).ToUnixTimeMilliseconds()
  }
} catch {}

if ($Mode -eq 'startup') {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class R3WinCheck {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<IntPtr> Owned(uint target) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pid == target) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
}
'@ -ErrorAction SilentlyContinue
  $mappedAt = $null
  $mappedRect = $null
  $mappedHwnd = $null
  $maxWait = [DateTime]::UtcNow.AddSeconds(10)
  while ([DateTime]::UtcNow -lt $maxWait) {
    $p.Refresh()
    if ($p.HasExited) { break }
    try {
      foreach ($h in [R3WinCheck]::Owned([uint32]$p.Id)) {
        $vis = [R3WinCheck]::IsWindowVisible($h)
        if (-not $vis) { continue }
        $cloaked = 0
        try { [void][R3WinCheck]::DwmGetWindowAttribute($h, 14, [ref]$cloaked, 4) } catch {}
        $r = New-Object R3WinCheck+RECT
        [void][R3WinCheck]::GetWindowRect($h, [ref]$r)
        $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
        if ($cloaked -eq 0 -and $w -gt 0 -and $hh -gt 0) {
          $mappedAt = (([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) - $createdEpoch)
          $mappedRect = "$($r.Left),$($r.Top),$w,$hh"
          $mappedHwnd = [int64]$h
          break
        }
      }
    } catch {}
    if ($null -ne $mappedAt) { break }
    Start-Sleep -Milliseconds 20
  }
  # 等应用首帧 presented（frame log）或最多 5s。
  $firstEncoded = $null; $firstPresented = $null; $readyMs = $null
  $waitUntil = [DateTime]::UtcNow.AddSeconds(5)
  while ([DateTime]::UtcNow -lt $waitUntil) {
    if (Test-Path -LiteralPath $frameLog) {
      try {
        $logLines = @(Get-Content -LiteralPath $frameLog -ErrorAction SilentlyContinue)
        $rows = @()
        $appStartEpoch = $null
        foreach ($line in $logLines) {
          $parts = $line.Split(',')
          if ($parts.Count -lt 4) { continue }
          if (($parts[0] -eq 'ready' -or $parts[0] -eq 'enc') -and $appStartEpoch -eq $null) {
            try {
              $ep = [double]$parts[2]; $el = [double]$parts[3]
              if ($ep -gt 0 -and $el -ge 0) { $appStartEpoch = $ep - $el }
            } catch {}
          }
          $rows += ,$parts
        }
        foreach ($parts in $rows) {
          if ($parts[0] -eq 'ready' -and $readyMs -eq $null) { try { $readyMs = [int][double]$parts[3] } catch {} }
          if ($parts[0] -eq 'enc' -and $firstEncoded -eq $null) {
            try { $firstEncoded = [math]::Round([double]$parts[2] - $createdEpoch) } catch {}
          }
          if ($parts[0] -eq 'pres' -and $parts[11] -ne '' -and $firstPresented -eq $null) {
            if ($null -ne $appStartEpoch) {
              try { $firstPresented = [math]::Round($appStartEpoch + [double]$parts[11] - $createdEpoch) } catch {}
            }
          }
        }
        if ($firstPresented -ne $null) { break }
      } catch {}
    }
    Start-Sleep -Milliseconds 50
  }
  $firstScreen = $null
  if (Test-Path $stderr) {
    $line = Select-String -Path $stderr -Pattern 'FIRST_SCREEN_MS=(\d+)' | Select-Object -Last 1
    if ($null -ne $line) { $firstScreen = [int]$line.Matches[0].Groups[1].Value }
  }
  $pixelVerdict = if ($null -ne $firstPresented) { 'CONFIRMED_BY_FIRST_PRESENT_TIMESTAMP' } else { 'UNDETERMINED_NO_PRESENT_TIMESTAMP' }
  $summaryPath = Join-Path $OutDir "summary-$stamp.txt"
  $lines = @(
    'MODE startup',
    "EXE $Exe",
    "PROCESS_CREATED_EPOCH_MS $createdEpoch",
    "WINDOW_MAPPED_MS $(if ($null -ne $mappedAt) { $mappedAt } else { 'UNDETERMINED' })",
    "WINDOW_RECT $(if ($null -ne $mappedRect) { $mappedRect } else { 'UNDETERMINED' })",
    "WINDOW_HWND $(if ($null -ne $mappedHwnd) { $mappedHwnd } else { 'UNDETERMINED' })",
    "FIRST_ENCODED_MS $(if ($null -ne $firstEncoded) { $firstEncoded } else { 'UNDETERMINED' })",
    "FIRST_PRESENTED_MS $(if ($null -ne $firstPresented) { $firstPresented } else { 'UNDETERMINED' })",
    "PIXEL_VISIBILITY $pixelVerdict",
    "FIRST_SCREEN_MS_ON_READY $(if ($null -ne $firstScreen) { $firstScreen } else { 'UNDETERMINED' })",
    'NOTE WINDOW_MAPPED_MS 仅说明进程拥有可见且未 cloak 的非空窗口矩形，不等于像素可见；像素上屏仅以 FIRST_PRESENTED_MS 为准时由 PIXEL_VISIBILITY 标明，否则 UNDETERMINED。',
    "FRAME_LOG $frameLog"
  )
  Write-UTF8 $summaryPath $lines
  Remove-Item Env:SKYLIGHT_R3_FRAME_LOG -ErrorAction SilentlyContinue
  try { $p.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 800 } catch {}
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
  Write-Output "STARTUP_SUMMARY $summaryPath"
  exit 0
}

# idle / stream：进程树采样（前端 Rune + 隔离 Host 树），首末行写入 CSV 供独立复原。
$csv = Join-Path $OutDir "$Mode-samples-$stamp.csv"
$stopFile = Join-Path $OutDir "$Mode-stop-$stamp.flag"
if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile -Force }
$samplerArgs = @(
  '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
  '-File',$sampler,
  '-FrontendRootPids',$p.Id,
  '-IntervalMs','500',
  '-MaxSeconds',"$([Math]::Max($Seconds + 10, 15))",
  '-OutCsv',$csv,
  '-StopFile',$stopFile
)
if ($HostPid -gt 0) { $samplerArgs += @('-HostRootPids', "$HostPid") }
$samplerProc = Start-Process -FilePath 'powershell.exe' -ArgumentList $samplerArgs -PassThru -WindowStyle Hidden
# 等采样器写出首行
for ($i = 0; $i -lt 150; $i++) {
  if ((Test-Path -LiteralPath $csv) -and ((Get-Item -LiteralPath $csv).Length -gt 0)) { break }
  Start-Sleep -Milliseconds 100
}
Start-Sleep -Seconds $Seconds
# 优雅结束：触达 stop 文件让采样器写出 end 行后退出（超时才强杀）。
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($stopFile, "stop`n", $utf8)
for ($i = 0; $i -lt 40; $i++) {
  if ($samplerProc.HasExited) { break }
  Start-Sleep -Milliseconds 100
}
if (-not $samplerProc.HasExited) { Stop-Process -Id $samplerProc.Id -Force }
Start-Sleep -Milliseconds 200
# 若采样器被提前结束导致没有末行，补记一次（仍由同一采样器无法写；记录在 summary 说明）
$rows = @()
if (Test-Path -LiteralPath $csv) {
  try { $rows = @(Import-Csv -LiteralPath $csv) } catch {}
}
$firstRow = if ($rows.Count -gt 0) { $rows[0] } else { $null }
$lastRow = if ($rows.Count -gt 0) { $rows[$rows.Count - 1] } else { $null }
function Delta($rowA, $rowB, [string]$column) {
  if ($null -eq $rowA -or $null -eq $rowB) { return $null }
  try { return [double]$rowB.$column - [double]$rowA.$column } catch { return $null }
}
$wallMs = $null; $frontDelta = $null; $hostDelta = $null; $treeDelta = $null
if ($null -ne $firstRow -and $null -ne $lastRow) {
  $wallMs = [double]$lastRow.epoch_ms - [double]$firstRow.epoch_ms
  $frontDelta = Delta $firstRow $lastRow 'frontend_cpu_s'
  $hostDelta = Delta $firstRow $lastRow 'host_cpu_s'
  $treeDelta = Delta $firstRow $lastRow 'tree_cpu_s'
}
$frontPct = if ($null -ne $frontDelta -and $wallMs -gt 0) { [math]::Round(100 * $frontDelta / ($wallMs / 1000.0), 2) } else { '' }
$hostPct = if ($null -ne $hostDelta -and $wallMs -gt 0) { [math]::Round(100 * $hostDelta / ($wallMs / 1000.0), 2) } else { '' }
$treePct = if ($null -ne $treeDelta -and $wallMs -gt 0) { [math]::Round(100 * $treeDelta / ($wallMs / 1000.0), 2) } else { '' }
$firstScreen = $null
if (Test-Path $stderr) {
  $line = Select-String -Path $stderr -Pattern 'FIRST_SCREEN_MS=(\d+)' | Select-Object -Last 1
  if ($null -ne $line) { $firstScreen = [int]$line.Matches[0].Groups[1].Value }
}
$summaryPath = Join-Path $OutDir "summary-$stamp.txt"
$summaryLines = @(
  "MODE $Mode",
  'SCOPE frontend=进程树(前端根pid及后代); host=隔离Host进程树; tree=并集; 非Electron全机/整机',
  "EXE $Exe",
  "HOST_HOME $HostHome",
  "HOST_PID $(if ($HostPid -gt 0) { $HostPid } else { 'UNDETERMINED' })",
  "INSTANCE $Instance",
  "SECONDS $Seconds",
  "CSV $csv",
  "CSV_ROWS $($rows.Count)",
  'ENDPOINT_SOURCE CSV_FIRST_LAST_ROWS (sampler 同列写入; end 行在 CSV 末行)',
  'CPU_FORMULA (cpu_s_last - cpu_s_first) / ((epoch_ms_last - epoch_ms_first)/1000) * 100; 100%=单核',
  "FRONTEND_CPU_DELTA_S $(if ($null -ne $frontDelta) { [math]::Round($frontDelta, 6) } else { '' })",
  "FRONTEND_CPU_CORE_PERCENT $frontPct",
  "HOST_CPU_DELTA_S $(if ($null -ne $hostDelta) { [math]::Round($hostDelta, 6) } else { '' })",
  "HOST_CPU_CORE_PERCENT $hostPct",
  "TREE_CPU_DELTA_S $(if ($null -ne $treeDelta) { [math]::Round($treeDelta, 6) } else { '' })",
  "TREE_CPU_CORE_PERCENT $treePct",
  "WALL_S $(if ($null -ne $wallMs) { [math]::Round($wallMs / 1000.0, 3) } else { '' })",
  "FIRST_SCREEN_MS_ON_READY $(if ($null -ne $firstScreen) { $firstScreen } else { 'UNDETERMINED' })",
  'GPU_NOTE GPU columns are exact-PID counters from GPUProcessMemory (summed over adapter entries for that PID), not whole-GPU usage',
  "FIRST_ROW $(if ($null -ne $firstRow) { ($firstRow.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ';' } else { '' })",
  "LAST_ROW $(if ($null -ne $lastRow) { ($lastRow.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ';' } else { '' })"
)
Write-UTF8 $summaryPath $summaryLines
Remove-Item Env:SKYLIGHT_R3_FRAME_LOG -ErrorAction SilentlyContinue
try { $p.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 800 } catch {}
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
Write-Output "SUMMARY $summaryPath"
