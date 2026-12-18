# 隔离 Host 的启动/状态/清理（第四批；第五批加所有权校验，R1 收紧为精确 argv 与前置校验）。
# 默认实例 p4：管道 skylight.<homedir哈希>.p4；存储只用 $HostHome（SKYLIGHT_HOME）。
# 用法：
#   powershell -File host-isolated.ps1 start
#   powershell -File host-isolated.ps1 status
#   powershell -File host-isolated.ps1 stop          # host.shutdown，保留 home
#   powershell -File host-isolated.ps1 stop -Clean   # 额外删除本脚本的隔离 home
#   powershell -File host-isolated.ps1 selftest      # 纯字符串单测（不启进程）
#
# 所有权规则：
# - start 在 $HostHome 写 `.host-isolated.json`（实例名/目录/入口/pid）；
# - stop 在发任何 shutdown/强杀之前先验标记（tool/instance/hostHome）、discovery 的
#   pid 与文件名、以及进程命令行解析后的精确 argv（入口路径整项相等 + `--instance=NAME`
#   或 `--instance NAME` 精确相等），任一不匹配直接拒绝且零动作；
# - -Clean 只在标记存在且实例名、目录都匹配时递归删除 $HostHome，校验同样在动作之前。
param(
  [ValidateSet('start', 'status', 'stop', 'selftest')][string]$Action = 'start',
  [string]$HostHome = 'D:\skylight-p4-host\home',
  [string]$Instance = 'p4',
  [switch]$Clean
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$hostEntry = Join-Path $repo 'app\main.mjs'
$node = 'C:\Program Files\nodejs\node.exe'
$discoveryDir = Join-Path $HostHome 'skylight'
$pidFile = Join-Path $HostHome 'host.pid'
$markerFile = Join-Path $HostHome '.host-isolated.json'

function Get-FullPath([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  return $full.TrimEnd([char[]]@('\', '/'))
}

function Test-InstanceName {
  if ($Instance -notmatch '^[A-Za-z0-9._-]{1,64}$' -or $Instance -eq '.' -or $Instance -eq '..') {
    throw "REFUSE: -Instance '$Instance' 不是主机接受的实例名（1..64 的 [A-Za-z0-9._-]，且不能是 . / ..）"
  }
}

function Get-Discovery {
  $file = Get-ChildItem $discoveryDir -Filter 'host-*.json' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($null -eq $file) { return $null }
  return (Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json)
}

# 按标记 pid 精确找 discovery，不按修改时间猜最新。
function Get-MarkerDiscovery($marker) {
  if (-not (Test-Path -LiteralPath $discoveryDir)) { return $null }
  $pattern = "host-$([int]$marker.pid)-*.json"
  $files = @(Get-ChildItem -LiteralPath $discoveryDir -Filter $pattern -ErrorAction SilentlyContinue)
  if ($files.Count -eq 0) { return $null }
  if ($files.Count -gt 1) {
    throw "PID $([int]$marker.pid) 对应 $($files.Count) 份 discovery，拒绝按最新修改时间猜测"
  }
  $d = Get-Content -LiteralPath $files[0].FullName -Raw | ConvertFrom-Json
  if ($null -eq $d -or [int]$d.pid -ne [int]$marker.pid) {
    throw "discovery pid 与隔离标记 pid $([int]$marker.pid) 不一致"
  }
  return $d
}

function Get-ProcessCommandLine([int]$ProcessId) {
  try {
    $row = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
    if ($null -eq $row) { return $null }
    return [string]$row.CommandLine
  } catch {
    return $null
  }
}

# Windows 命令行 → argv（处理引号与反斜杠转义；纯字符串函数，可单测）。
function Get-Argv([string]$CommandLine) {
  $result = New-Object System.Collections.Generic.List[string]
  if ([string]::IsNullOrEmpty($CommandLine)) { return }
  $current = New-Object System.Text.StringBuilder
  $inQuotes = $false
  $hasToken = $false
  $i = 0
  $len = $CommandLine.Length
  while ($i -lt $len) {
    $ch = $CommandLine[$i]
    if ($ch -eq '\') {
      $slashes = 0
      while ($i -lt $len -and $CommandLine[$i] -eq '\') { $slashes++; $i++ }
      if ($i -lt $len -and $CommandLine[$i] -eq '"') {
        $pairs = [int][Math]::Floor($slashes / 2)
        if ($pairs -gt 0) { [void]$current.Append(('\' * $pairs)) }
        if (($slashes % 2) -eq 1) {
          [void]$current.Append('"')
          $hasToken = $true
          $i++
        } else {
          $inQuotes = -not $inQuotes
          $hasToken = $true
          $i++
        }
      } else {
        [void]$current.Append(('\' * $slashes))
        $hasToken = $true
      }
      continue
    }
    if ($ch -eq '"') {
      $inQuotes = -not $inQuotes
      $hasToken = $true
      $i++
      continue
    }
    if (-not $inQuotes -and [char]::IsWhiteSpace($ch)) {
      if ($hasToken) {
        $result.Add($current.ToString())
        [void]$current.Clear()
        $hasToken = $false
      }
      $i++
      continue
    }
    [void]$current.Append($ch)
    $hasToken = $true
    $i++
  }
  if ($hasToken) { $result.Add($current.ToString()) }
  return $result.ToArray()
}

# 精确 argv 归属：入口必须是完整 argv 项；实例只认 `--instance=NAME` 或 `--instance NAME` 精确相等。
function Test-OwnedArgv([string[]]$Argv, [string]$EntryPath, [string]$WantedInstance) {
  if ($null -eq $Argv -or $Argv.Count -eq 0) { return $false }
  $entryNorm = Get-FullPath $EntryPath
  $hasEntry = $false
  foreach ($arg in $Argv) {
    if ([string]::IsNullOrEmpty($arg)) { continue }
    if ($arg.StartsWith('-')) { continue }
    try { $candidate = Get-FullPath $arg } catch { continue }
    if ([string]::Equals($candidate, $entryNorm, [StringComparison]::OrdinalIgnoreCase)) {
      $hasEntry = $true
      break
    }
  }
  $hasInstance = $false
  for ($i = 0; $i -lt $Argv.Count; $i++) {
    $arg = $Argv[$i]
    if ([string]::Equals($arg, "--instance=$WantedInstance", [StringComparison]::Ordinal)) {
      $hasInstance = $true
      break
    }
    if ([string]::Equals($arg, '--instance', [StringComparison]::Ordinal)) {
      if (($i + 1) -lt $Argv.Count -and [string]::Equals($Argv[$i + 1], $WantedInstance, [StringComparison]::Ordinal)) {
        $hasInstance = $true
        break
      }
    }
  }
  return ($hasEntry -and $hasInstance)
}

function Test-OwnedCommandLine([string]$CommandLine, [string]$EntryPath, [string]$WantedInstance) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  $argv = @(Get-Argv $CommandLine)
  return (Test-OwnedArgv $argv $EntryPath $WantedInstance)
}

# 只认「标记 pid + 本仓库入口整项 + 本脚本实例精确 argv」的 node 进程。
function Test-OwnedProcess([int]$ProcessId, $Marker) {
  if ($null -eq $Marker) { return $null }
  if ($ProcessId -ne [int]$Marker.pid) { return $null }
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $null }
  if ($proc.ProcessName -ne 'node') { return $null }
  $commandLine = Get-ProcessCommandLine $ProcessId
  if (-not (Test-OwnedCommandLine $commandLine $hostEntry $Instance)) { return $null }
  return $proc
}

# 标记前置条件：tool / 实例名 / hostHome 都匹配本脚本这次的参数。
function Assert-OwnedHome {
  if (-not (Test-Path -LiteralPath $markerFile)) {
    throw "$HostHome 没有本脚本的隔离标记（$markerFile）；只操作 start 创建并记录过的目录"
  }
  $marker = Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json
  if ([string]$marker.tool -ne 'host-isolated.ps1') {
    throw "隔离标记 tool '$($marker.tool)' 不是 host-isolated.ps1"
  }
  if ([string]$marker.instance -ne $Instance) {
    throw "标记实例 '$($marker.instance)' 与 -Instance '$Instance' 不一致"
  }
  if ([string]::IsNullOrWhiteSpace([string]$marker.hostHome)) {
    throw "标记缺少 hostHome，无法证明目录归属"
  }
  $expected = Get-FullPath $HostHome
  $recorded = Get-FullPath ([string]$marker.hostHome)
  if (-not [string]::Equals($expected, $recorded, [StringComparison]::OrdinalIgnoreCase)) {
    throw "标记目录 '$recorded' 与 -HostHome '$expected' 不一致"
  }
  if ([int]$marker.pid -le 0) {
    throw "标记 pid 无效"
  }
  return $marker
}

if ($Action -eq 'selftest') {
  $entry = 'C:\repo\app\main.mjs'
  $spaced = 'C:\Program Files\repo\app\main.mjs'
  $cases = @(
    @{ name = 'p4 equals'; line = "`"C:\Program Files\nodejs\node.exe`" `"$entry`" --shell=never --instance=p4"; entry = $entry; inst = 'p4'; want = $true },
    @{ name = 'p4-other not matched by p4'; line = "node `"$entry`" --shell=never --instance=p4-other"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'p4 not matched by p4-other'; line = "node `"$entry`" --shell=never --instance=p4"; entry = $entry; inst = 'p4-other'; want = $false },
    @{ name = 'space form p4'; line = "node `"$entry`" --instance p4"; entry = $entry; inst = 'p4'; want = $true },
    @{ name = 'space form p4-other vs p4'; line = "node `"$entry`" --instance p4-other"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'prefix instance p4x'; line = "node `"$entry`" --instance=p4x"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'entry suffix not exact'; line = "node `"$entry.bak`" --instance=p4"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'other entry'; line = "node `"D:\other\app\main.mjs`" --instance=p4"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'other instance only'; line = "node `"$entry`" --shell=never"; entry = $entry; inst = 'p4'; want = $false },
    @{ name = 'quoted spaced entry'; line = "`"C:\Program Files\nodejs\node.exe`" `"$spaced`" --shell=never --instance=p4"; entry = $spaced; inst = 'p4'; want = $true }
  )
  $failed = 0
  foreach ($case in $cases) {
    $argv = @(Get-Argv $case.line)
    $got = Test-OwnedArgv $argv $case.entry $case.inst
    if ($got -ne $case.want) {
      Write-Output "SELFTEST_FAIL $($case.name): got=$got want=$($case.want) argv=$($argv -join '|')"
      $failed++
    }
  }
  if ($failed -gt 0) { exit 1 }
  Write-Output "SELFTEST_OK $($cases.Count)"
  exit 0
}

if ($Action -eq 'start') {
  Test-InstanceName
  New-Item -ItemType Directory -Force -Path $HostHome | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $HostHome 'logs') | Out-Null
  $existing = Get-Discovery
  if ($null -ne $existing) { Write-Output "ALREADY_RUNNING $($existing.url)"; exit 0 }
  if (Test-Path -LiteralPath $markerFile) {
    $previous = Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json
    if ([string]$previous.instance -ne $Instance) {
      throw "REFUSE_START: $HostHome 已属于实例 '$($previous.instance)'；本脚本不覆盖别的实例目录"
    }
  }
  $env:SKYLIGHT_HOME = $HostHome
  $out = Join-Path $HostHome 'logs\host.out.log'
  $err = Join-Path $HostHome 'logs\host.err.log'
  $p = Start-Process -FilePath $node -ArgumentList @($hostEntry, '--shell=never', "--instance=$Instance") `
    -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue
  # 记录所有权：之后 stop/-Clean 都以这份标记 + 进程 argv + discovery pid 多重核对。
  $marker = [ordered]@{
    tool = 'host-isolated.ps1'
    instance = $Instance
    hostHome = (Get-FullPath $HostHome)
    hostEntry = (Get-FullPath $hostEntry)
    pid = $p.Id
    startedAt = (Get-Date).ToUniversalTime().ToString('o')
  }
  # 无 BOM UTF-8；PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM，破坏 JSON 解析。
  [IO.File]::WriteAllText($markerFile, ($marker | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
  Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
  for ($i = 0; $i -lt 100; $i++) {
    Start-Sleep -Milliseconds 100
    $d = Get-Discovery
    if ($null -ne $d) { Write-Output "STARTED pid=$($p.Id) url=$($d.url) discovery=$discoveryDir"; exit 0 }
    if ($p.HasExited) { break }
  }
  throw "Host 未在 10s 内写出 discovery；看 $err"
}
if ($Action -eq 'status') {
  $d = Get-Discovery
  if ($null -eq $d) { Write-Output 'NOT_RUNNING'; exit 1 }
  $health = Invoke-RestMethod -Uri ($d.url + '/health') -TimeoutSec 5
  Write-Output ("RUNNING pid=$($d.pid) url=$($d.url) state=$($health.state) version=$($health.version)")
  exit 0
}
if ($Action -eq 'stop') {
  # 1) 标记/实例/home 校验最先做：不匹配直接拒绝，零动作（包括 -Clean）。
  try {
    $marker = Assert-OwnedHome
    $d = Get-MarkerDiscovery $marker
  } catch {
    Write-Output ("REFUSE_STOP " + $_.Exception.Message)
    exit 1
  }
  # 2) 所有目标进程在动作之前验清：discovery pid + pid 文件都必须是标记 pid 且 argv 精确匹配。
  $shutdownPid = $null
  if ($null -ne $d) {
    if ($null -eq (Get-Process -Id ([int]$d.pid) -ErrorAction SilentlyContinue)) {
      Write-Output "STALE_DISCOVERY pid=$($d.pid) 进程不存在，跳过 shutdown"
    } else {
      $ownedDiscovery = Test-OwnedProcess ([int]$d.pid) $marker
      if ($null -eq $ownedDiscovery) {
        Write-Output ("REFUSE_STOP discovery pid=$($d.pid) 不是本脚本的 --instance=$Instance / 标记 pid=$([int]$marker.pid) 拥有进程")
        exit 1
      }
      $shutdownPid = [int]$d.pid
    }
  }
  $killPid = $null
  if (Test-Path -LiteralPath $pidFile) {
    $pidText = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $pidText -and ([string]$pidText).Trim() -match '^\d+$') {
      $candidate = [int]([string]$pidText).Trim()
      if ($candidate -ne [int]$marker.pid) {
        Write-Output "REFUSE_STOP pid 文件 $candidate 与隔离标记 pid $([int]$marker.pid) 不一致"
        exit 1
      }
      if ($null -ne (Get-Process -Id $candidate -ErrorAction SilentlyContinue)) {
        $ownedPid = Test-OwnedProcess $candidate $marker
        if ($null -eq $ownedPid) {
          Write-Output "REFUSE_STOP pid=$candidate 不是本脚本的 --instance=$Instance 实例"
          exit 1
        }
        $killPid = $ownedPid.Id
      }
    }
  }
  if ($Clean) {
    # -Clean 的前置校验同样在动作之前完成（若顶层已验过，这里确保标记仍在）。
    try { Assert-OwnedHome | Out-Null } catch {
      Write-Output ("REFUSE_CLEAN " + $_.Exception.Message)
      exit 1
    }
  }
  # 3) 校验全部通过后才发动作。
  if ($null -ne $shutdownPid) {
    $headers = @{ 'x-skylight-token' = $d.token; 'content-type' = 'application/json' }
    $body = '{"action":"host.shutdown","params":{},"client":{"kind":"shell"}}'
    try {
      $r = Invoke-RestMethod -Method Post -Uri ($d.url + '/rpc') -Headers $headers -Body $body -TimeoutSec 10
      Write-Output ("SHUTDOWN_REQUESTED " + ($r | ConvertTo-Json -Compress))
    } catch { Write-Output ("SHUTDOWN_REQUEST_FAILED " + $_.Exception.Message) }
    for ($i = 0; $i -lt 50; $i++) {
      Start-Sleep -Milliseconds 100
      if (-not (Get-Process -Id $shutdownPid -ErrorAction SilentlyContinue)) { break }
    }
  }
  if ($null -ne $killPid) {
    $still = Get-Process -Id $killPid -ErrorAction SilentlyContinue
    if ($null -ne $still) {
      $owned = Test-OwnedProcess $killPid $marker
      if ($null -ne $owned) {
        Stop-Process -Id $owned.Id -Force
        Write-Output "KILLED pid=$($owned.Id)（进程 argv 与标记核对通过）"
      }
    }
  }
  if ($Clean) {
    Remove-Item -LiteralPath $HostHome -Recurse -Force -ErrorAction SilentlyContinue
    $parent = Split-Path $HostHome -Parent
    if ((Test-Path $parent) -and @(Get-ChildItem $parent -Force -ErrorAction SilentlyContinue).Count -eq 0) {
      Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue
    }
    Write-Output "CLEANED $HostHome"
  }
  Write-Output 'STOPPED'
  exit 0
}
