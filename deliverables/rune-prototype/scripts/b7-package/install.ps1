param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$DesktopShortcutDir = '',
  [string]$StartMenuShortcutDir = '',
  [switch]$NoShortcuts,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false

# B7 portable-package installer (ASCII-only source; product names are built from code points
# so the script parses the same under Windows PowerShell 5.1 and PowerShell 7).
$exeName = [string][char]0x660E + [char]0x7A97 + '.exe'      # mingchuang.exe
$appName = [string][char]0x660E + [char]0x7A97               # mingchuang
$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$payload = Join-Path $packageRoot 'payload'

function Normalize-Dir([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}

if (-not (Test-Path -LiteralPath $payload -PathType Container)) {
  throw "package payload is missing: $payload"
}
if (-not (Test-Path -LiteralPath (Join-Path $payload $exeName) -PathType Leaf)) {
  throw "payload executable is missing: $(Join-Path $payload $exeName)"
}
$targetFull = Normalize-Dir $Target
$packageFull = Normalize-Dir $packageRoot
$root = [IO.Path]::GetPathRoot($targetFull).TrimEnd([char[]]@('\', '/'))
if ($targetFull -eq $root) { throw "refusing to install into a drive root: $targetFull" }
if ($targetFull -eq $packageFull -or $packageFull.StartsWith($targetFull + '\')) {
  throw "refusing a target that is or contains the package: $targetFull"
}

# Never overwrite silently. A non-empty target is only replaced with -Force, and then the
# previous tree is moved aside so rollback.ps1 can restore it.
$backup = $null
if (Test-Path -LiteralPath $targetFull) {
  $items = @(Get-ChildItem -LiteralPath $targetFull -Force)
  if ($items.Count -gt 0) {
    if (-not $Force) {
      throw "target is not empty; refusing to overwrite an existing installation: $targetFull (use -Force to back up and replace it)"
    }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "$targetFull.rune-backup-$stamp"
    Move-Item -LiteralPath $targetFull -Destination $backup
  }
}
if (-not (Test-Path -LiteralPath $targetFull)) {
  New-Item -ItemType Directory -Path $targetFull -Force | Out-Null
}

Get-ChildItem -LiteralPath $payload -Force | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $targetFull -Recurse -Force
}

$shortcuts = @()
if (-not $NoShortcuts) {
  $desktop = $DesktopShortcutDir
  if ([string]::IsNullOrWhiteSpace($desktop)) { $desktop = [Environment]::GetFolderPath('Desktop') }
  $programs = $StartMenuShortcutDir
  if ([string]::IsNullOrWhiteSpace($programs)) { $programs = [Environment]::GetFolderPath('Programs') }
  $wsh = New-Object -ComObject WScript.Shell
  foreach ($dir in @($desktop, $programs)) {
    if ([string]::IsNullOrWhiteSpace($dir)) { continue }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $lnkPath = Join-Path $dir ($appName + '.lnk')
    $lnk = $wsh.CreateShortcut($lnkPath)
    $lnk.TargetPath = Join-Path $targetFull $exeName
    $lnk.WorkingDirectory = $targetFull
    $iconPath = Join-Path $targetFull 'icon\icon.ico'
    if (Test-Path -LiteralPath $iconPath) { $lnk.IconLocation = $iconPath + ',0' }
    $lnk.Description = 'Skylight'
    $lnk.Save()
    $shortcuts += $lnkPath
  }
}

$version = '0.4.0'
$versionFile = Join-Path $targetFull 'VERSION'
if (Test-Path -LiteralPath $versionFile) {
  $versionLine = Get-Content -LiteralPath $versionFile -Encoding UTF8 | Where-Object { $_ -like 'version=*' } | Select-Object -First 1
  if (-not [string]::IsNullOrWhiteSpace($versionLine)) { $version = $versionLine.Substring('version='.Length).Trim() }
}
$manifest = [ordered]@{
  product = 'Skylight'
  version = $version
  installedAt = (Get-Date).ToString('o')
  target = $targetFull
  sourcePackage = $packageFull
  backup = $backup
  shortcuts = @($shortcuts)
  files = @(Get-ChildItem -LiteralPath $targetFull -Recurse -File -Force).Count
}
$manifestPath = Join-Path $targetFull 'install-manifest.json'
$json = $manifest | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText($manifestPath, $json, (New-Object System.Text.UTF8Encoding -ArgumentList $false))

$result = [ordered]@{
  ok = $true
  target = $targetFull
  version = $version
  backup = $backup
  shortcuts = @($shortcuts)
  files = $manifest.files
  manifest = $manifestPath
}
$result | ConvertTo-Json -Depth 6
