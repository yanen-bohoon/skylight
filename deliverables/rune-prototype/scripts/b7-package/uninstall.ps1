param(
  [Parameter(Mandatory = $true)][string]$Target,
  [switch]$PurgeBackup,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false

function Normalize-Dir([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}

$targetFull = Normalize-Dir $Target
$root = [IO.Path]::GetPathRoot($targetFull).TrimEnd([char[]]@('\', '/'))
if ($targetFull -eq $root) { throw "refusing to uninstall a drive root: $targetFull" }
if (-not (Test-Path -LiteralPath $targetFull)) {
  [ordered]@{ ok = $true; target = $targetFull; removed = $false; reason = 'target-missing' } | ConvertTo-Json -Depth 4
  exit 0
}

$manifestPath = Join-Path $targetFull 'install-manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath) -and -not $Force) {
  throw "not a Skylight install (install-manifest.json missing): $targetFull (use -Force only if you are sure)"
}
$manifest = $null
if (Test-Path -LiteralPath $manifestPath) {
  try { $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $manifest = $null }
}

$shortcutsRemoved = @()
$shortcutsKept = @()
if ($null -ne $manifest -and $null -ne $manifest.shortcuts) {
  foreach ($lnk in @($manifest.shortcuts)) {
    if ([string]::IsNullOrWhiteSpace([string]$lnk)) { continue }
    if (Test-Path -LiteralPath $lnk) {
      Remove-Item -LiteralPath $lnk -Force
      $shortcutsRemoved += $lnk
    } else {
      $shortcutsKept += $lnk
    }
  }
}

$backup = $null
if ($null -ne $manifest -and -not [string]::IsNullOrWhiteSpace([string]$manifest.backup)) {
  $backup = [string]$manifest.backup
}

Remove-Item -LiteralPath $targetFull -Recurse -Force
$backupPurged = $false
if ($PurgeBackup -and $null -ne $backup -and (Test-Path -LiteralPath $backup)) {
  Remove-Item -LiteralPath $backup -Recurse -Force
  $backupPurged = $true
}

[ordered]@{
  ok = $true
  target = $targetFull
  removed = -not (Test-Path -LiteralPath $targetFull)
  shortcutsRemoved = @($shortcutsRemoved)
  shortcutsAlreadyMissing = @($shortcutsKept)
  backup = $backup
  backupPurged = $backupPurged
} | ConvertTo-Json -Depth 6
