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
$manifestName = 'install-manifest.json'
$backupMarkerName = '.skylight-backup.json'

function Ensure-ShortcutHelper {
  if ('SkylightShortcut' -as [type]) { return }
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class SkylightShortcut {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  private class ShellLink { }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
  private interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
    void GetIDList(out IntPtr ppidl);
    void SetIDList(IntPtr pidl);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
    void GetHotkey(out short pwHotkey);
    void SetHotkey(short wHotkey);
    void GetShowCmd(out int piShowCmd);
    void SetShowCmd(int iShowCmd);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
    void Resolve(IntPtr hwnd, uint fFlags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
  }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
  private interface IPersistFile {
    void GetClassID(out Guid pClassID);
    [PreserveSig] int IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
    void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
    void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string pszFileName);
  }

  public static void Create(string lnkPath, string targetPath, string workingDirectory, string description, string iconPath, int iconIndex) {
    var link = (IShellLinkW)new ShellLink();
    link.SetPath(targetPath);
    link.SetWorkingDirectory(workingDirectory);
    link.SetDescription(description);
    if (!string.IsNullOrEmpty(iconPath)) link.SetIconLocation(iconPath, iconIndex);
    ((IPersistFile)link).Save(lnkPath, true);
  }

  public static string[] Read(string lnkPath) {
    var link = (IShellLinkW)new ShellLink();
    ((IPersistFile)link).Load(lnkPath, 0);
    var target = new StringBuilder(32768);
    link.GetPath(target, target.Capacity, IntPtr.Zero, 0);
    var work = new StringBuilder(32768);
    link.GetWorkingDirectory(work, work.Capacity);
    var desc = new StringBuilder(32768);
    link.GetDescription(desc, desc.Capacity);
    var icon = new StringBuilder(32768);
    int iconIndex = 0;
    link.GetIconLocation(icon, icon.Capacity, out iconIndex);
    return new string[] { target.ToString(), work.ToString(), desc.ToString(), icon.ToString(), iconIndex.ToString() };
  }
}
'@
}


function Normalize-Dir([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}

function Assert-NotReparse([string]$path, [string]$label) {
  if ([string]::IsNullOrWhiteSpace($path)) { return }
  if ($path -match '^[A-Za-z]:$') { return }
  if (-not (Test-Path -LiteralPath $path)) { return }
  $attrs = [IO.File]::GetAttributes($path)
  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "$label must not be a reparse point: $path"
  }
}

function Assert-Container([string]$path, [string]$label) {
  if (-not (Test-Path -LiteralPath $path -PathType Container)) {
    throw "$label is missing: $path"
  }
  Assert-NotReparse $path $label
  if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -eq 0) {
    throw "$label is not a directory: $path"
  }
}

function Assert-RegularFile([string]$path, [string]$label) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    throw "$label is missing: $path"
  }
  Assert-NotReparse $path $label
  if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -ne 0) {
    throw "$label is not a file: $path"
  }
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

$installId = [guid]::NewGuid().ToString('N')
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false

# Never overwrite silently. A non-empty target is only replaced with -Force, and then the
# previous tree is moved aside with an ownership marker so rollback.ps1 can restore it.
$backup = $null
if (Test-Path -LiteralPath $targetFull) {
  Assert-Container $targetFull 'install target'
  $items = @(Get-ChildItem -LiteralPath $targetFull -Force)
  if ($items.Count -gt 0) {
    if (-not $Force) {
      throw "target is not empty; refusing to overwrite an existing installation: $targetFull (use -Force to back up and replace it)"
    }
    $parentFull = [IO.Path]::GetDirectoryName($targetFull).TrimEnd([char[]]@('\', '/'))
    Assert-NotReparse $parentFull 'install target parent'
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "$targetFull.rune-backup-$stamp-$($installId.Substring(0, 8))"
    if (Test-Path -LiteralPath $backup) {
      throw "backup path already exists: $backup"
    }
    Move-Item -LiteralPath $targetFull -Destination $backup
    try {
      $backupMarker = [ordered]@{
        schemaVersion = 1
        product = 'Skylight'
        installId = $installId
        target = $targetFull
        createdAt = (Get-Date).ToString('o')
        sourcePackage = $packageFull
      }
      $markerPath = Join-Path $backup $backupMarkerName
      [IO.File]::WriteAllText($markerPath, ($backupMarker | ConvertTo-Json -Depth 4), $utf8)
      Assert-RegularFile $markerPath 'backup ownership marker'
    } catch {
      $markerError = $_
      try {
        if (-not (Test-Path -LiteralPath $targetFull) -and (Test-Path -LiteralPath $backup)) {
          Move-Item -LiteralPath $backup -Destination $targetFull
        }
      } catch {
        throw "backup marker failed: $($markerError.Exception.Message); restoring target also failed: $($_.Exception.Message)"
      }
      throw $markerError
    }
  }
}
if (-not (Test-Path -LiteralPath $targetFull)) {
  New-Item -ItemType Directory -Path $targetFull -Force | Out-Null
}
Assert-Container $targetFull 'install target'

Get-ChildItem -LiteralPath $payload -Force | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $targetFull -Recurse -Force
}

$shortcutRecords = @()
$shortcutPaths = @()
if (-not $NoShortcuts) {
  $desktop = $DesktopShortcutDir
  if ([string]::IsNullOrWhiteSpace($desktop)) { $desktop = [Environment]::GetFolderPath('Desktop') }
  $programs = $StartMenuShortcutDir
  if ([string]::IsNullOrWhiteSpace($programs)) { $programs = [Environment]::GetFolderPath('Programs') }
  Ensure-ShortcutHelper
  $exePath = Join-Path $targetFull $exeName
  foreach ($dir in @($desktop, $programs)) {
    if ([string]::IsNullOrWhiteSpace($dir)) { continue }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $lnkPath = [IO.Path]::GetFullPath((Join-Path $dir ($appName + '.lnk')))
    if ($shortcutPaths -contains $lnkPath) { continue }
    Assert-NotReparse $lnkPath 'shortcut target'
    $iconPath = Join-Path $targetFull 'icon\icon.ico'
    if (-not (Test-Path -LiteralPath $iconPath)) { $iconPath = '' }
    [SkylightShortcut]::Create($lnkPath, $exePath, $targetFull, 'Skylight', $iconPath, 0)
    Assert-RegularFile $lnkPath 'created shortcut'
    $lnkHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $lnkPath).Hash.ToLower()
    $shortcutPaths += $lnkPath
    $shortcutRecords += [pscustomobject][ordered]@{
      kind = 'skylight-shortcut'
      installId = $installId
      path = $lnkPath
      targetPath = $exePath
      sha256 = $lnkHash
    }
  }
}

$version = '0.5.0'
$versionFile = Join-Path $targetFull 'VERSION'
if (Test-Path -LiteralPath $versionFile) {
  Assert-RegularFile $versionFile 'installed VERSION'
  $versionLine = Get-Content -LiteralPath $versionFile -Encoding UTF8 | Where-Object { $_ -like 'version=*' } | Select-Object -First 1
  if (-not [string]::IsNullOrWhiteSpace($versionLine)) { $version = $versionLine.Substring('version='.Length).Trim() }
}
$manifest = [ordered]@{
  schemaVersion = 2
  product = 'Skylight'
  installId = $installId
  version = $version
  installedAt = (Get-Date).ToString('o')
  target = $targetFull
  sourcePackage = $packageFull
  backup = $backup
  shortcuts = @($shortcutRecords)
  files = @(Get-ChildItem -LiteralPath $targetFull -Recurse -File -Force).Count
}
$manifestPath = Join-Path $targetFull $manifestName
foreach ($existingManifest in @($manifestPath)) {
  Assert-NotReparse $existingManifest 'install manifest'
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 8), $utf8)

$result = [ordered]@{
  ok = $true
  target = $targetFull
  version = $version
  installId = $installId
  backup = $backup
  shortcuts = @($shortcutPaths)
  files = $manifest.files
  manifest = $manifestPath
}
$result | ConvertTo-Json -Depth 8
