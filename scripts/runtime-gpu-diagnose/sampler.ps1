# 逐 PID 采样器：常驻 PowerShell，每 intervalMs 输出一行 NDJSON。
# 每 tick 只跑一次 Get-Process -Name electron；只有出现新 PID 时才用 WMI 刷新命令行/父 PID。
# 只读进程/GPU 计数器；不 attach、不注入、不修改被测进程。
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [int[]]$RootPids = @(),
  [int]$HostPid = 0,
  [int]$IntervalMs = 500,
  [int]$DurationSec = 1800,
  [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GpuDiagWin32 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@

$writer = New-Object System.IO.StreamWriter($OutFile, $false)
$writer.AutoFlush = $true
$startedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$seq = 0
$cmdCache = @{}
$ppidCache = @{}
$wmiRefreshCount = 0
$wmiRefreshMsTotal = 0.0

function Refresh-Wmi {
  $script:wmiRefreshCount = $script:wmiRefreshCount + 1
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $all = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Select-Object ProcessId, ParentProcessId, CommandLine)
  foreach ($row in $all) {
    $id = [int]$row.ProcessId
    $script:ppidCache[$id] = [int]$row.ParentProcessId
    if ($row.CommandLine) { $script:cmdCache[$id] = [string]$row.CommandLine } else { $script:cmdCache[$id] = '' }
  }
  $sw.Stop()
  $script:wmiRefreshMsTotal = $script:wmiRefreshMsTotal + $sw.Elapsed.TotalMilliseconds
}

function Get-TypeOf([string]$cmd, [int]$pidValue) {
  if ($HostPid -gt 0 -and $pidValue -eq $HostPid) { return 'host-node' }
  if ($cmd -match '--type=gpu-process') { return 'gpu-process' }
  if ($cmd -match '--type=renderer') { return 'renderer' }
  if ($cmd -match '--type=utility') { return 'utility' }
  if ($cmd -match '--type=crashpad-handler') { return 'crashpad-handler' }
  if ($cmd -match '--type=zygote') { return 'zygote' }
  return 'browser'
}

while ($true) {
  $loopStart = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if (($loopStart - $startedMs) -ge ($DurationSec * 1000)) { break }
  $seq = $seq + 1

  $procs = @(Get-Process -Name electron -ErrorAction SilentlyContinue)
  $procById = @{}
  $newPid = $false
  foreach ($p in $procs) {
    $procById[[int]$p.Id] = $p
    if (-not $cmdCache.ContainsKey([int]$p.Id)) { $newPid = $true }
  }
  if ($newPid) { Refresh-Wmi }

  $tokenIds = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($id in $procById.Keys) {
    $cmd = $cmdCache[$id]
    if ($cmd -and $cmd.IndexOf($Token, [StringComparison]::OrdinalIgnoreCase) -ge 0) { [void]$tokenIds.Add($id) }
  }
  $rootSet = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($r in $RootPids) { if ($r -gt 0) { [void]$rootSet.Add([int]$r) } }
  if ($HostPid -gt 0) { [void]$rootSet.Add($HostPid) }
  foreach ($id in $tokenIds) { [void]$rootSet.Add($id) }

  $included = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($id in $procById.Keys) {
    if ($tokenIds.Contains($id) -or $rootSet.Contains($id)) { [void]$included.Add($id); continue }
    $cursorId = $id
    $depth = 0
    while ($depth -lt 16) {
      if (-not $ppidCache.ContainsKey($cursorId)) { break }
      $ppid = [int]$ppidCache[$cursorId]
      if ($rootSet.Contains($ppid)) { [void]$included.Add($id); break }
      $cursorId = $ppid
      $depth = $depth + 1
    }
  }

  $gpuByPid = @{}
  foreach ($g in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory)) {
    if ($g.Name -match '^pid_(\d+)_luid_0x([0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)_phys_(\d+)$') {
      $gpuByPid[[int]$Matches[1]] = [pscustomobject]@{
        dedicatedUsage = [int64]$g.DedicatedUsage
        sharedUsage = [int64]$g.SharedUsage
        totalCommitted = [int64]$g.TotalCommitted
        luid = ('0x' + $Matches[2] + '_0x' + $Matches[3])
        physicalAdapter = [int]$Matches[4]
      }
    }
  }
  $adapters = @()
  foreach ($a in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory)) {
    $adapters += [pscustomobject]@{
      name = $a.Name
      dedicatedUsage = [int64]$a.DedicatedUsage
      sharedUsage = [int64]$a.SharedUsage
      totalCommitted = [int64]$a.TotalCommitted
    }
  }

  $fg = [GpuDiagWin32]::GetForegroundWindow()
  [uint32]$fgPid = 0
  [void][GpuDiagWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)

  $rows = @()
  foreach ($id in ($included | Sort-Object)) {
    $p = $procById[$id]
    $cmd = $cmdCache[$id]
    $handle = [int64]0
    $title = $null
    $visible = $null
    $isForeground = $null
    $privateBytes = $null
    $workingSetBytes = $null
    $virtualBytes = $null
    $pageFileBytes = $null
    $threadCount = $null
    $handleCount = $null
    $cpuSeconds = $null
    if ($p) {
      try { $handle = [int64]$p.MainWindowHandle } catch {}
      try { $title = [string]$p.MainWindowTitle } catch {}
      try { $privateBytes = [int64]$p.PrivateMemorySize64 } catch {}
      try { $workingSetBytes = [int64]$p.WorkingSet64 } catch {}
      try { $virtualBytes = [int64]$p.VirtualMemorySize64 } catch {}
      try { $pageFileBytes = [int64]$p.PagedMemorySize64 } catch {}
      try { $threadCount = [int]$p.Threads.Count } catch {}
      try { $handleCount = [int]$p.HandleCount } catch {}
      try { $cpuSeconds = [double]$p.CPU } catch {}
      if ($handle -ne 0) {
        try { $visible = [GpuDiagWin32]::IsWindowVisible([IntPtr]$handle) } catch {}
        $isForeground = ([int64]$fg -eq $handle)
      }
    }
    $rows += [pscustomobject]@{
      pid = [int]$id
      ppid = if ($ppidCache.ContainsKey($id)) { [int]$ppidCache[$id] } else { $null }
      name = 'electron'
      type = Get-TypeOf $cmd $id
      commandLine = $cmd
      privateBytes = $privateBytes
      workingSetBytes = $workingSetBytes
      virtualBytes = $virtualBytes
      pageFileBytes = $pageFileBytes
      threadCount = $threadCount
      handleCount = $handleCount
      cpuSeconds = $cpuSeconds
      mainWindowHandle = $handle
      mainWindowTitle = $title
      windowVisible = $visible
      windowForeground = $isForeground
      gpu = if ($gpuByPid.ContainsKey($id)) { $gpuByPid[$id] } else { $null }
    }
  }

  $sampler = [System.Diagnostics.Process]::GetCurrentProcess()
  $finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $line = [pscustomobject]@{
    schema = 'skylight-gpu-diagnose-sample/1'
    seq = $seq
    tickStartAt = $loopStart
    at = $finishedAt
    durationMs = $finishedAt - $loopStart
    atIso = [DateTime]::UtcNow.ToString('o')
    token = $Token
    roots = @($rootSet)
    hostPid = if ($HostPid -gt 0) { $HostPid } else { $null }
    electronProcessCount = $procs.Count
    includedCount = $rows.Count
    foregroundPid = [int]$fgPid
    foregroundHwnd = [int64]$fg
    sampler = [pscustomobject]@{
      pid = $sampler.Id
      privateBytes = [int64]$sampler.PrivateMemorySize64
      workingSetBytes = [int64]$sampler.WorkingSet64
      cpuSeconds = [double]$sampler.TotalProcessorTime.TotalSeconds
    }
    wmiRefresh = [pscustomobject]@{ count = $wmiRefreshCount; totalMs = [math]::Round($wmiRefreshMsTotal, 1) }
    processes = $rows
    gpuAdapters = $adapters
  }
  $writer.WriteLine(($line | ConvertTo-Json -Compress -Depth 6))

  $elapsed = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $loopStart
  $sleep = $IntervalMs - $elapsed
  if ($sleep -gt 0) { Start-Sleep -Milliseconds $sleep }
}
$writer.Dispose()
