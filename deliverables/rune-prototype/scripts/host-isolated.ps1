# 隔离 Host 的启动/状态/清理（第四批；不碰生产实例）。
# 默认实例 p4：管道 skylight.<homedir哈希>.p4；存储只用 $HostHome（SKYLIGHT_HOME）。
# 用法：
#   powershell -File host-isolated.ps1 start
#   powershell -File host-isolated.ps1 status
#   powershell -File host-isolated.ps1 stop          # host.shutdown，保留 home
#   powershell -File host-isolated.ps1 stop -Clean   # 额外删除本脚本的隔离 home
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

function Get-Discovery {
  $file = Get-ChildItem $discoveryDir -Filter 'host-*.json' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($null -eq $file) { return $null }
  return (Get-Content $file.FullName -Raw | ConvertFrom-Json)
}

if ($Action -eq 'start') {
  New-Item -ItemType Directory -Force -Path $HostHome | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $HostHome 'logs') | Out-Null
  $existing = Get-Discovery
  if ($null -ne $existing) { Write-Output "ALREADY_RUNNING $($existing.url)"; exit 0 }
  $env:SKYLIGHT_HOME = $HostHome
  $out = Join-Path $HostHome 'logs\host.out.log'
  $err = Join-Path $HostHome 'logs\host.err.log'
  $p = Start-Process -FilePath $node -ArgumentList @($hostEntry, '--shell=never', "--instance=$Instance") `
    -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue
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
  if (Test-Path $pidFile) {
    $pidValue = Get-Content $pidFile -ErrorAction SilentlyContinue
    if ($pidValue) {
      $proc = Get-Process -Id ([int]$pidValue) -ErrorAction SilentlyContinue
      if ($null -ne $proc) { Stop-Process -Id $proc.Id -Force }
    }
  }
  if ($Clean) {
    Remove-Item $HostHome -Recurse -Force -ErrorAction SilentlyContinue
    $parent = Split-Path $HostHome -Parent
    if ((Test-Path $parent) -and @(Get-ChildItem $parent -Force -ErrorAction SilentlyContinue).Count -eq 0) {
      Remove-Item $parent -Force -ErrorAction SilentlyContinue
    }
  }
  Write-Output 'STOPPED'
  exit 0
}
