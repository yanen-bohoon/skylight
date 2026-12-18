# 隔离 Host 的启动/状态/清理（第四批；第五批加所有权校验，不碰生产实例）。
# 默认实例 p4：管道 skylight.<homedir哈希>.p4；存储只用 $HostHome（SKYLIGHT_HOME）。
# 用法：
#   powershell -File host-isolated.ps1 start
#   powershell -File host-isolated.ps1 status
#   powershell -File host-isolated.ps1 stop          # host.shutdown，保留 home
#   powershell -File host-isolated.ps1 stop -Clean   # 额外删除本脚本的隔离 home
#
# 所有权规则（第五批，评审③）：
# - start 在 $HostHome 写 `.host-isolated.json`（实例名/目录/入口/pid）；
# - stop 只对「命令行含本仓库 app\main.mjs 且带 --instance=$Instance」的进程发 shutdown/强杀，
#   pid 被复用或 discovery 不是本实例的都不动；
# - -Clean 只在标记存在且实例名、目录都匹配时递归删除 $HostHome，否则拒绝。
param(
  [ValidateSet('start', 'status', 'stop')][string]$Action = 'start',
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
  return (Get-Content $file.FullName -Raw | ConvertFrom-Json)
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

# 只认「本仓库入口 + 本脚本实例后缀」的 node 进程；PID 复用/别的实例一律返回 $null。
function Test-OwnedProcess([int]$ProcessId) {
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $null }
  if ($proc.ProcessName -ne 'node') { return $null }
  $commandLine = Get-ProcessCommandLine $ProcessId
  if ([string]::IsNullOrEmpty($commandLine)) { return $null }
  $entry = Get-FullPath $hostEntry
  $hasEntry = $commandLine.IndexOf($entry, [StringComparison]::OrdinalIgnoreCase) -ge 0
  $hasInstance = $commandLine.IndexOf("--instance=$Instance", [StringComparison]::OrdinalIgnoreCase) -ge 0
  if (-not ($hasEntry -and $hasInstance)) { return $null }
  return $proc
}

# -Clean 的前置条件：标记必须存在，且实例名与目录都匹配本脚本这次的参数。
function Assert-OwnedHome {
  if (-not (Test-Path -LiteralPath $markerFile)) {
    throw "$HostHome 没有本脚本的隔离标记（$markerFile）；只清理 start 创建并记录过的目录"
  }
  $marker = Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json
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
  return $marker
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
  # 记录所有权：之后 -Clean/强杀都以这份标记 + 进程命令行双重核对。
  $marker = [ordered]@{
    tool = 'host-isolated.ps1'
    instance = $Instance
    hostHome = (Get-FullPath $HostHome)
    hostEntry = (Get-FullPath $hostEntry)
    pid = $p.Id
    startedAt = (Get-Date).ToUniversalTime().ToString('o')
  }
  ($marker | ConvertTo-Json -Compress) | Set-Content -LiteralPath $markerFile -Encoding UTF8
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
  $d = Get-Discovery
  if ($null -ne $d) {
    # discovery 在 $HostHome 里，但再核对一次进程身份：不是本实例的绝不发 shutdown。
    $proc = Test-OwnedProcess ([int]$d.pid)
    if ($null -eq $proc) {
      Write-Output ("REFUSE_SHUTDOWN discovery pid=$($d.pid) 不是本脚本的 --instance=$Instance 实例")
    } else {
      $headers = @{ 'x-skylight-token' = $d.token; 'content-type' = 'application/json' }
      $body = '{"action":"host.shutdown","params":{},"client":{"kind":"shell"}}'
      try {
        $r = Invoke-RestMethod -Method Post -Uri ($d.url + '/rpc') -Headers $headers -Body $body -TimeoutSec 10
        Write-Output ("SHUTDOWN_REQUESTED " + ($r | ConvertTo-Json -Compress))
      } catch { Write-Output ("SHUTDOWN_REQUEST_FAILED " + $_.Exception.Message) }
      for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 100
        if (-not (Get-Process -Id $d.pid -ErrorAction SilentlyContinue)) { break }
      }
    }
  }
  if (Test-Path $pidFile) {
    $pidValue = Get-Content $pidFile -ErrorAction SilentlyContinue
    if ($pidValue) {
      $candidate = [int]$pidValue
      $owned = Test-OwnedProcess $candidate
      if ($null -ne $owned) {
        Stop-Process -Id $owned.Id -Force
        Write-Output "KILLED pid=$($owned.Id)（进程身份核对通过）"
      } elseif ($null -ne (Get-Process -Id $candidate -ErrorAction SilentlyContinue)) {
        Write-Output "REFUSE_KILL pid=$candidate 不是本脚本的 --instance=$Instance 实例"
      }
    }
  }
  if ($Clean) {
    try {
      Assert-OwnedHome | Out-Null
    } catch {
      Write-Output ("REFUSE_CLEAN " + $_.Exception.Message)
      exit 1
    }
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
