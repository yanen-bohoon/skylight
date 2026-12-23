# B1 关窗语义验证：Rune 以正常入口启动（无 --scene）→ 自己拉起 Host → 关闭窗口 →
# 本进程拉起的 Host 必须退出；附着模式不会关闭别人的 Host（另由 attach 场景验证）。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File b1-close-e2e.ps1 `
#         -Exe D:\rune-target\debug\rune-skylight-prototype.exe -HostHome D:\rune-b1-host\close-home
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$HostHome,
  [string]$Instance = 'b1w',
  [int]$ReadyTimeoutSeconds = 30,
  [int]$HostExitTimeoutSeconds = 15
)
$ErrorActionPreference = 'Stop'
$env:SKYLIGHT_HOME = $HostHome
$env:SKYLIGHT_INSTANCE = $Instance
New-Item -ItemType Directory -Force -Path (Join-Path $HostHome 'skylight') | Out-Null

$p = Start-Process -FilePath $Exe -PassThru
$discovery = $null
for ($i = 0; $i -lt ($ReadyTimeoutSeconds * 10); $i++) {
  Start-Sleep -Milliseconds 100
  if ($p.HasExited) { break }
  $file = Get-ChildItem (Join-Path $HostHome 'skylight') -Filter 'host-*.json' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($null -ne $file) {
    $d = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
    if ($null -ne $d -and [int]$d.pid -gt 0) { $discovery = $d; break }
  }
}
if ($null -eq $discovery) {
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
  throw 'NO_HOST_DISCOVERY：Rune 没有拉起 Host'
}
$hostPid = [int]$discovery.pid
$commandLine = (Get-CimInstance Win32_Process -Filter "ProcessId = $hostPid" -ErrorAction SilentlyContinue).CommandLine
$ownedArgv = $null -ne $commandLine -and $commandLine -match ('--instance=' + [regex]::Escape($Instance))

# 等窗口出现再关，避免 CloseMainWindow 在首帧前返回 false。
for ($i = 0; $i -lt 150; $i++) {
  if ($p.HasExited -or $p.MainWindowHandle -ne 0) { break }
  Start-Sleep -Milliseconds 100
}
$closed = $p.CloseMainWindow()
if (-not $p.WaitForExit(15000)) { Stop-Process -Id $p.Id -Force; $runeExited = $false } else { $runeExited = $true }

$hostExited = $false
for ($i = 0; $i -lt ($HostExitTimeoutSeconds * 10); $i++) {
  if ($null -eq (Get-Process -Id $hostPid -ErrorAction SilentlyContinue)) { $hostExited = $true; break }
  Start-Sleep -Milliseconds 100
}
if (-not $hostExited) {
  # 失败也要清场：只清理本次隔离实例的 Host 进程，避免留下后台进程。
  try { Stop-Process -Id $hostPid -Force } catch {}
}
Write-Output ("B1_CLOSE hostPid={0} ownedArgv={1} closeMainWindow={2} runeExited={3} hostExited={4} instance={5}" -f `
  $hostPid, $ownedArgv, $closed, $runeExited, $hostExited, $Instance)
if (-not ($ownedArgv -and $runeExited -and $hostExited)) { exit 1 }
