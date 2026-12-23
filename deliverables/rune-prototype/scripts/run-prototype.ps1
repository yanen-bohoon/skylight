# 启动原型：可选先构建，再按场景开窗。
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File run-prototype.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File run-prototype.ps1 -Scene idle
#   powershell -NoProfile -ExecutionPolicy Bypass -File run-prototype.ps1 -Scene log-active -Build
param(
  [ValidateSet('', 'idle', 'log-active', 'log-scrolled')][string]$Scene = '',
  [switch]$Build
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$app = Join-Path $repo 'deliverables\rune-prototype\app'
$env:CARGO_TARGET_DIR = 'D:\rune-target'
if ($Build) {
  & (Join-Path $PSScriptRoot 'dx12/prepare.ps1')
  Push-Location $app
  try { cargo build; if ($LASTEXITCODE -ne 0) { throw "cargo build exit $LASTEXITCODE" } }
  finally { Pop-Location }
}
$exe = Join-Path $env:CARGO_TARGET_DIR 'debug\rune-skylight-prototype.exe'
if (-not (Test-Path $exe)) { throw "missing $exe; run with -Build first" }
$argList = @()
if ($Scene -ne '') { $argList += @('--scene', $Scene) }
Start-Process -FilePath $exe -ArgumentList $argList
Write-Output "STARTED $exe $($argList -join ' ')"
