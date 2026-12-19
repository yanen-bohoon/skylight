# 进程树 / GPU 性能采样器（R3 修正；供 perf-p4.ps1 与 r3/run-round.mjs 复用）。
#
# 口径：
# - 按父进程链枚举前端树（FrontendRootPids 及其所有后代）与 Host 树（HostRootPids 及其所有后代）；
#   前端 / Host / 整树（并集）分列 PrivateMemorySize64、WorkingSet64、累计 CPU 秒；
# - GPU 只按 Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory 的 Name 中
#   `pid_<精确 PID>_luid_...` 精确匹配 PID（不取首个匹配、不做子串通配），同一 PID 多适配器项求和；
#   这只是该进程的 GPU 内存计数器，不是全 GPU 显存/利用率；
# - 每行同时记录 t_ms 与 epoch_ms；循环结束写最后一行 end 端点（同一采样函数、同一列），
#   因此 CPU 差值 / 墙钟（= epoch_ms 差）可仅凭 CSV 独立复原，不再使用 CSV 之外的 end 值。
param(
  [int[]]$FrontendRootPids = @(),
  [int[]]$HostRootPids = @(),
  [int]$IntervalMs = 500,
  [double]$MaxSeconds = 120,
  [Parameter(Mandatory = $true)][string]$OutCsv,
  [string]$StopFile = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$frontRoots = @($FrontendRootPids | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
$hostRoots = @($HostRootPids | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
if ($frontRoots.Count -eq 0 -and $hostRoots.Count -eq 0) { throw '需要 -FrontendRootPids 或 -HostRootPids' }

$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter($OutCsv, $false, $utf8)
$writer.AutoFlush = $true
$columns = @(
  't_ms','epoch_ms',
  'frontend_private','frontend_ws','frontend_cpu_s',
  'host_private','host_ws','host_cpu_s',
  'tree_private','tree_ws','tree_cpu_s',
  'frontend_gpu_dedicated','frontend_gpu_shared',
  'host_gpu_dedicated','host_gpu_shared',
  'tree_gpu_dedicated','tree_gpu_shared',
  'frontend_process_count','host_process_count',
  'frontend_pids','host_pids'
)
$writer.WriteLine(($columns -join ','))

$ppidCache = @{}
$cmdCache = @{}
$lastWmiRefresh = [DateTime]::MinValue

function Refresh-Wmi {
  $script:lastWmiRefresh = [DateTime]::UtcNow
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($row in $all) {
    $id = [int]$row.ProcessId
    [void]$seen.Add($id)
    $script:ppidCache[$id] = [int]$row.ParentProcessId
    if ($row.CommandLine) { $script:cmdCache[$id] = [string]$row.CommandLine } else { $script:cmdCache[$id] = '' }
  }
  foreach ($id in @($script:ppidCache.Keys)) {
    if (-not $seen.Contains([int]$id)) { $script:ppidCache.Remove($id); $script:cmdCache.Remove($id) }
  }
}

function Get-TreeIds {
  param([int[]]$Roots, [hashtable]$PpidMap)
  $set = New-Object 'System.Collections.Generic.HashSet[int]'
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  foreach ($r in $Roots) {
    if ($PpidMap.ContainsKey($r) -or (Get-Process -Id $r -ErrorAction SilentlyContinue)) {
      if ($set.Add([int]$r)) { $queue.Enqueue([int]$r) }
    }
  }
  $children = @{}
  foreach ($procId in $PpidMap.Keys) {
    $parentId = [int]$PpidMap[$procId]
    if (-not $children.ContainsKey($parentId)) { $children[$parentId] = New-Object 'System.Collections.Generic.List[int]' }
    $children[$parentId].Add([int]$procId)
  }
  while ($queue.Count -gt 0) {
    $cur = $queue.Dequeue()
    if ($children.ContainsKey($cur)) {
      foreach ($child in $children[$cur]) {
        if ($set.Add([int]$child)) { $queue.Enqueue([int]$child) }
      }
    }
  }
  return @($set | Sort-Object)
}

function Get-GpuByPid {
  $map = @{}
  $rows = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue)
  foreach ($g in $rows) {
    $name = [string]$g.Name
    if ($name -match '^pid_(\d+)_luid_0x([0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)_phys_(\d+)$') {
      $gid = [int]$Matches[1]
      if (-not $map.ContainsKey($gid)) {
        $map[$gid] = @{ dedicated = [int64]0; shared = [int64]0 }
      }
      try { $map[$gid].dedicated += [int64]$g.DedicatedUsage } catch {}
      try { $map[$gid].shared += [int64]$g.SharedUsage } catch {}
    }
  }
  return $map
}

function Measure-Sample {
  $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $allProcs = @(Get-Process -ErrorAction SilentlyContinue)
  $procById = @{}
  $newPid = $false
  foreach ($p in $allProcs) {
    $id = [int]$p.Id
    $procById[$id] = $p
    if (-not $ppidCache.ContainsKey($id)) { $newPid = $true }
  }
  if ($newPid -or (([DateTime]::UtcNow - $lastWmiRefresh).TotalSeconds -ge 30)) { Refresh-Wmi }
  $frontIds = @(Get-TreeIds -Roots $frontRoots -PpidMap $ppidCache)
  $hostIds = @(Get-TreeIds -Roots $hostRoots -PpidMap $ppidCache)
  $treeSet = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($id in $frontIds) { [void]$treeSet.Add([int]$id) }
  foreach ($id in $hostIds) { [void]$treeSet.Add([int]$id) }
  $treeIds = @($treeSet | Sort-Object)
  $gpu = Get-GpuByPid

  $sum = @{}
  foreach ($name in @('front','host','tree')) {
    $sum[$name] = @{ private = [int64]0; ws = [int64]0; cpu = [double]0; gpuDed = [int64]0; gpuShr = [int64]0; count = 0 }
  }
  $addOne = {
    param($bucket, [int]$id)
    $p = $procById[$id]
    $sum[$bucket].count += 1
    if ($null -ne $p) {
      try { $sum[$bucket].private += [int64]$p.PrivateMemorySize64 } catch {}
      try { $sum[$bucket].ws += [int64]$p.WorkingSet64 } catch {}
      try { $sum[$bucket].cpu += [double]$p.CPU } catch {}
    }
    if ($gpu.ContainsKey($id)) {
      $sum[$bucket].gpuDed += [int64]$gpu[$id].dedicated
      $sum[$bucket].gpuShr += [int64]$gpu[$id].shared
    }
  }
  # 前端与 Host 分别按各自树求值；整树按并集只计一次，避免重复。
  foreach ($id in $frontIds) { & $addOne 'front' ([int]$id) }
  foreach ($id in $hostIds) { & $addOne 'host' ([int]$id) }
  foreach ($id in $treeIds) { & $addOne 'tree' ([int]$id) }

  return [ordered]@{
    epoch_ms = $epoch
    frontend_private = $sum['front'].private
    frontend_ws = $sum['front'].ws
    frontend_cpu_s = [math]::Round($sum['front'].cpu, 6)
    host_private = $sum['host'].private
    host_ws = $sum['host'].ws
    host_cpu_s = [math]::Round($sum['host'].cpu, 6)
    tree_private = $sum['tree'].private
    tree_ws = $sum['tree'].ws
    tree_cpu_s = [math]::Round($sum['tree'].cpu, 6)
    frontend_gpu_dedicated = $sum['front'].gpuDed
    frontend_gpu_shared = $sum['front'].gpuShr
    host_gpu_dedicated = $sum['host'].gpuDed
    host_gpu_shared = $sum['host'].gpuShr
    tree_gpu_dedicated = $sum['tree'].gpuDed
    tree_gpu_shared = $sum['tree'].gpuShr
    frontend_process_count = $sum['front'].count
    host_process_count = $sum['host'].count
    frontend_pids = ($frontIds -join ';')
    host_pids = ($hostIds -join ';')
  }
}

$startedEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$rowsWritten = 0
function Write-Row($sample) {
  $t = [int64]$sample.epoch_ms - [int64]$startedEpoch
  $cells = @($t, [int64]$sample.epoch_ms)
  foreach ($col in $columns[2..($columns.Count - 1)]) { $cells += $sample[$col] }
  $writer.WriteLine(($cells -join ','))
  $script:rowsWritten = $script:rowsWritten + 1
}

try {
  $deadline = [DateTime]::UtcNow.AddSeconds($MaxSeconds)
  $first = Measure-Sample
  Write-Row $first
  while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds $IntervalMs
    if ($StopFile -ne '' -and (Test-Path -LiteralPath $StopFile)) { break }
    Write-Row (Measure-Sample)
  }
  # 结束端点：与采样行同一函数/同一列写入 CSV 最后一行，summary 可由 CSV 独立复原。
  Write-Row (Measure-Sample)
  Write-Output "SAMPLER_DONE rows=$rowsWritten out=$OutCsv"
} finally {
  $writer.Dispose()
}
