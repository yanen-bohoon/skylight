param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$Backup = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false

$exeName = [string][char]0x660E + [char]0x7A97 + '.exe'
$appName = [string][char]0x660E + [char]0x7A97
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

function Assert-NoReparseTree([string]$root, [string]$label) {
  Assert-Container $root $label
  $stack = New-Object System.Collections.Stack
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    $current = [string]$stack.Pop()
    $attrs = [IO.File]::GetAttributes($current)
    if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$label contains a reparse point: $current"
    }
    if (($attrs -band [IO.FileAttributes]::Directory) -ne 0) {
      foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($current)) {
        $stack.Push($child)
      }
    }
  }
}

function Has-Property($obj, [string]$name) {
  return ($null -ne $obj) -and ($null -ne $obj.PSObject.Properties[$name])
}

function Assert-ExactProperties($obj, [string[]]$expected, [string]$label) {
  if ($null -eq $obj) { throw "$label metadata is missing" }
  foreach ($name in $expected) {
    if (-not (Has-Property $obj $name)) { throw "$label metadata missing field: $name" }
  }
  foreach ($prop in $obj.PSObject.Properties) {
    if ($expected -notcontains $prop.Name) {
      throw "$label metadata has unknown field: $($prop.Name)"
    }
  }
}

function Assert-BackupPath([string]$backupFull, [string]$targetFull) {
  $root = [IO.Path]::GetPathRoot($backupFull).TrimEnd([char[]]@('\', '/'))
  if ($backupFull -eq $root) { throw "refusing a drive root as backup: $backupFull" }
  if ([string]::Equals($backupFull, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be the install directory itself: $backupFull"
  }
  if ($targetFull.StartsWith($backupFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be an ancestor of the install directory: $backupFull"
  }
  if ($backupFull.StartsWith($targetFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be inside the install directory: $backupFull"
  }
  $targetParent = [IO.Path]::GetDirectoryName($targetFull).TrimEnd([char[]]@('\', '/'))
  $backupParent = [IO.Path]::GetDirectoryName($backupFull).TrimEnd([char[]]@('\', '/'))
  if (-not [string]::Equals($targetParent, $backupParent, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must be a sibling of the install directory: $backupFull"
  }
  $targetLeaf = Split-Path -Leaf $targetFull
  $backupLeaf = Split-Path -Leaf $backupFull
  if (-not $backupLeaf.StartsWith($targetLeaf + '.rune-backup-', [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup name is not an install-owned sibling backup: $backupFull"
  }
  Assert-NotReparse $targetParent 'install parent'
  Assert-NotReparse $backupFull 'backup'
}

function Assert-BackupOwnership([string]$backupFull, [string]$targetFull, [string]$installId) {
  Assert-NoReparseTree $backupFull 'backup'
  $markerPath = Join-Path $backupFull $backupMarkerName
  Assert-RegularFile $markerPath 'backup marker'
  try {
    $marker = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "backup marker is not valid JSON: $markerPath"
  }
  Assert-ExactProperties $marker @('schemaVersion', 'product', 'installId', 'target', 'createdAt', 'sourcePackage') 'backup marker'
  if ($marker.schemaVersion -ne 1) { throw "unsupported backup marker schema: $($marker.schemaVersion)" }
  if (-not ($marker.product -is [string]) -or $marker.product -cne 'Skylight') { throw "backup marker product mismatch: $markerPath" }
  if (-not ($marker.installId -is [string]) -or -not [string]::Equals([string]$marker.installId, $installId, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker installId mismatch: $markerPath"
  }
  if (-not ($marker.target -is [string])) { throw "backup marker target is invalid: $markerPath" }
  $markerTarget = Normalize-Dir ([string]$marker.target)
  if (-not [string]::Equals($markerTarget, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker target mismatch: $markerPath"
  }
}

function Get-ValidatedShortcutPaths($manifest, [string]$targetFull, [string]$installId) {
  if (-not (Has-Property $manifest 'shortcuts')) { throw "install-manifest.json missing shortcuts metadata" }
  if ($null -eq $manifest.shortcuts) { throw "install-manifest.json shortcuts metadata is invalid" }
  $entries = @($manifest.shortcuts)
  if ($entries.Count -eq 0) { return @() }
  $exePath = Join-Path $targetFull $exeName
  Ensure-ShortcutHelper
  $paths = @()
  foreach ($entry in $entries) {
    Assert-ExactProperties $entry @('kind', 'installId', 'path', 'targetPath', 'sha256') 'shortcut'
    if (-not ($entry.kind -is [string]) -or $entry.kind -cne 'skylight-shortcut') { throw "unknown shortcut kind metadata" }
    if (-not ($entry.installId -is [string]) -or -not [string]::Equals([string]$entry.installId, $installId, [StringComparison]::OrdinalIgnoreCase)) {
      throw "shortcut installId metadata mismatch"
    }
    if (-not ($entry.path -is [string]) -or [string]::IsNullOrWhiteSpace($entry.path)) { throw "shortcut path metadata is invalid" }
    if (-not ($entry.targetPath -is [string]) -or [string]::IsNullOrWhiteSpace($entry.targetPath)) { throw "shortcut targetPath metadata is invalid" }
    if (-not ($entry.sha256 -is [string]) -or $entry.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw "shortcut sha256 metadata is invalid" }
    $lnkFull = [IO.Path]::GetFullPath([string]$entry.path)
    if (-not [string]::Equals((Split-Path -Leaf $lnkFull), ($appName + '.lnk'), [StringComparison]::OrdinalIgnoreCase)) {
      throw "shortcut path is not an install-owned shortcut name: $lnkFull"
    }
    if (-not [string]::Equals((Normalize-Dir ([string]$entry.targetPath)), (Normalize-Dir $exePath), [StringComparison]::OrdinalIgnoreCase)) {
      throw "shortcut targetPath metadata does not match install: $lnkFull"
    }
    $lnkParent = [IO.Path]::GetDirectoryName($lnkFull)
    if ([string]::IsNullOrWhiteSpace($lnkParent)) { throw "shortcut path has no parent: $lnkFull" }
    if (Test-Path -LiteralPath $lnkFull) {
      Assert-RegularFile $lnkFull 'shortcut'
      Assert-NotReparse $lnkParent 'shortcut directory'
      $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $lnkFull).Hash.ToLower()
      if (-not [string]::Equals($actualHash, ([string]$entry.sha256).ToLower(), [StringComparison]::Ordinal)) {
        throw "shortcut content does not match install metadata: $lnkFull"
      }
      try {
        $readBack = [SkylightShortcut]::Read($lnkFull)
        $rawTarget = [string]$readBack[0]
        $rawWork = [string]$readBack[1]
        if ([string]::IsNullOrWhiteSpace($rawTarget) -or [string]::IsNullOrWhiteSpace($rawWork)) {
          throw 'shortcut target metadata is empty'
        }
        $readBackTarget = Normalize-Dir $rawTarget
        $readBackWork = Normalize-Dir $rawWork
        $readBackDescription = [string]$readBack[2]
      } catch {
        throw "shortcut cannot be verified as Skylight-owned: $lnkFull"
      }
      if (-not [string]::Equals($readBackTarget, (Normalize-Dir ([string]$entry.targetPath)), [StringComparison]::OrdinalIgnoreCase)) {
        throw "shortcut target does not match Skylight install: $lnkFull"
      }
      if (-not [string]::Equals($readBackWork, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "shortcut working directory does not match Skylight install: $lnkFull"
      }
      if (-not [string]::Equals($readBackDescription, 'Skylight', [StringComparison]::Ordinal)) {
        throw "shortcut description does not match Skylight install: $lnkFull"
      }
    }
    $paths += $lnkFull
  }
  return $paths
}

$targetFull = Normalize-Dir $Target
$root = [IO.Path]::GetPathRoot($targetFull).TrimEnd([char[]]@('\', '/'))
if ($targetFull -eq $root) { throw "refusing to roll back a drive root: $targetFull" }
Assert-Container $targetFull 'current install target'
Assert-NoReparseTree $targetFull 'current install target'

$manifestPath = Join-Path $targetFull $manifestName
Assert-RegularFile $manifestPath 'install manifest'
try {
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  throw "install-manifest.json is not valid JSON: $manifestPath"
}
if (-not ($manifest -is [System.Management.Automation.PSCustomObject])) { throw "install-manifest.json must be an object" }
if (-not (Has-Property $manifest 'schemaVersion') -or $manifest.schemaVersion -ne 2) { throw "unsupported install-manifest.json schema" }
if (-not (Has-Property $manifest 'product') -or -not ($manifest.product -is [string]) -or $manifest.product -cne 'Skylight') {
  throw "install-manifest.json product mismatch"
}
if (-not (Has-Property $manifest 'installId') -or -not ($manifest.installId -is [string]) -or $manifest.installId -cnotmatch '^[0-9a-f]{32}$') {
  throw "install-manifest.json installId metadata is invalid"
}
$installId = [string]$manifest.installId
if (-not (Has-Property $manifest 'target') -or -not ($manifest.target -is [string])) {
  throw "install-manifest.json target metadata is invalid"
}
$manifestTarget = Normalize-Dir ([string]$manifest.target)
if (-not [string]::Equals($manifestTarget, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
  throw "install-manifest.json target does not match rollback target: $manifestTarget"
}
if (-not (Has-Property $manifest 'backup')) { throw "install-manifest.json missing backup metadata" }
if ($null -ne $manifest.backup -and -not ($manifest.backup -is [string])) { throw "install-manifest.json backup metadata is invalid" }
$manifestBackup = $null
if ($null -ne $manifest.backup -and -not [string]::IsNullOrWhiteSpace([string]$manifest.backup)) {
  $manifestBackup = Normalize-Dir ([string]$manifest.backup)
  Assert-BackupPath $manifestBackup $targetFull
  if (Test-Path -LiteralPath $manifestBackup) {
    Assert-BackupOwnership $manifestBackup $targetFull $installId
  }
}
$shortcutPaths = @(Get-ValidatedShortcutPaths $manifest $targetFull $installId)

$backupFull = $null
if (-not [string]::IsNullOrWhiteSpace($Backup)) {
  $backupFull = Normalize-Dir $Backup
  Assert-BackupPath $backupFull $targetFull
  Assert-BackupOwnership $backupFull $targetFull $installId
} elseif ($null -ne $manifestBackup) {
  if (-not (Test-Path -LiteralPath $manifestBackup -PathType Container)) {
    throw "recorded previous-version backup is missing: $manifestBackup"
  }
  Assert-BackupOwnership $manifestBackup $targetFull $installId
  $backupFull = $manifestBackup
} else {
  $targetParent = [IO.Path]::GetDirectoryName($targetFull)
  $targetLeaf = Split-Path -Leaf $targetFull
  $candidates = @(Get-ChildItem -LiteralPath $targetParent -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name.StartsWith($targetLeaf + '.rune-backup-', [StringComparison]::OrdinalIgnoreCase) } |
    Sort-Object LastWriteTime -Descending)
  foreach ($candidate in $candidates) {
    $candidateFull = Normalize-Dir $candidate.FullName
    try {
      Assert-BackupPath $candidateFull $targetFull
      Assert-BackupOwnership $candidateFull $targetFull $installId
      $backupFull = $candidateFull
      break
    } catch {
      continue
    }
  }
  if ($null -eq $backupFull) {
    throw "no previous-version backup owned by this installation found for $targetFull"
  }
}

$targetParentFull = [IO.Path]::GetDirectoryName($targetFull)
Assert-NotReparse $targetParentFull 'install parent'
$rollbackTemp = Join-Path $targetParentFull ((Split-Path -Leaf $targetFull) + '.rune-rollback-current-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $rollbackTemp) {
  throw "rollback temporary path already exists: $rollbackTemp"
}

Move-Item -LiteralPath $targetFull -Destination $rollbackTemp
$moveError = $null
try {
  Move-Item -LiteralPath $backupFull -Destination $targetFull
} catch {
  $moveError = $_
}
if ($null -ne $moveError) {
  $restoreError = $null
  try {
    if (Test-Path -LiteralPath $targetFull) {
      throw "target path already exists after failed backup restore: $targetFull"
    }
    Move-Item -LiteralPath $rollbackTemp -Destination $targetFull
  } catch {
    $restoreError = $_
  }
  if ($null -ne $restoreError) {
    throw "rollback failed: $($moveError.Exception.Message); current install kept at $rollbackTemp and backup kept at $backupFull; restore failed: $($restoreError.Exception.Message)"
  }
  throw "rollback failed: $($moveError.Exception.Message); current install restored to $targetFull; backup kept at $backupFull"
}

$restoredMarker = Join-Path $targetFull $backupMarkerName
if (Test-Path -LiteralPath $restoredMarker) {
  Assert-RegularFile $restoredMarker 'backup marker'
  Remove-Item -LiteralPath $restoredMarker -Force
}

$shortcutsRemoved = @()
$shortcutsKept = @()
foreach ($lnk in $shortcutPaths) {
  if (Test-Path -LiteralPath $lnk) {
    Remove-Item -LiteralPath $lnk -Force
    $shortcutsRemoved += $lnk
  } else {
    $shortcutsKept += $lnk
  }
}

$previousInstallRemoved = $false
$cleanupWarning = $null
try {
  Assert-NoReparseTree $rollbackTemp 'previous install'
  Remove-Item -LiteralPath $rollbackTemp -Recurse -Force
  $previousInstallRemoved = -not (Test-Path -LiteralPath $rollbackTemp)
} catch {
  $cleanupWarning = $_.Exception.Message
}

$previousInstallPath = $null
if (-not $previousInstallRemoved) { $previousInstallPath = $rollbackTemp }
[ordered]@{
  ok = $true
  target = $targetFull
  installId = $installId
  restoredFrom = $backupFull
  restored = (Test-Path -LiteralPath $targetFull)
  shortcutsRemoved = @($shortcutsRemoved)
  shortcutsAlreadyMissing = @($shortcutsKept)
  previousInstallRemoved = $previousInstallRemoved
  previousInstallPath = $previousInstallPath
  cleanupWarning = $cleanupWarning
} | ConvertTo-Json -Depth 6
