param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$Backup = '',
  [string]$Transaction = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false

$exeName = [string][char]0x660E + [char]0x7A97 + '.exe'
$appName = [string][char]0x660E + [char]0x7A97
$manifestName = 'install-manifest.json'
$backupMarkerName = '.skylight-backup.json'
$backupTreeName = 'tree'
$backupMarkerSchema = 2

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

function Ensure-FsHelper {
  if ('SkylightFs' -as [type]) { return }
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class SkylightDirGuard : IDisposable {
  private SafeFileHandle handle;
  public uint Attributes { get; private set; }
  public uint ReparseTag { get; private set; }
  public string Identity { get; private set; }
  internal SkylightDirGuard(SafeFileHandle h, uint attrs, uint tag, string identity) {
    handle = h; Attributes = attrs; ReparseTag = tag; Identity = identity;
  }
  public bool IsDirectory { get { return (Attributes & 0x10) != 0; } }
  public bool IsReparsePoint { get { return (Attributes & 0x400) != 0; } }
  public void Close() { if (handle != null) { handle.Dispose(); handle = null; } }
  public void Dispose() { Close(); }
}

public static class SkylightFs {
  const uint FILE_READ_ATTRIBUTES = 0x80;
  const uint DELETE = 0x00010000;
  const uint GENERIC_READ = 0x80000000;
  const uint FILE_SHARE_READ = 0x1;
  const uint FILE_SHARE_WRITE = 0x2;
  const uint FILE_SHARE_DELETE = 0x4;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const int FileRenameInfo = 3;
  const int FileAttributeTagInfo = 9;
  const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int infoClass, IntPtr info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int infoClass, out FILE_ATTRIBUTE_TAG_INFO info, uint size);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern uint GetFileAttributesW(string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateDirectoryW(string name, IntPtr sa);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle h, out BY_HANDLE_FILE_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool MoveFileExW(string existingFileName, string newFileName, uint flags);
  const uint MOVEFILE_REPLACE_EXISTING = 0x1;
  const uint MOVEFILE_WRITE_THROUGH = 0x8;

  [StructLayout(LayoutKind.Sequential)]
  struct FILE_ATTRIBUTE_TAG_INFO { public uint FileAttributes; public uint ReparseTag; }
  [StructLayout(LayoutKind.Sequential)]
  struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes; public uint CreationTimeLow; public uint CreationTimeHigh;
    public uint LastAccessTimeLow; public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow; public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber; public uint FileSizeHigh; public uint FileSizeLow;
    public uint NumberOfLinks; public uint FileIndexHigh; public uint FileIndexLow;
  }

  static SafeFileHandle OpenNoFollow(string path, uint access, uint share) {
    IntPtr handle = CreateFileW(path, access, share, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
    if (handle == new IntPtr(-1)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot open path without following reparse points: " + path);
    }
    return new SafeFileHandle(handle, true);
  }

  static void ReadInfo(SafeFileHandle handle, out uint attrs, out uint tag, out string identity) {
    FILE_ATTRIBUTE_TAG_INFO info;
    if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, out info, (uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO)))) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot read file attributes");
    }
    BY_HANDLE_FILE_INFORMATION bi;
    if (!GetFileInformationByHandle(handle, out bi)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot read file identity");
    }
    attrs = info.FileAttributes;
    tag = info.ReparseTag;
    identity = String.Format("{0:x8}:{1:x8}:{2:x8}", bi.VolumeSerialNumber, bi.FileIndexHigh, bi.FileIndexLow);
  }

  public static int TryGetAttributes(string path) {
    uint attrs = GetFileAttributesW(path);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
      int err = Marshal.GetLastWin32Error();
      if (err == 2 || err == 3) return -1;
      throw new Win32Exception(err, "cannot inspect path attributes: " + path);
    }
    return unchecked((int)attrs);
  }

  public static string GetIdentityNoFollow(string path) {
    using (SafeFileHandle handle = OpenNoFollow(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)) {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      return identity;
    }
  }

  public static SkylightDirGuard OpenDirectoryGuard(string path) {
    SafeFileHandle handle = OpenNoFollow(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE);
    try {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0) throw new IOException("directory is a reparse point: " + path);
      if ((attrs & 0x10) == 0) throw new IOException("path is not a directory: " + path);
      return new SkylightDirGuard(handle, attrs, tag, identity);
    } catch {
      handle.Dispose();
      throw;
    }
  }

  public static string ReadAllTextNoFollow(string path) {
    SafeFileHandle handle = OpenNoFollow(path, GENERIC_READ, FILE_SHARE_READ);
    try {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0) throw new IOException("file is a reparse point: " + path);
      if ((attrs & 0x10) != 0) throw new IOException("path is not a file: " + path);
      using (FileStream stream = new FileStream(handle, FileAccess.Read, 4096, false)) {
        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8)) {
          return reader.ReadToEnd();
        }
      }
    } finally {
      handle.Dispose();
    }
  }

  public static void CreateDirectoryExclusive(string path) {
    if (!CreateDirectoryW(path, IntPtr.Zero)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot exclusively create backup container: " + path);
    }
  }

  public static string MoveDirectoryVerified(string source, string destination, string expectedIdentity) {
    uint dstAttrs = GetFileAttributesW(destination);
    if (dstAttrs != INVALID_FILE_ATTRIBUTES) {
      throw new IOException("destination already exists: " + destination);
    }
    int dstErr = Marshal.GetLastWin32Error();
    if (dstErr != 2 && dstErr != 3) {
      throw new Win32Exception(dstErr, "cannot inspect destination: " + destination);
    }
    using (SafeFileHandle handle = OpenNoFollow(source, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0) throw new IOException("source directory is a reparse point: " + source);
      if ((attrs & 0x10) == 0) throw new IOException("source path is not a directory: " + source);
      if (!String.IsNullOrEmpty(expectedIdentity) && !String.Equals(identity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("source directory identity changed after validation: " + source);
      }
      string fullDestination = Path.GetFullPath(destination);
      byte[] nameBytes = Encoding.Unicode.GetBytes(fullDestination);
      int nameOffset = (IntPtr.Size == 8) ? 20 : 12;
      IntPtr buffer = Marshal.AllocHGlobal(nameOffset + nameBytes.Length + 2);
      try {
        for (int i = 0; i < nameOffset + nameBytes.Length + 2; i++) Marshal.WriteByte(buffer, i, 0);
        Marshal.WriteInt32(buffer, 0, 0);
        Marshal.WriteIntPtr(buffer, (IntPtr.Size == 8) ? 8 : 4, IntPtr.Zero);
        Marshal.WriteInt32(buffer, ((IntPtr.Size == 8) ? 8 : 4) + IntPtr.Size, unchecked((int)nameBytes.Length));
        Marshal.Copy(nameBytes, 0, new IntPtr(buffer.ToInt64() + nameOffset), nameBytes.Length);
        Marshal.WriteInt16(buffer, nameOffset + nameBytes.Length, 0);
        if (!SetFileInformationByHandle(handle, FileRenameInfo, buffer, (uint)(nameOffset + nameBytes.Length + 2))) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "verified directory move failed: " + source + " -> " + destination);
        }
      } finally {
        Marshal.FreeHGlobal(buffer);
      }
      return identity;
    }
  }

  public static void ReplaceFileAtomic(string sourceTemp, string destination) {
    if (!MoveFileExW(sourceTemp, destination, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "atomic file replace failed: " + sourceTemp + " -> " + destination);
    }
  }

  public static void DeleteEmptyDirectory(string path) {
    try {
      Directory.Delete(path, false);
    } catch (Exception ex) {
      throw new IOException("cannot remove empty backup container: " + path, ex);
    }
  }
}
'@
}

function Normalize-Dir([string]$path) {
  $full = [IO.Path]::GetFullPath($path)
  $root = [IO.Path]::GetPathRoot($full)
  if (-not [string]::IsNullOrEmpty($root)) {
    $trimmedFull = $full.TrimEnd([char[]]@('\', '/'))
    $trimmedRoot = $root.TrimEnd([char[]]@('\', '/'))
    if ([string]::Equals($trimmedFull, $trimmedRoot, [StringComparison]::OrdinalIgnoreCase)) {
      if ($root.EndsWith('\') -or $root.EndsWith('/')) { return $root }
      return $root + '\'
    }
  }
  return $full.TrimEnd([char[]]@('\', '/'))
}

function Test-EntryReparse([int]$attrs) {
  return (($attrs -band [int][IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Assert-NoReparseAncestors([string]$path, [string]$label, [switch]$AllowMissingFinal) {
  $full = Normalize-Dir $path
  $root = [IO.Path]::GetPathRoot($full)
  if ([string]::IsNullOrWhiteSpace($root)) { throw "$label path is not absolute: $path" }
  $rel = $full.Substring($root.Length)
  $parts = $rel.Split([char[]]@('\', '/'), [StringSplitOptions]::RemoveEmptyEntries)
  $current = $root
  for ($i = 0; $i -lt $parts.Length; $i++) {
    if ($current.EndsWith('\')) { $current = $current + $parts[$i] }
    else { $current = $current + '\' + $parts[$i] }
    $isFinal = ($i -eq ($parts.Length - 1))
    $attrs = [SkylightFs]::TryGetAttributes($current)
    if ($attrs -lt 0) {
      if ($isFinal -and $AllowMissingFinal) { return }
      throw "$label ancestor is missing or inaccessible: $current"
    }
    if (Test-EntryReparse $attrs) {
      throw "$label path contains a reparse point: $current"
    }
    if (-not $isFinal -and (($attrs -band [int][IO.FileAttributes]::Directory) -eq 0)) {
      throw "$label ancestor is not a directory: $current"
    }
  }
}

function Assert-Container([string]$path, [string]$label) {
  $attrs = [SkylightFs]::TryGetAttributes($path)
  if ($attrs -lt 0) { throw "$label is missing: $path" }
  if (Test-EntryReparse $attrs) { throw "$label must not be a reparse point: $path" }
  if (($attrs -band [int][IO.FileAttributes]::Directory) -eq 0) { throw "$label is not a directory: $path" }
}

function Assert-RegularFile([string]$path, [string]$label) {
  $attrs = [SkylightFs]::TryGetAttributes($path)
  if ($attrs -lt 0) { throw "$label is missing: $path" }
  if (Test-EntryReparse $attrs) { throw "$label must not be a reparse point: $path" }
  if (($attrs -band [int][IO.FileAttributes]::Directory) -ne 0) { throw "$label is not a file: $path" }
}

function Assert-NoReparseTree([string]$root, [string]$label) {
  Assert-Container $root $label
  $stack = New-Object System.Collections.Stack
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    $current = [string]$stack.Pop()
    $attrs = [SkylightFs]::TryGetAttributes($current)
    if ($attrs -lt 0) { throw "$label entry disappeared while validating: $current" }
    if (Test-EntryReparse $attrs) { throw "$label contains a reparse point: $current" }
    if (($attrs -band [int][IO.FileAttributes]::Directory) -ne 0) {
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
  $root = Normalize-Dir ([IO.Path]::GetPathRoot($backupFull))
  if ([string]::Equals($backupFull, $root, [StringComparison]::OrdinalIgnoreCase)) { throw "refusing a filesystem root as backup: $backupFull" }
  if ([string]::Equals($backupFull, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be the install directory itself: $backupFull"
  }
  if ($targetFull.StartsWith($backupFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be an ancestor of the install directory: $backupFull"
  }
  if ($backupFull.StartsWith($targetFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must not be inside the install directory: $backupFull"
  }
  $targetParentRaw = [IO.Path]::GetDirectoryName($targetFull)
  $backupParentRaw = [IO.Path]::GetDirectoryName($backupFull)
  if ([string]::IsNullOrEmpty($targetParentRaw) -or [string]::IsNullOrEmpty($backupParentRaw)) {
    throw "backup and install target must have parent directories: $backupFull"
  }
  $targetParent = Normalize-Dir $targetParentRaw
  $backupParent = Normalize-Dir $backupParentRaw
  if (-not [string]::Equals($targetParent, $backupParent, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup must be a sibling of the install directory: $backupFull"
  }
  $targetLeaf = Split-Path -Leaf $targetFull
  $backupLeaf = Split-Path -Leaf $backupFull
  $pattern = '^' + [regex]::Escape($targetLeaf) + '\.rune-backup-\d{8}-\d{6}-[0-9a-f]{8}$'
  if ($backupLeaf -notmatch $pattern) {
    throw "backup name is not an install-owned sibling backup: $backupFull"
  }
  Assert-NoReparseAncestors $targetFull 'install target' -AllowMissingFinal
  Assert-NoReparseAncestors $backupFull 'backup container' -AllowMissingFinal
}

function Assert-BackupContainerLayout([string]$backupFull) {
  Assert-Container $backupFull 'backup container'
  $markerPath = Join-Path $backupFull $backupMarkerName
  $treePath = Join-Path $backupFull $backupTreeName
  Assert-RegularFile $markerPath 'backup marker'
  Assert-Container $treePath 'backup tree'
  $entries = @([IO.Directory]::EnumerateFileSystemEntries($backupFull))
  if ($entries.Count -ne 2) { throw "backup container has unexpected entries: $backupFull" }
  $sawMarker = $false
  $sawTree = $false
  foreach ($entry in $entries) {
    $leaf = [IO.Path]::GetFileName($entry)
    if ([string]::Equals($leaf, $backupMarkerName, [StringComparison]::OrdinalIgnoreCase)) { $sawMarker = $true }
    elseif ([string]::Equals($leaf, $backupTreeName, [StringComparison]::OrdinalIgnoreCase)) { $sawTree = $true }
    else { throw "backup container has unexpected entry: $entry" }
  }
  if (-not ($sawMarker -and $sawTree)) { throw "backup container layout is incomplete: $backupFull" }
}

function Read-BackupMarker([string]$markerPath) {
  try {
    $raw = [SkylightFs]::ReadAllTextNoFollow($markerPath)
    return $raw | ConvertFrom-Json
  } catch {
    throw "backup marker is not valid JSON: $markerPath"
  }
}

function Assert-BackupMarkerContent([string]$markerPath, [string]$targetFull, [string]$installId) {
  $marker = Read-BackupMarker $markerPath
  Assert-ExactProperties $marker @('schemaVersion', 'product', 'installId', 'target', 'createdAt', 'sourcePackage') 'backup marker'
  if ($marker.schemaVersion -ne $backupMarkerSchema) { throw "unsupported backup marker schema: $($marker.schemaVersion)" }
  if (-not ($marker.product -is [string]) -or $marker.product -cne 'Skylight') { throw "backup marker product mismatch: $markerPath" }
  if (-not ($marker.installId -is [string]) -or -not [string]::Equals([string]$marker.installId, $installId, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker installId mismatch: $markerPath"
  }
  if (-not ($marker.target -is [string])) { throw "backup marker target is invalid: $markerPath" }
  $markerTarget = Normalize-Dir ([string]$marker.target)
  if (-not [string]::Equals($markerTarget, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker target mismatch: $markerPath"
  }
  if (-not ($marker.createdAt -is [string]) -or -not ($marker.sourcePackage -is [string])) {
    throw "backup marker metadata is invalid: $markerPath"
  }
}

function Assert-BackupOwnership([string]$backupFull, [string]$targetFull, [string]$installId) {
  Assert-NoReparseAncestors $backupFull 'backup container'
  $containerIdentity = [SkylightFs]::GetIdentityNoFollow($backupFull)
  Assert-BackupContainerLayout $backupFull
  $markerPath = Join-Path $backupFull $backupMarkerName
  $treePath = Join-Path $backupFull $backupTreeName
  $treeIdentity = [SkylightFs]::GetIdentityNoFollow($treePath)
  Assert-BackupMarkerContent $markerPath $targetFull $installId
  return [pscustomobject][ordered]@{
    containerPath = $backupFull
    containerIdentity = $containerIdentity
    markerPath = $markerPath
    treePath = $treePath
    treeIdentity = $treeIdentity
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
    $lnkAttrs = [SkylightFs]::TryGetAttributes($lnkFull)
    if ($lnkAttrs -ge 0) {
      Assert-NoReparseAncestors $lnkFull 'shortcut'
      Assert-RegularFile $lnkFull 'shortcut'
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

function Read-UpdateTransactionFile([string]$path, [string]$targetFull) {
  Assert-NoReparseAncestors $path 'update transaction'
  Assert-RegularFile $path 'update transaction'
  try {
    $raw = [SkylightFs]::ReadAllTextNoFollow($path)
    $tx = $raw | ConvertFrom-Json
  } catch {
    throw "update transaction is not valid JSON: $path"
  }
  if ($null -eq $tx -or -not ($tx -is [System.Management.Automation.PSCustomObject])) {
    throw "update transaction must be an object: $path"
  }
  foreach ($name in @('schemaVersion', 'product', 'target', 'oldInstallId', 'oldVersion', 'newInstallId', 'backup', 'sourcePackage', 'treeIdentity', 'backupContainerIdentity', 'state', 'createdAt', 'updatedAt')) {
    if (-not (Has-Property $tx $name)) { throw "update transaction missing field: $name" }
  }
  if ($tx.schemaVersion -ne 1) { throw "unsupported update transaction schema: $($tx.schemaVersion)" }
  if (-not ($tx.product -is [string]) -or $tx.product -cne 'Skylight') { throw "update transaction product mismatch: $path" }
  if (-not ($tx.target -is [string])) { throw "update transaction target is invalid: $path" }
  $txTarget = Normalize-Dir ([string]$tx.target)
  if (-not [string]::Equals($txTarget, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "update transaction target does not match rollback target: $txTarget"
  }
  if (-not ($tx.oldInstallId -is [string]) -or ($tx.oldInstallId -ne '' -and $tx.oldInstallId -cnotmatch '^[0-9a-f]{32}$')) {
    throw "update transaction oldInstallId is invalid: $path"
  }
  if (-not ($tx.newInstallId -is [string]) -or $tx.newInstallId -cnotmatch '^[0-9a-f]{32}$') {
    throw "update transaction newInstallId is invalid: $path"
  }
  if (-not ($tx.oldVersion -is [string])) { throw "update transaction oldVersion is invalid: $path" }
  if (-not ($tx.backup -is [string]) -or [string]::IsNullOrWhiteSpace($tx.backup)) { throw "update transaction backup is invalid: $path" }
  $backupFull = Normalize-Dir ([string]$tx.backup)
  Assert-BackupPath $backupFull $targetFull
  if (-not ($tx.treeIdentity -is [string]) -or [string]::IsNullOrWhiteSpace($tx.treeIdentity)) { throw "update transaction treeIdentity is invalid: $path" }
  if (-not ($tx.backupContainerIdentity -is [string]) -or [string]::IsNullOrWhiteSpace($tx.backupContainerIdentity)) { throw "update transaction backupContainerIdentity is invalid: $path" }
  if (-not ($tx.sourcePackage -is [string])) { throw "update transaction sourcePackage is invalid: $path" }
  if (-not ($tx.state -is [string]) -or @('prepared', 'tree-moved', 'backup-ready', 'target-created', 'copying', 'installed') -notcontains $tx.state) {
    throw "update transaction state is invalid: $($tx.state)"
  }
  if ((Has-Property $tx 'newTargetIdentity') -and $null -ne $tx.newTargetIdentity) {
    if (-not ($tx.newTargetIdentity -is [string]) -or [string]::IsNullOrWhiteSpace($tx.newTargetIdentity)) {
      throw "update transaction newTargetIdentity is invalid: $path"
    }
  }
  return [pscustomobject][ordered]@{
    path = $path
    raw = $tx
    backupFull = $backupFull
  }
}

function Invoke-TransactionRecovery([string]$transactionPath, [string]$targetFull) {
  $parsed = Read-UpdateTransactionFile $transactionPath $targetFull
  $tx = $parsed.raw
  $backupFull = $parsed.backupFull
  $targetParentFull = Normalize-Dir ([IO.Path]::GetDirectoryName($targetFull))
  Assert-NoReparseAncestors $targetParentFull 'install parent'
  Assert-Container $targetParentFull 'install parent'
  $backupTreePath = Join-Path $backupFull $backupTreeName
  $backupMarkerPath = Join-Path $backupFull $backupMarkerName

  $targetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
  if ($targetAttrs -ge 0) {
    Assert-NoReparseAncestors $targetFull 'current install target'
    Assert-Container $targetFull 'current install target'
    Assert-NoReparseTree $targetFull 'current install target'
    $currentManifestPath = Join-Path $targetFull $manifestName
    $currentManifest = $null
    if ([SkylightFs]::TryGetAttributes($currentManifestPath) -ge 0) {
      try {
        $currentManifestRaw = [SkylightFs]::ReadAllTextNoFollow($currentManifestPath)
        $currentManifest = $currentManifestRaw | ConvertFrom-Json
      } catch {
        $currentManifest = $null
      }
    }
    if ($null -ne $currentManifest -and $null -ne $currentManifest.PSObject.Properties['installId'] -and
        [string]::Equals([string]$currentManifest.installId, [string]$tx.oldInstallId, [StringComparison]::OrdinalIgnoreCase)) {
      # Old tree is already in place (e.g. crash right after 'prepared' or installer restored it); finish cleanup.
      $alreadyCleanupWarning = $null
      try {
        if ([SkylightFs]::TryGetAttributes($backupFull) -ge 0) {
          Assert-NoReparseAncestors $backupFull 'backup container'
          Assert-Container $backupFull 'backup container'
          $currentBackupId = [SkylightFs]::GetIdentityNoFollow($backupFull)
          if ([string]::Equals($currentBackupId, [string]$tx.backupContainerIdentity, [StringComparison]::OrdinalIgnoreCase) -and
              @([IO.Directory]::EnumerateFileSystemEntries($backupFull)).Count -eq 0) {
            [SkylightFs]::DeleteEmptyDirectory($backupFull)
          }
        }
      } catch {
        $alreadyCleanupWarning = $_.Exception.Message
      }
      if ([SkylightFs]::TryGetAttributes($transactionPath) -ge 0) {
        Assert-RegularFile $transactionPath 'update transaction'
        [IO.File]::Delete($transactionPath)
      }
      return [ordered]@{
        ok = $true
        target = $targetFull
        installId = [string]$tx.oldInstallId
        restoredFrom = $backupFull
        restored = $true
        alreadyRestored = $true
        transactionRecovered = $true
        restoredVersion = [string]$tx.oldVersion
        shortcutsRemoved = @()
        shortcutsAlreadyMissing = @()
        previousInstallRemoved = $true
        previousInstallPath = $null
        backupContainerRemoved = ([SkylightFs]::TryGetAttributes($backupFull) -lt 0)
        backupCleanupWarning = $alreadyCleanupWarning
        cleanupWarning = $null
      }
    }
    $currentIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    if (Has-Property $tx 'newTargetIdentity' -and $null -ne $tx.newTargetIdentity) {
      if (-not [string]::Equals($currentIdentity, [string]$tx.newTargetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "current install target identity does not match update transaction: $targetFull"
      }
    } else {
      $entries = @([IO.Directory]::EnumerateFileSystemEntries($targetFull))
      if ($entries.Count -ne 0) {
        throw "current install target changed before update transaction recovery: $targetFull"
      }
    }
    $movedCurrent = $null
    try {
      Remove-Item -LiteralPath $targetFull -Recurse -Force
      if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
        throw "partial target could not be removed before recovery: $targetFull"
      }
    } catch {
      throw "failed to remove partial install target during recovery: $($_.Exception.Message)"
    }
  }

  Assert-NoReparseAncestors $backupFull 'backup container'
  if ([SkylightFs]::TryGetAttributes($backupFull) -lt 0) { throw "update transaction backup is missing: $backupFull" }
  Assert-Container $backupFull 'backup container'
  $backupContainerIdentity = [SkylightFs]::GetIdentityNoFollow($backupFull)
  if (-not [string]::Equals($backupContainerIdentity, [string]$tx.backupContainerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "update transaction backup container identity changed: $backupFull"
  }
  if ([SkylightFs]::TryGetAttributes($backupTreePath) -lt 0) { throw "update transaction backup tree is missing: $backupTreePath" }
  Assert-Container $backupTreePath 'backup tree'
  $treeIdentity = [SkylightFs]::GetIdentityNoFollow($backupTreePath)
  if (-not [string]::Equals($treeIdentity, [string]$tx.treeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "update transaction backup tree identity changed: $backupTreePath"
  }
  $entries = @([IO.Directory]::EnumerateFileSystemEntries($backupFull))
  $hasMarker = $false
  foreach ($entry in $entries) {
    $leaf = [IO.Path]::GetFileName($entry)
    if ([string]::Equals($leaf, $backupMarkerName, [StringComparison]::OrdinalIgnoreCase)) { $hasMarker = $true }
    elseif ([string]::Equals($leaf, $backupTreeName, [StringComparison]::OrdinalIgnoreCase)) { }
    else { throw "update transaction backup container has unexpected entry: $entry" }
  }
  if ($hasMarker) {
    Assert-RegularFile $backupMarkerPath 'backup marker'
    Assert-BackupMarkerContent $backupMarkerPath $targetFull ([string]$tx.newInstallId)
  }
  $backupGuard = $null
  $parentGuard = $null
  try {
    $parentGuard = [SkylightFs]::OpenDirectoryGuard($targetParentFull)
    $backupGuard = [SkylightFs]::OpenDirectoryGuard($backupFull)
    $restoredIdentity = [SkylightFs]::MoveDirectoryVerified($backupTreePath, $targetFull, [string]$tx.treeIdentity)
    if (-not [string]::Equals($restoredIdentity, [string]$tx.treeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "restored backup tree identity mismatch: $targetFull"
    }
  } finally {
    if ($null -ne $backupGuard) { $backupGuard.Close() }
    if ($null -ne $parentGuard) { $parentGuard.Close() }
  }
  Assert-NoReparseAncestors $targetFull 'restored install target'
  Assert-Container $targetFull 'restored install target'
  Assert-NoReparseTree $targetFull 'restored install target'
  $restoredManifestPath = Join-Path $targetFull $manifestName
  if ([SkylightFs]::TryGetAttributes($restoredManifestPath) -ge 0 -and $tx.oldInstallId -ne '') {
    Assert-RegularFile $restoredManifestPath 'restored install manifest'
    $restoredManifest = ([SkylightFs]::ReadAllTextNoFollow($restoredManifestPath) | ConvertFrom-Json)
    if ($null -eq $restoredManifest -or -not [string]::Equals([string]$restoredManifest.installId, [string]$tx.oldInstallId, [StringComparison]::OrdinalIgnoreCase)) {
      throw "restored install manifest installId mismatch: $restoredManifestPath"
    }
  }
  $restoredVersion = [string]$tx.oldVersion
  $restoredVersionPath = Join-Path $targetFull 'VERSION'
  if ([SkylightFs]::TryGetAttributes($restoredVersionPath) -ge 0) {
    Assert-RegularFile $restoredVersionPath 'restored install VERSION'
    $restoredLine = Get-Content -LiteralPath $restoredVersionPath -Encoding UTF8 | Where-Object { $_ -like 'version=*' } | Select-Object -First 1
    if (-not [string]::IsNullOrWhiteSpace($restoredLine)) {
      $restoredVersion = $restoredLine.Substring('version='.Length).Trim()
      if ($tx.oldVersion -ne '' -and -not [string]::Equals($restoredVersion, [string]$tx.oldVersion, [StringComparison]::Ordinal)) {
        throw "restored VERSION does not match update transaction oldVersion: $restoredVersionPath"
      }
    }
  }
  $backupCleanupWarning = $null
  try {
    if ($hasMarker) {
      Assert-RegularFile $backupMarkerPath 'backup marker'
      Assert-BackupMarkerContent $backupMarkerPath $targetFull ([string]$tx.newInstallId)
      [IO.File]::Delete($backupMarkerPath)
    }
    if ([SkylightFs]::TryGetAttributes($backupFull) -ge 0) {
      [SkylightFs]::DeleteEmptyDirectory($backupFull)
    }
  } catch {
    $backupCleanupWarning = $_.Exception.Message
  }
  if ([SkylightFs]::TryGetAttributes($transactionPath) -ge 0) {
    Assert-RegularFile $transactionPath 'update transaction'
    [IO.File]::Delete($transactionPath)
  }
  return [ordered]@{
    ok = $true
    target = $targetFull
    installId = [string]$tx.oldInstallId
    restoredFrom = $backupFull
    restored = $true
    alreadyRestored = $false
    transactionRecovered = $true
    restoredVersion = $restoredVersion
    shortcutsRemoved = @()
    shortcutsAlreadyMissing = @()
    previousInstallRemoved = $true
    previousInstallPath = $null
    backupContainerRemoved = ([SkylightFs]::TryGetAttributes($backupFull) -lt 0)
    backupCleanupWarning = $backupCleanupWarning
    cleanupWarning = $null
  }
}

Ensure-FsHelper
$targetFull = Normalize-Dir $Target
$root = Normalize-Dir ([IO.Path]::GetPathRoot($targetFull))
if ([string]::Equals($targetFull, $root, [StringComparison]::OrdinalIgnoreCase)) { throw "refusing to roll back a filesystem root: $targetFull" }
$transactionFull = ''
if (-not [string]::IsNullOrWhiteSpace($Transaction)) {
  $transactionFull = Normalize-Dir $Transaction
  $transactionAttrs = [SkylightFs]::TryGetAttributes($transactionFull)
  if ($transactionAttrs -ge 0) {
    $parsedTransaction = Read-UpdateTransactionFile $transactionFull $targetFull
    $targetProbeAttrs = [SkylightFs]::TryGetAttributes($targetFull)
    $targetHasNewManifest = $false
    if ($targetProbeAttrs -ge 0 -and -not (Test-EntryReparse $targetProbeAttrs) -and
        (($targetProbeAttrs -band [int][IO.FileAttributes]::Directory) -ne 0)) {
      $probeManifestPath = Join-Path $targetFull $manifestName
      if ([SkylightFs]::TryGetAttributes($probeManifestPath) -ge 0) {
        try {
          $probeManifest = ([SkylightFs]::ReadAllTextNoFollow($probeManifestPath) | ConvertFrom-Json)
          if ($null -ne $probeManifest -and $null -ne $probeManifest.PSObject.Properties['installId'] -and
              [string]::Equals([string]$probeManifest.installId, [string]$parsedTransaction.raw.newInstallId, [StringComparison]::OrdinalIgnoreCase)) {
            $targetHasNewManifest = $true
          }
        } catch {
          $targetHasNewManifest = $false
        }
      }
    }
    if (-not $targetHasNewManifest) {
      $recovered = Invoke-TransactionRecovery $transactionFull $targetFull
      $recovered | ConvertTo-Json -Depth 8
      exit 0
    }
  }
}
Assert-NoReparseAncestors $targetFull 'current install target'
Assert-Container $targetFull 'current install target'
$targetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
Assert-NoReparseTree $targetFull 'current install target'

$manifestPath = Join-Path $targetFull $manifestName
Assert-RegularFile $manifestPath 'install manifest'
try {
  $manifestRaw = [SkylightFs]::ReadAllTextNoFollow($manifestPath)
  $manifest = $manifestRaw | ConvertFrom-Json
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
if ($transactionFull -ne '') {
  $transactionAttrsForNormal = [SkylightFs]::TryGetAttributes($transactionFull)
  if ($transactionAttrsForNormal -ge 0) {
    $normalTransaction = Read-UpdateTransactionFile $transactionFull $targetFull
    if (-not [string]::Equals($installId, [string]$normalTransaction.raw.newInstallId, [StringComparison]::OrdinalIgnoreCase)) {
      throw "install-manifest.json installId does not match update transaction: $installId"
    }
  }
}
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
$manifestBackupOwnership = $null
if ($null -ne $manifest.backup -and -not [string]::IsNullOrWhiteSpace([string]$manifest.backup)) {
  $manifestBackup = Normalize-Dir ([string]$manifest.backup)
  Assert-BackupPath $manifestBackup $targetFull
  if ([SkylightFs]::TryGetAttributes($manifestBackup) -ge 0) {
    $manifestBackupOwnership = Assert-BackupOwnership $manifestBackup $targetFull $installId
  }
}
$shortcutPaths = @(Get-ValidatedShortcutPaths $manifest $targetFull $installId)

$backupFull = $null
$backupOwnership = $null
if (-not [string]::IsNullOrWhiteSpace($Backup)) {
  $backupFull = Normalize-Dir $Backup
  Assert-BackupPath $backupFull $targetFull
  if ([SkylightFs]::TryGetAttributes($backupFull) -lt 0) {
    throw "backup is missing: $backupFull"
  }
  $backupOwnership = Assert-BackupOwnership $backupFull $targetFull $installId
} elseif ($null -ne $manifestBackup) {
  if ([SkylightFs]::TryGetAttributes($manifestBackup) -lt 0) {
    throw "recorded previous-version backup is missing: $manifestBackup"
  }
  if ($null -eq $manifestBackupOwnership) {
    $manifestBackupOwnership = Assert-BackupOwnership $manifestBackup $targetFull $installId
  }
  $backupFull = $manifestBackup
  $backupOwnership = $manifestBackupOwnership
} else {
  $targetParent = Normalize-Dir ([IO.Path]::GetDirectoryName($targetFull))
  $targetLeaf = Split-Path -Leaf $targetFull
  $candidates = @()
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($targetParent)) {
    $leaf = [IO.Path]::GetFileName($entry)
    if (-not $leaf.StartsWith($targetLeaf + '.rune-backup-', [StringComparison]::OrdinalIgnoreCase)) { continue }
    $entryAttrs = [SkylightFs]::TryGetAttributes($entry)
    if ($entryAttrs -lt 0) { continue }
    if (Test-EntryReparse $entryAttrs) { continue }
    if (($entryAttrs -band [int][IO.FileAttributes]::Directory) -eq 0) { continue }
    $candidates += [pscustomobject]@{
      FullName = $entry
      LastWriteTime = [IO.Directory]::GetLastWriteTimeUtc($entry)
    }
  }
  foreach ($candidate in @($candidates | Sort-Object LastWriteTime -Descending)) {
    $candidateFull = Normalize-Dir $candidate.FullName
    try {
      Assert-BackupPath $candidateFull $targetFull
      $candidateOwnership = Assert-BackupOwnership $candidateFull $targetFull $installId
      $backupFull = $candidateFull
      $backupOwnership = $candidateOwnership
      break
    } catch {
      continue
    }
  }
  if ($null -eq $backupFull) {
    throw "no previous-version backup owned by this installation found for $targetFull"
  }
}

$targetParentFull = Normalize-Dir ([IO.Path]::GetDirectoryName($targetFull))
Assert-NoReparseAncestors $targetParentFull 'install parent'
$rollbackTemp = Join-Path $targetParentFull ((Split-Path -Leaf $targetFull) + '.rune-rollback-current-' + [guid]::NewGuid().ToString('N'))
if ([SkylightFs]::TryGetAttributes($rollbackTemp) -ge 0) {
  throw "rollback temporary path already exists: $rollbackTemp"
}

$parentGuard = $null
$backupGuard = $null
try {
  $parentGuard = [SkylightFs]::OpenDirectoryGuard($targetParentFull)
  $backupGuard = [SkylightFs]::OpenDirectoryGuard($backupFull)
  if (-not [string]::Equals($backupGuard.Identity, $backupOwnership.containerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup container identity changed after validation: $backupFull"
  }
  $treePath = Join-Path $backupFull $backupTreeName
  Assert-BackupContainerLayout $backupFull
  $treeIdentity = [SkylightFs]::GetIdentityNoFollow($treePath)
  if (-not [string]::Equals($treeIdentity, $backupOwnership.treeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup tree identity changed after validation: $treePath"
  }

  $tempIdentity = [SkylightFs]::MoveDirectoryVerified($targetFull, $rollbackTemp, $targetIdentity)
  if (-not [string]::Equals($tempIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "moved current install identity mismatch: $rollbackTemp"
  }
  $moveError = $null
  try {
    $restoredIdentity = [SkylightFs]::MoveDirectoryVerified($treePath, $targetFull, $backupOwnership.treeIdentity)
    if (-not [string]::Equals($restoredIdentity, $backupOwnership.treeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "restored backup tree identity mismatch: $targetFull"
    }
  } catch {
    $moveError = $_
  }
  if ($null -ne $moveError) {
    $restoreError = $null
    try {
      if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
        throw "target path already exists after failed backup restore: $targetFull"
      }
      $restoredCurrentIdentity = [SkylightFs]::MoveDirectoryVerified($rollbackTemp, $targetFull, $targetIdentity)
      if (-not [string]::Equals($restoredCurrentIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "restored current install identity mismatch: $targetFull"
      }
    } catch {
      $restoreError = $_
    }
    if ($null -ne $restoreError) {
      throw "rollback failed: $($moveError.Exception.Message); current install kept at $rollbackTemp and complete backup kept at $backupFull; restoring current install failed: $($restoreError.Exception.Message)"
    }
    throw "rollback failed: $($moveError.Exception.Message); current install restored to $targetFull and complete backup kept at $backupFull"
  }
} catch {
  if ($null -ne $backupGuard) { $backupGuard.Close(); $backupGuard = $null }
  if ($null -ne $parentGuard) { $parentGuard.Close(); $parentGuard = $null }
  throw
}

# The fixed child tree has been moved back. Remove only the validated marker and empty container.
$backupContainerRemoved = $false
$backupCleanupWarning = $null
try {
  if (-not [string]::Equals($backupGuard.Identity, $backupOwnership.containerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup container identity changed before cleanup: $backupFull"
  }
  $markerPath = Join-Path $backupFull $backupMarkerName
  Assert-RegularFile $markerPath 'backup marker'
  Assert-BackupMarkerContent $markerPath $targetFull $installId
  [IO.File]::Delete($markerPath)
  $backupGuard.Close()
  $backupGuard = $null
  if ([SkylightFs]::TryGetAttributes($backupFull) -ge 0) {
    [SkylightFs]::DeleteEmptyDirectory($backupFull)
  }
  $backupContainerRemoved = ([SkylightFs]::TryGetAttributes($backupFull) -lt 0)
} catch {
  $backupCleanupWarning = $_.Exception.Message
  if ($null -ne $backupGuard) { $backupGuard.Close(); $backupGuard = $null }
}
if ($null -ne $parentGuard) { $parentGuard.Close(); $parentGuard = $null }

$shortcutsRemoved = @()
$shortcutsKept = @()
foreach ($lnk in $shortcutPaths) {
  $lnkAttrs = [SkylightFs]::TryGetAttributes($lnk)
  if ($lnkAttrs -ge 0) {
    Assert-RegularFile $lnk 'shortcut'
    [IO.File]::Delete($lnk)
    $shortcutsRemoved += $lnk
  } else {
    $shortcutsKept += $lnk
  }
}

$previousInstallRemoved = $false
$cleanupWarning = $null
try {
  Assert-Container $rollbackTemp 'previous install'
  Assert-NoReparseTree $rollbackTemp 'previous install'
  $tempIdentity = [SkylightFs]::GetIdentityNoFollow($rollbackTemp)
  if (-not [string]::Equals($tempIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "previous install identity changed before cleanup: $rollbackTemp"
  }
  Remove-Item -LiteralPath $rollbackTemp -Recurse -Force
  $previousInstallRemoved = ([SkylightFs]::TryGetAttributes($rollbackTemp) -lt 0)
} catch {
  $cleanupWarning = $_.Exception.Message
}

$previousInstallPath = $null
if (-not $previousInstallRemoved) { $previousInstallPath = $rollbackTemp }
if ($transactionFull -ne '') {
  $txFinalAttrs = [SkylightFs]::TryGetAttributes($transactionFull)
  if ($txFinalAttrs -ge 0) {
    Assert-RegularFile $transactionFull 'update transaction'
    [IO.File]::Delete($transactionFull)
  }
}
[ordered]@{
  ok = $true
  target = $targetFull
  installId = $installId
  restoredFrom = $backupFull
  restored = ([SkylightFs]::TryGetAttributes($targetFull) -ge 0)
  shortcutsRemoved = @($shortcutsRemoved)
  shortcutsAlreadyMissing = @($shortcutsKept)
  previousInstallRemoved = $previousInstallRemoved
  previousInstallPath = $previousInstallPath
  backupContainerRemoved = $backupContainerRemoved
  backupCleanupWarning = $backupCleanupWarning
  cleanupWarning = $cleanupWarning
} | ConvertTo-Json -Depth 6
