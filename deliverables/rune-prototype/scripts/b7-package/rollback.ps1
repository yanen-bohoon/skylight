param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$Backup = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false

function Normalize-Dir([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}

$targetFull = Normalize-Dir $Target
$root = [IO.Path]::GetPathRoot($targetFull).TrimEnd([char[]]@('\', '/'))
if ($targetFull -eq $root) { throw "refusing to roll back a drive root: $targetFull" }

$manifestPath = Join-Path $targetFull 'install-manifest.json'
$manifest = $null
if (Test-Path -LiteralPath $manifestPath) {
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
}
$backupPath = $Backup
if ([string]::IsNullOrWhiteSpace($backupPath) -and $null -ne $manifest -and -not [string]::IsNullOrWhiteSpace([string]$manifest.backup)) {
  $backupPath = [string]$manifest.backup
}
if ([string]::IsNullOrWhiteSpace($backupPath)) {
  $candidates = @(Get-ChildItem -LiteralPath (Split-Path -Parent $targetFull) -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like ((Split-Path -Leaf $targetFull) + '.rune-backup-*') } |
    Sort-Object LastWriteTime -Descending)
  if ($candidates.Count -gt 0) { $backupPath = $candidates[0].FullName }
}
if ([string]::IsNullOrWhiteSpace($backupPath) -or -not (Test-Path -LiteralPath $backupPath -PathType Container)) {
  throw "no previous-version backup found for $targetFull; install with -Force over an existing tree first"
}

$shortcutsRemoved = @()
if ($null -ne $manifest -and $null -ne $manifest.shortcuts) {
  foreach ($lnk in @($manifest.shortcuts)) {
    if (-not [string]::IsNullOrWhiteSpace([string]$lnk) -and (Test-Path -LiteralPath $lnk)) {
      Remove-Item -LiteralPath $lnk -Force
      $shortcutsRemoved += $lnk
    }
  }
}

if (Test-Path -LiteralPath $targetFull) { Remove-Item -LiteralPath $targetFull -Recurse -Force }
Move-Item -LiteralPath $backupPath -Destination $targetFull

[ordered]@{
  ok = $true
  target = $targetFull
  restoredFrom = $backupPath
  restored = (Test-Path -LiteralPath $targetFull)
  shortcutsRemoved = @($shortcutsRemoved)
} | ConvertTo-Json -Depth 6
