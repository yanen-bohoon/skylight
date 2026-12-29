param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$DesktopShortcutDir = '',
  [string]$StartMenuShortcutDir = '',
  [string]$Transaction = '',
  [string]$ReleaseVersion = '',
  [string]$ReleaseChannel = '',
  [string]$SourceSha = '',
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

function Ensure-DirectoryChainExclusive([string]$path, [string]$label) {
  $full = Normalize-Dir $path
  $root = [IO.Path]::GetPathRoot($full)
  if ([string]::IsNullOrWhiteSpace($root)) { throw "$label path is not absolute: $path" }
  $rel = $full.Substring($root.Length)
  $parts = $rel.Split([char[]]@('\', '/'), [StringSplitOptions]::RemoveEmptyEntries)
  $current = $root
  for ($i = 0; $i -lt $parts.Length; $i++) {
    if ($current.EndsWith('\')) { $next = $current + $parts[$i] }
    else { $next = $current + '\' + $parts[$i] }
    $attrs = [SkylightFs]::TryGetAttributes($next)
    if ($attrs -lt 0) {
      [SkylightFs]::CreateDirectoryExclusive($next)
      $attrs = [SkylightFs]::TryGetAttributes($next)
    }
    if ($attrs -lt 0) { throw "$label directory is missing after creation: $next" }
    if (Test-EntryReparse $attrs) { throw "$label path contains a reparse point: $next" }
    if (($attrs -band [int][IO.FileAttributes]::Directory) -eq 0) {
      throw "$label ancestor is not a directory: $next"
    }
    $current = $next
  }
  return $current
}

function Assert-InstallTargetIdentity([string]$targetFull, [string]$expectedIdentity) {
  $attrs = [SkylightFs]::TryGetAttributes($targetFull)
  if ($attrs -lt 0) { throw "install target disappeared during installation: $targetFull" }
  if (Test-EntryReparse $attrs) { throw "install target became a reparse point during installation: $targetFull" }
  if (($attrs -band [int][IO.FileAttributes]::Directory) -eq 0) {
    throw "install target is no longer a directory: $targetFull"
  }
  $actual = [SkylightFs]::GetIdentityNoFollow($targetFull)
  if (-not [string]::Equals($actual, $expectedIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "install target was replaced during installation: $targetFull"
  }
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

function Assert-ReservedBackupMarkerAbsent([string]$dir) {
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
    $leaf = [IO.Path]::GetFileName($entry)
    if ([string]::Equals($leaf, $backupMarkerName, [StringComparison]::OrdinalIgnoreCase)) {
      throw "old install contains reserved backup marker name; refusing to modify it: $entry"
    }
  }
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

function Assert-BackupOwnership([string]$backupFull, [string]$targetFull, [string]$installId) {
  Assert-NoReparseAncestors $backupFull 'backup container'
  Assert-BackupContainerLayout $backupFull
  $markerPath = Join-Path $backupFull $backupMarkerName
  $marker = Read-BackupMarker $markerPath
  if ($null -eq $marker) { throw "backup marker metadata is missing: $markerPath" }
  $expected = @('schemaVersion', 'product', 'installId', 'target', 'createdAt', 'sourcePackage')
  foreach ($name in $expected) {
    if ($null -eq $marker.PSObject.Properties[$name]) { throw "backup marker metadata missing field: $name" }
  }
  foreach ($prop in $marker.PSObject.Properties) {
    if ($expected -notcontains $prop.Name) { throw "backup marker metadata has unknown field: $($prop.Name)" }
  }
  if ($marker.schemaVersion -ne $backupMarkerSchema) { throw "unsupported backup marker schema: $($marker.schemaVersion)" }
  if (-not ($marker.product -is [string]) -or $marker.product -cne 'Skylight') { throw "backup marker product mismatch: $markerPath" }
  if (-not ($marker.installId -is [string]) -or -not [string]::Equals([string]$marker.installId, $installId, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker installId mismatch: $markerPath"
  }
  if (-not ($marker.target -is [string])) { throw "backup marker target is invalid: $markerPath" }
  if (-not [string]::Equals((Normalize-Dir ([string]$marker.target)), $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "backup marker target mismatch: $markerPath"
  }
  if (-not ($marker.createdAt -is [string]) -or -not ($marker.sourcePackage -is [string])) {
    throw "backup marker metadata is invalid: $markerPath"
  }
}

function Write-UpdateTransactionRecord([string]$path, [System.Collections.IDictionary]$record) {
  $txParent = [IO.Path]::GetDirectoryName($path)
  if (-not [string]::IsNullOrWhiteSpace($txParent)) {
    [void](Ensure-DirectoryChainExclusive $txParent 'update transaction parent')
    Assert-NoReparseAncestors $txParent 'update transaction parent'
    Assert-Container $txParent 'update transaction parent'
  }
  $existingAttrs = [SkylightFs]::TryGetAttributes($path)
  if ($existingAttrs -ge 0) {
    Assert-RegularFile $path 'update transaction'
  }
  $json = ($record | ConvertTo-Json -Depth 8)
  $bytes = $utf8.GetBytes($json)
  $tempPath = "$path.tmp-$PID-$([guid]::NewGuid().ToString('N'))"
  $stream = $null
  try {
    $stream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
      $tempPath,
      [IO.FileMode]::CreateNew,
      [IO.FileAccess]::Write,
      [IO.FileShare]::None
    )
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
    $stream.Dispose()
    $stream = $null
    [SkylightFs]::ReplaceFileAtomic($tempPath, $path)
  } catch {
    if ($null -ne $stream) { $stream.Dispose(); $stream = $null }
    try {
      if ([SkylightFs]::TryGetAttributes($tempPath) -ge 0) { [IO.File]::Delete($tempPath) }
    } catch {
    }
    throw
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
  }
}

function New-UpdateTransactionRecord([string]$state, [string]$newTargetIdentity = '') {
  $record = [ordered]@{
    schemaVersion = 1
    product = 'Skylight'
    target = $targetFull
    oldInstallId = $oldInstallId
    oldVersion = $oldVersion
    newInstallId = $installId
    backup = $backup
    sourcePackage = $packageFull
    treeIdentity = $targetIdentity
    backupContainerIdentity = $backupContainerIdentity
    state = $state
    createdAt = $transactionCreatedAt
    updatedAt = (Get-Date).ToString('o')
  }
  if (-not [string]::IsNullOrWhiteSpace($newTargetIdentity)) {
    $record.newTargetIdentity = $newTargetIdentity
  }
  if ($null -ne $ReleaseVersion -and $ReleaseVersion -ne '') {
    $record.newVersion = $ReleaseVersion
    $record.newChannel = $ReleaseChannel
    $record.sourceSha = $SourceSha
  }
  return $record
}

function Invoke-TestAbort([string]$point) {
  if ([Environment]::GetEnvironmentVariable('SKYLIGHT_TEST_INSTALL_ABORT_AT') -eq $point) {
    [Environment]::Exit(97)
  }
  if ([Environment]::GetEnvironmentVariable('SKYLIGHT_TEST_INSTALL_PAUSE_AT') -eq $point) {
    $rawMs = [Environment]::GetEnvironmentVariable('SKYLIGHT_TEST_INSTALL_PAUSE_MS')
    $ms = 0
    if ($null -ne $rawMs) { [void][int]::TryParse($rawMs, [ref]$ms) }
    if ($ms -gt 0 -and $ms -le 30000) {
      Start-Sleep -Milliseconds $ms
    }
  }
}

if (-not (Test-Path -LiteralPath $payload -PathType Container)) {
  throw "package payload is missing: $payload"
}
if (-not (Test-Path -LiteralPath (Join-Path $payload $exeName) -PathType Leaf)) {
  throw "payload executable is missing: $(Join-Path $payload $exeName)"
}
Ensure-FsHelper
$targetFull = Normalize-Dir $Target
$packageFull = Normalize-Dir $packageRoot
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
$transactionFull = ''
if (-not [string]::IsNullOrWhiteSpace($Transaction)) {
  $transactionFull = Normalize-Dir $Transaction
  if ([string]::Equals($transactionFull, $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "transaction path must not be the install target: $transactionFull"
  }
  if ($transactionFull.StartsWith($targetFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "transaction path must not be inside the install target: $transactionFull"
  }
  if ($transactionFull.StartsWith($packageFull + '\', [StringComparison]::OrdinalIgnoreCase) -or [string]::Equals($transactionFull, $packageFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "transaction path must not be inside the package: $transactionFull"
  }
}
$releaseMetadataRequested = (-not [string]::IsNullOrWhiteSpace($ReleaseVersion)) -or (-not [string]::IsNullOrWhiteSpace($ReleaseChannel)) -or (-not [string]::IsNullOrWhiteSpace($SourceSha))
if ($releaseMetadataRequested) {
  if ([string]::IsNullOrWhiteSpace($ReleaseVersion) -or [string]::IsNullOrWhiteSpace($ReleaseChannel) -or [string]::IsNullOrWhiteSpace($SourceSha)) {
    throw "release metadata requires ReleaseVersion, ReleaseChannel and SourceSha together"
  }
  if ($ReleaseVersion -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$') {
    throw "release version is invalid: $ReleaseVersion"
  }
  if ($ReleaseChannel -cne 'stable' -and $ReleaseChannel -cne 'nightly') {
    throw "release channel is invalid: $ReleaseChannel"
  }
  if ($SourceSha -cnotmatch '^[0-9a-f]{40}$') {
    throw "release sourceSha is invalid: $SourceSha"
  }
}
$root = Normalize-Dir ([IO.Path]::GetPathRoot($targetFull))
if ([string]::Equals($targetFull, $root, [StringComparison]::OrdinalIgnoreCase)) { throw "refusing to install into a filesystem root: $targetFull" }
if ([string]::Equals($targetFull, $packageFull, [StringComparison]::OrdinalIgnoreCase)) {
  throw "refusing a target that is the package: $targetFull"
}
if ($packageFull.StartsWith($targetFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw "refusing a target that contains the package: $targetFull"
}
if ($targetFull.StartsWith($packageFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw "refusing a target inside the package: $targetFull"
}
$parentRaw = [IO.Path]::GetDirectoryName($targetFull)
if ([string]::IsNullOrEmpty($parentRaw)) { throw "install target has no parent directory: $targetFull" }
$parentFull = Normalize-Dir $parentRaw
$targetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
$targetExists = ($targetAttrs -ge 0)
if ($targetExists) {
  Assert-NoReparseAncestors $targetFull 'install target'
  Assert-Container $targetFull 'install target'
  Assert-NoReparseAncestors $parentFull 'install target parent'
  Assert-Container $parentFull 'install target parent'
} else {
  [void](Ensure-DirectoryChainExclusive $parentFull 'install target parent')
  Assert-NoReparseAncestors $parentFull 'install target parent'
  Assert-Container $parentFull 'install target parent'
}
$parentIdentityBefore = [SkylightFs]::GetIdentityNoFollow($parentFull)
$installParentGuard = [SkylightFs]::OpenDirectoryGuard($parentFull)
if (-not [string]::Equals($installParentGuard.Identity, $parentIdentityBefore, [StringComparison]::OrdinalIgnoreCase)) {
  $installParentGuard.Close()
  throw "install target parent identity changed during validation: $parentFull"
}

$installId = [guid]::NewGuid().ToString('N')
$transactionCreatedAt = (Get-Date).ToString('o')
$oldInstallId = ''
$oldVersion = ''
if ($targetExists) {
  $oldManifestPath = Join-Path $targetFull $manifestName
  if ([SkylightFs]::TryGetAttributes($oldManifestPath) -ge 0) {
    try {
      $oldManifestRaw = [SkylightFs]::ReadAllTextNoFollow($oldManifestPath)
      $oldManifest = $oldManifestRaw | ConvertFrom-Json
      if ($null -ne $oldManifest -and $null -ne $oldManifest.PSObject.Properties['installId']) {
        $oldInstallId = [string]$oldManifest.installId
      }
    } catch {
    }
  }
  $oldVersionPath = Join-Path $targetFull 'VERSION'
  if ([SkylightFs]::TryGetAttributes($oldVersionPath) -ge 0) {
    try {
      $oldVersionLine = Get-Content -LiteralPath $oldVersionPath -Encoding UTF8 | Where-Object { $_ -like 'version=*' } | Select-Object -First 1
      if (-not [string]::IsNullOrWhiteSpace($oldVersionLine)) { $oldVersion = $oldVersionLine.Substring('version='.Length).Trim() }
    } catch {
    }
  }
}

$backup = $null
$backupTreePath = $null
$backupMarkerPath = $null
$backupContainerIdentity = $null
$targetIdentity = $null
$skipBackupCleanup = $false
$transactionWritten = $false
if ($targetExists) {
  $targetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
  $items = @([IO.Directory]::EnumerateFileSystemEntries($targetFull))
  if ($items.Count -gt 0) {
    if (-not $Force) {
      throw "target is not empty; refusing to overwrite an existing installation: $targetFull (use -Force to back up and replace it)"
    }
    # Preflight the reserved marker name and every operation-path ancestor before any mutation.
    Assert-ReservedBackupMarkerAbsent $targetFull
    Assert-NoReparseAncestors $parentFull 'install target parent'
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $targetLeaf = Split-Path -Leaf $targetFull
    $backup = Join-Path $parentFull ("$targetLeaf.rune-backup-$stamp-$($installId.Substring(0, 8))")
    if ([SkylightFs]::TryGetAttributes($backup) -ge 0) {
      throw "backup path already exists: $backup"
    }
    $backupTreePath = Join-Path $backup $backupTreeName
    $backupMarkerPath = Join-Path $backup $backupMarkerName

    [SkylightFs]::CreateDirectoryExclusive($backup)
    $containerGuard = $null
    $treeMoved = $false
    $markerCreated = $false
    try {
      $containerGuard = [SkylightFs]::OpenDirectoryGuard($backup)
      $backupContainerIdentity = $containerGuard.Identity
      $pathIdentity = [SkylightFs]::GetIdentityNoFollow($backup)
      if (-not [string]::Equals($pathIdentity, $backupContainerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "backup container changed immediately after creation: $backup"
      }
      if (@([IO.Directory]::EnumerateFileSystemEntries($backup)).Count -ne 0) {
        throw "backup container is not empty: $backup"
      }
      if ($transactionFull -ne '') {
        Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'prepared')
        $transactionWritten = $true
      }
      $movedIdentity = [SkylightFs]::MoveDirectoryVerified($targetFull, $backupTreePath, $targetIdentity)
      $treeMoved = $true
      if ($transactionFull -ne '') {
        Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'tree-moved')
      }
      if (-not [string]::Equals($movedIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "moved old tree identity does not match validated target: $backupTreePath"
      }
      if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
        throw "install target path was recreated after moving the old tree: $targetFull"
      }
      $backupMarker = [ordered]@{
        schemaVersion = $backupMarkerSchema
        product = 'Skylight'
        installId = $installId
        target = $targetFull
        createdAt = (Get-Date).ToString('o')
        sourcePackage = $packageFull
      }
      $markerJson = $backupMarker | ConvertTo-Json -Depth 4
      $markerBytes = $utf8.GetBytes($markerJson)
      if ([SkylightFs]::TryGetAttributes($backupMarkerPath) -ge 0) {
        throw "backup marker path already exists: $backupMarkerPath"
      }
      $markerStream = $null
      try {
        $markerStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
          $backupMarkerPath,
          [IO.FileMode]::CreateNew,
          [IO.FileAccess]::Write,
          [IO.FileShare]::None
        )
        $markerCreated = $true
        $offset = 0
        while ($offset -lt $markerBytes.Length) {
          $chunk = [Math]::Min(4096, $markerBytes.Length - $offset)
          $markerStream.Write($markerBytes, $offset, $chunk)
          $offset += $chunk
        }
        $markerStream.Flush($true)
      } finally {
        if ($null -ne $markerStream) { $markerStream.Dispose() }
      }
      Assert-BackupContainerLayout $backup
      Assert-BackupOwnership $backup $targetFull $installId
      $afterIdentity = [SkylightFs]::GetIdentityNoFollow($backup)
      if (-not [string]::Equals($afterIdentity, $backupContainerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "backup container changed while writing its marker: $backup"
      }
      if ($transactionFull -ne '') {
        Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'backup-ready')
      }
      Invoke-TestAbort 'backup-ready'
    } catch {
      $backupError = $_
      try {
        if ($treeMoved) {
          if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
            throw "cannot restore old tree because target path already exists: $targetFull"
          }
          $restoredIdentity = [SkylightFs]::MoveDirectoryVerified($backupTreePath, $targetFull, $targetIdentity)
          if (-not [string]::Equals($restoredIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
            throw "restored old tree identity mismatch: $targetFull"
          }
          $treeMoved = $false
        }
        if ($markerCreated) {
          $markerAttrs = [SkylightFs]::TryGetAttributes($backupMarkerPath)
          if ($markerAttrs -ge 0) {
            Assert-RegularFile $backupMarkerPath 'backup marker'
            [IO.File]::Delete($backupMarkerPath)
          }
        }
        if ($null -ne $containerGuard) { $containerGuard.Close(); $containerGuard = $null }
        if ([SkylightFs]::TryGetAttributes($backup) -ge 0) {
          [SkylightFs]::DeleteEmptyDirectory($backup)
        }
        if ($transactionWritten -and $transactionFull -ne '') {
          $txAttrs = [SkylightFs]::TryGetAttributes($transactionFull)
          if ($txAttrs -ge 0) { [IO.File]::Delete($transactionFull) }
          $transactionWritten = $false
        }
      } catch {
        $cleanupError = $_
        if ($null -ne $containerGuard) { $containerGuard.Close(); $containerGuard = $null }
        if ($treeMoved) {
          $skipBackupCleanup = $true
          throw "backup creation failed: $($backupError.Exception.Message); restoring old tree also failed: $($cleanupError.Exception.Message); complete backup preserved at $backup"
        }
        throw "backup creation failed: $($backupError.Exception.Message); cleanup failed: $($cleanupError.Exception.Message); backup container kept at $backup"
      } finally {
        if ($null -ne $containerGuard) { $containerGuard.Close() }
      }
      throw "backup creation failed: $($backupError.Exception.Message); old tree restored and backup container cleaned"
    } finally {
      if ($null -ne $containerGuard) { $containerGuard.Close() }
    }
  }
}

$createdShortcuts = @()
$installCompleted = $false
$installTargetIdentity = $null
$targetCreatedByInstall = $false
try {
  $targetNowAttrs = [SkylightFs]::TryGetAttributes($targetFull)
  if ($null -ne $backup) {
    if ($targetNowAttrs -ge 0) {
      throw "install target path was recreated after the previous version was moved aside: $targetFull"
    }
    [SkylightFs]::CreateDirectoryExclusive($targetFull)
    $installTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    $targetCreatedByInstall = $true
    if ($transactionFull -ne '') {
      Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'target-created' $installTargetIdentity)
    }
    Invoke-TestAbort 'target-created'
  } elseif ($targetExists) {
    if ($targetNowAttrs -lt 0) { throw "install target disappeared before installation: $targetFull" }
    $currentTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    if (-not [string]::Equals($currentTargetIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "install target changed before installation: $targetFull"
    }
    $installTargetIdentity = $targetIdentity
    $targetCreatedByInstall = $false
  } else {
    if ($targetNowAttrs -ge 0) { throw "install target path appeared before installation: $targetFull" }
    [SkylightFs]::CreateDirectoryExclusive($targetFull)
    $installTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    $targetCreatedByInstall = $true
  }
  Assert-NoReparseAncestors $targetFull 'install target'
  Assert-Container $targetFull 'install target'
  Assert-InstallTargetIdentity $targetFull $installTargetIdentity

  if ($transactionFull -ne '') {
    Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'copying' $installTargetIdentity)
  }
  $copiedPayloadItems = 0
  foreach ($payloadItem in @(Get-ChildItem -LiteralPath $payload -Force)) {
    Copy-Item -LiteralPath $payloadItem.FullName -Destination $targetFull -Recurse -Force
    $copiedPayloadItems += 1
    if ($copiedPayloadItems -eq 1) {
      Invoke-TestAbort 'mid-copy'
    }
  }
  Assert-InstallTargetIdentity $targetFull $installTargetIdentity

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
      $dirFull = [IO.Path]::GetFullPath($dir).TrimEnd([char[]]@('\', '/'))
      Assert-NoReparseAncestors $dirFull 'shortcut directory' -AllowMissingFinal
      if ([SkylightFs]::TryGetAttributes($dirFull) -lt 0) {
        New-Item -ItemType Directory -Path $dirFull -Force | Out-Null
      }
      Assert-Container $dirFull 'shortcut directory'
      $lnkPath = [IO.Path]::GetFullPath((Join-Path $dirFull ($appName + '.lnk')))
      if ($shortcutPaths -contains $lnkPath) { continue }
      $lnkAttrs = [SkylightFs]::TryGetAttributes($lnkPath)
      if ($lnkAttrs -ge 0 -and (Test-EntryReparse $lnkAttrs)) {
        throw "shortcut target must not be a reparse point: $lnkPath"
      }
      $iconPath = Join-Path $targetFull 'icon\icon.ico'
      if (-not (Test-Path -LiteralPath $iconPath)) { $iconPath = '' }
      [SkylightShortcut]::Create($lnkPath, $exePath, $targetFull, 'Skylight', $iconPath, 0)
      Assert-RegularFile $lnkPath 'created shortcut'
      $createdShortcuts += $lnkPath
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
  if ([SkylightFs]::TryGetAttributes($versionFile) -ge 0) {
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
  Assert-InstallTargetIdentity $targetFull $installTargetIdentity
  $manifestPath = Join-Path $targetFull $manifestName
  $manifestAttrs = [SkylightFs]::TryGetAttributes($manifestPath)
  if ($manifestAttrs -ge 0) {
    Assert-RegularFile $manifestPath 'install manifest'
  }
  if ($releaseMetadataRequested) {
    $releaseMetadataPath = Join-Path $targetFull 'update-release.json'
    $releaseMetadataAttrs = [SkylightFs]::TryGetAttributes($releaseMetadataPath)
    if ($releaseMetadataAttrs -ge 0) { Assert-RegularFile $releaseMetadataPath 'release metadata' }
    $releaseMetadata = [ordered]@{
      schemaVersion = 1
      product = 'Skylight'
      installId = $installId
      version = $ReleaseVersion
      channel = $ReleaseChannel
      sourceSha = $SourceSha
      installedAt = (Get-Date).ToString('o')
    }
    $releaseBytes = $utf8.GetBytes(($releaseMetadata | ConvertTo-Json -Depth 6))
    $releaseStream = $null
    try {
      $releaseStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
        $releaseMetadataPath,
        [IO.FileMode]::Create,
        [IO.FileAccess]::Write,
        [IO.FileShare]::None
      )
      $releaseStream.Write($releaseBytes, 0, $releaseBytes.Length)
      $releaseStream.Flush($true)
    } finally {
      if ($null -ne $releaseStream) { $releaseStream.Dispose() }
    }
    Assert-InstallTargetIdentity $targetFull $installTargetIdentity
  }
  $manifestStream = $null
  try {
    $manifestBytes = $utf8.GetBytes(($manifest | ConvertTo-Json -Depth 8))
    $manifestStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
      $manifestPath,
      [IO.FileMode]::Create,
      [IO.FileAccess]::Write,
      [IO.FileShare]::None
    )
    $manifestStream.Write($manifestBytes, 0, $manifestBytes.Length)
    $manifestStream.Flush($true)
  } finally {
    if ($null -ne $manifestStream) { $manifestStream.Dispose() }
  }
  Assert-InstallTargetIdentity $targetFull $installTargetIdentity
  $installCompleted = $true
  if ($transactionFull -ne '') {
    Write-UpdateTransactionRecord $transactionFull (New-UpdateTransactionRecord 'installed' $installTargetIdentity)
  }
} catch {
  $installError = $_
  foreach ($lnk in @($createdShortcuts)) {
    try {
      $lnkAttrs = [SkylightFs]::TryGetAttributes($lnk)
      if ($lnkAttrs -ge 0) {
        Assert-RegularFile $lnk 'created shortcut'
        [IO.File]::Delete($lnk)
      }
    } catch {
    }
  }
  if ($null -ne $backup -and -not $skipBackupCleanup) {
    $cleanupFailure = $null
    $targetPreserved = $false
    try {
      $newTargetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
      if ($newTargetAttrs -ge 0) {
        if ($targetCreatedByInstall -and $null -ne $installTargetIdentity) {
          $currentTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
          if ([string]::Equals($currentTargetIdentity, $installTargetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
            Assert-NoReparseAncestors $targetFull 'failed install target'
            Assert-NoReparseTree $targetFull 'failed install target'
            Remove-Item -LiteralPath $targetFull -Recurse -Force
          } else {
            $targetPreserved = $true
          }
        } else {
          $targetPreserved = $true
        }
      }
      if (-not $targetPreserved) {
        if ([SkylightFs]::TryGetAttributes($backupTreePath) -ge 0) {
          $restoredIdentity = [SkylightFs]::MoveDirectoryVerified($backupTreePath, $targetFull, $targetIdentity)
          if (-not [string]::Equals($restoredIdentity, $targetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
            throw "restored old tree identity mismatch: $targetFull"
          }
        }
        $containerGuard = $null
        try {
          $containerGuard = [SkylightFs]::OpenDirectoryGuard($backup)
          if (-not [string]::Equals($containerGuard.Identity, $backupContainerIdentity, [StringComparison]::OrdinalIgnoreCase)) {
            throw "backup container identity changed before cleanup: $backup"
          }
          $markerAttrs = [SkylightFs]::TryGetAttributes($backupMarkerPath)
          if ($markerAttrs -ge 0) {
            Assert-RegularFile $backupMarkerPath 'backup marker'
            [IO.File]::Delete($backupMarkerPath)
          }
        } finally {
          if ($null -ne $containerGuard) { $containerGuard.Close() }
        }
        if ([SkylightFs]::TryGetAttributes($backup) -ge 0) {
          [SkylightFs]::DeleteEmptyDirectory($backup)
        }
        if ($transactionWritten -and $transactionFull -ne '') {
          $txAttrs = [SkylightFs]::TryGetAttributes($transactionFull)
          if ($txAttrs -ge 0) { [IO.File]::Delete($transactionFull) }
          $transactionWritten = $false
        }
      }
    } catch {
      $cleanupFailure = $_
    }
    if ($targetPreserved) {
      throw "install failed: $($installError.Exception.Message); install target was replaced or created by another process; replacement target preserved at $targetFull and complete backup preserved at $backup"
    }
    if ($null -ne $cleanupFailure) {
      throw "install failed: $($installError.Exception.Message); restoring previous install also failed: $($cleanupFailure.Exception.Message); complete backup preserved at $backup"
    }
    throw "install failed: $($installError.Exception.Message); previous install restored to $targetFull"
  }
  if ($transactionWritten -and $transactionFull -ne '') {
    $txAttrs = [SkylightFs]::TryGetAttributes($transactionFull)
    if ($txAttrs -ge 0) { [IO.File]::Delete($transactionFull) }
    $transactionWritten = $false
  }
  if ($targetCreatedByInstall -and $null -ne $installTargetIdentity) {
    try {
      $newTargetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
      if ($newTargetAttrs -ge 0) {
        $currentTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
        if ([string]::Equals($currentTargetIdentity, $installTargetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
          Assert-NoReparseAncestors $targetFull 'failed install target'
          Assert-NoReparseTree $targetFull 'failed install target'
          Remove-Item -LiteralPath $targetFull -Recurse -Force
        }
      }
    } catch {
    }
  }
  throw $installError
}

if (-not $installCompleted) {
  throw "install did not complete: $targetFull"
}
if ($null -ne $installParentGuard) { $installParentGuard.Close(); $installParentGuard = $null }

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
