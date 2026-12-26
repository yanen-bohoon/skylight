param(
  [Parameter(Mandatory = $true)][string]$Target,
  [string]$DesktopShortcutDir = '',
  [string]$StartMenuShortcutDir = '',
  [switch]$NoShortcuts,
  [switch]$Force,
  [switch]$Backup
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
$commitMarkerName = '.skylight-install-committed.json'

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
  const int FileDispositionInformationEx = 4;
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

  public static void DeleteEmptyDirectory(string path) {
    try {
      Directory.Delete(path, false);
    } catch (Exception ex) {
      throw new IOException("cannot remove empty backup container: " + path, ex);
    }
  }

  static string ComputeSha256Handle(SafeFileHandle handle) {
    using (var sha = System.Security.Cryptography.SHA256.Create()) {
      using (var stream = new FileStream(handle, FileAccess.Read, 8192, false)) {
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0) {
          sha.TransformBlock(buffer, 0, read, null, 0);
        }
        sha.TransformFinalBlock(new byte[0], 0, 0);
        return BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
      }
    }
  }

  public static string InspectFileNoFollow(string path) {
    using (SafeFileHandle handle = OpenNoFollow(path, GENERIC_READ | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)) {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0 || tag != 0) throw new IOException("file is a reparse point: " + path);
      if ((attrs & 0x10) != 0) throw new IOException("path is not a file: " + path);
      string hash = ComputeSha256Handle(handle);
      return identity + "\t" + hash;
    }
  }

  public static string CaptureVerifiedTree(string root, string expectedIdentity) {
    var chain = new System.Collections.Generic.List<SafeFileHandle>();
    try {
      SafeFileHandle rootHandle = OpenNoFollow(root, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE);
      chain.Add(rootHandle);
      uint attrs, tag;
      string identity;
      ReadInfo(rootHandle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0 || tag != 0) throw new IOException("transaction tree root is a reparse point: " + root);
      if ((attrs & 0x10) == 0) throw new IOException("transaction tree root is not a directory: " + root);
      if (!String.IsNullOrEmpty(expectedIdentity) && !String.Equals(identity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("transaction tree root identity mismatch: " + root);
      }
      var sb = new StringBuilder();
      sb.Append("ROOT\t").Append(identity).Append('\n');
      CaptureVerifiedChildren(rootHandle, root, "", sb);
      return sb.ToString();
    } finally {
      for (int i = chain.Count - 1; i >= 0; i--) chain[i].Dispose();
    }
  }

  static void CaptureVerifiedChildren(SafeFileHandle parentHandle, string parentPath, string prefix, StringBuilder sb) {
    foreach (string path in Directory.EnumerateFileSystemEntries(parentPath)) {
      using (SafeFileHandle handle = OpenNoFollow(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
        uint attrs, tag;
        string identity;
        ReadInfo(handle, out attrs, out tag, out identity);
        bool isLink = ((attrs & 0x400) != 0) || (tag != 0);
        bool isDir = (attrs & 0x10) != 0;
        string name = Path.GetFileName(path);
        string rel = (prefix.Length == 0) ? name : (prefix + "\\" + name);
        if (isLink) {
          sb.Append(rel).Append("\tL\t").Append(identity).Append('\n');
        } else if (isDir) {
          sb.Append(rel).Append("\tD\t").Append(identity).Append('\n');
          CaptureVerifiedChildren(handle, path, rel, sb);
        } else {
          string fileHash;
          using (SafeFileHandle readHandle = OpenNoFollow(path, GENERIC_READ | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)) {
            uint rattrs, rtag;
            string ridentity;
            ReadInfo(readHandle, out rattrs, out rtag, out ridentity);
            if ((rattrs & 0x400) != 0 || rtag != 0 || (rattrs & 0x10) != 0 || !String.Equals(ridentity, identity, StringComparison.OrdinalIgnoreCase)) {
              throw new IOException("file changed while capturing trusted inventory: " + path);
            }
            fileHash = ComputeSha256Handle(readHandle);
          }
          sb.Append(rel).Append("\tF\t").Append(identity).Append('\t').Append(fileHash).Append('\n');
        }
      }
    }
  }

  static void ParseSnapshot(string root, string rootIdentity, string snapshot,
      System.Collections.Generic.Dictionary<string, string> expectedType,
      System.Collections.Generic.Dictionary<string, string> expectedIdentity,
      System.Collections.Generic.Dictionary<string, string> expectedHash) {
    string[] lines = snapshot.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
    if (lines.Length == 0) throw new IOException("trusted inventory is empty");
    string[] rootParts = lines[0].TrimEnd('\r').Split('\t');
    if (rootParts.Length != 2 || rootParts[0] != "ROOT"
        || !String.Equals(rootParts[1], rootIdentity, StringComparison.OrdinalIgnoreCase)) {
      throw new IOException("trusted inventory does not match verified root: " + root);
    }
    for (int i = 1; i < lines.Length; i++) {
      string[] parts = lines[i].TrimEnd('\r').Split('\t');
      if (parts.Length < 3 || parts[0].Length == 0 || parts[0].IndexOf("..") >= 0 || parts[0].IndexOf(':') >= 0
          || parts[0].StartsWith("\\") || parts[0].StartsWith("/")) {
        throw new IOException("trusted inventory is malformed");
      }
      string type = parts[1];
      if (type != "D" && type != "F" && type != "L") throw new IOException("trusted inventory has unknown type");
      if (type == "F") {
        if (parts.Length != 4 || parts[3].Length != 64) throw new IOException("trusted inventory file entry has no content hash: " + parts[0]);
      } else if (parts.Length != 3) {
        throw new IOException("trusted inventory directory/link entry is malformed: " + parts[0]);
      }
      if (expectedType.ContainsKey(parts[0])) throw new IOException("trusted inventory has duplicate entry: " + parts[0]);
      expectedType.Add(parts[0], type);
      expectedIdentity.Add(parts[0], parts[2]);
      expectedHash.Add(parts[0], type == "F" ? parts[3] : "");
    }
  }

  static bool IsDirectChild(string rel, string prefix) {
    if (prefix.Length == 0) return rel.IndexOf('\\') < 0;
    if (!rel.StartsWith(prefix + "\\", StringComparison.OrdinalIgnoreCase)) return false;
    return rel.IndexOf('\\', prefix.Length + 1) < 0;
  }

  static void VerifyFileHash(SafeFileHandle deleteHandle, string path, string identity, string expectedHash) {
    using (SafeFileHandle readHandle = OpenNoFollow(path, GENERIC_READ | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)) {
      uint attrs, tag;
      string readIdentity;
      ReadInfo(readHandle, out attrs, out tag, out readIdentity);
      if ((attrs & 0x400) != 0 || tag != 0 || (attrs & 0x10) != 0
          || !String.Equals(readIdentity, identity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("file changed before verified cleanup: " + path);
      }
      string actualHash = ComputeSha256Handle(readHandle);
      if (!String.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("file content changed before verified cleanup: " + path);
      }
    }
  }

  public static void VerifyVerifiedTree(string root, string expectedIdentity, string snapshot) {
    var chain = new System.Collections.Generic.List<SafeFileHandle>();
    var expectedType = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    var snapshotIdentity = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    var expectedHash = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    try {
      SafeFileHandle rootHandle = OpenNoFollow(root, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE);
      chain.Add(rootHandle);
      uint rootAttrs, rootTag;
      string rootIdentity;
      ReadInfo(rootHandle, out rootAttrs, out rootTag, out rootIdentity);
      if ((rootAttrs & 0x400) != 0 || rootTag != 0) throw new IOException("verified tree root is a reparse point: " + root);
      if ((rootAttrs & 0x10) == 0) throw new IOException("verified tree root is not a directory: " + root);
      if (!String.IsNullOrEmpty(expectedIdentity)
          && !String.Equals(rootIdentity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("verified tree root identity changed: " + root);
      }
      ParseSnapshot(root, rootIdentity, snapshot, expectedType, snapshotIdentity, expectedHash);
      VerifyVerifiedChildren(rootHandle, root, "", expectedType, snapshotIdentity, expectedHash);
    } finally {
      for (int i = chain.Count - 1; i >= 0; i--) chain[i].Dispose();
    }
  }

  static void VerifyVerifiedChildren(
      SafeFileHandle parentHandle, string parentPath, string prefix,
      System.Collections.Generic.Dictionary<string, string> expectedType,
      System.Collections.Generic.Dictionary<string, string> expectedIdentity,
      System.Collections.Generic.Dictionary<string, string> expectedHash) {
    var actualNames = new System.Collections.Generic.List<string>();
    foreach (string entry in Directory.EnumerateFileSystemEntries(parentPath)) {
      actualNames.Add(Path.GetFileName(entry));
    }
    var expectedNames = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (string rel in expectedType.Keys) {
      if (IsDirectChild(rel, prefix)) expectedNames.Add(rel.Substring(prefix.Length == 0 ? 0 : prefix.Length + 1));
    }
    if (actualNames.Count != expectedNames.Count) {
      throw new IOException("verified tree contents changed before switch: " + parentPath);
    }
    foreach (string name in actualNames) {
      if (!expectedNames.Contains(name)) {
        throw new IOException("unexpected entry appeared in verified tree: " + parentPath + "\\" + name);
      }
      string path = Path.Combine(parentPath, name);
      using (SafeFileHandle handle = OpenNoFollow(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
        uint attrs, tag;
        string identity;
        ReadInfo(handle, out attrs, out tag, out identity);
        bool isLink = ((attrs & 0x400) != 0) || (tag != 0);
        bool isDir = (attrs & 0x10) != 0;
        string actualType = isLink ? "L" : (isDir ? "D" : "F");
        string rel = (prefix.Length == 0) ? name : (prefix + "\\" + name);
        string wantType, wantIdentity, wantHash;
        if (!expectedType.TryGetValue(rel, out wantType) || !expectedIdentity.TryGetValue(rel, out wantIdentity) || !expectedHash.TryGetValue(rel, out wantHash)) {
          throw new IOException("entry is not part of verified inventory: " + path);
        }
        if (!String.Equals(actualType, wantType, StringComparison.OrdinalIgnoreCase)
            || !String.Equals(identity, wantIdentity, StringComparison.OrdinalIgnoreCase)) {
          throw new IOException("verified tree entry identity or type changed: " + path);
        }
        if (actualType == "L") {
          // Pre-switch verification may match an unchanged reparse point already in the old tree;
          // cleanup still refuses reparse entries and preserves the transaction.
          if (wantType != "L") throw new IOException("verified tree contains an unexpected reparse point: " + path);
          continue;
        }
        if (actualType == "D") {
          VerifyVerifiedChildren(handle, path, rel, expectedType, expectedIdentity, expectedHash);
        } else {
          VerifyFileHash(handle, path, identity, wantHash);
        }
      }
    }
  }

  public static void DeleteEmptyVerifiedDirectory(string path, string expectedIdentity) {
    using (SafeFileHandle handle = OpenNoFollow(path, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0 || tag != 0) throw new IOException("directory is a reparse point: " + path);
      if ((attrs & 0x10) == 0) throw new IOException("path is not a directory: " + path);
      if (!String.IsNullOrEmpty(expectedIdentity) && !String.Equals(identity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("directory identity changed before removal: " + path);
      }
      foreach (string entry in Directory.EnumerateFileSystemEntries(path)) {
        throw new IOException("directory is not empty; refusing removal: " + path + " (" + Path.GetFileName(entry) + ")");
      }
      DeleteVerifiedHandle(handle, path);
    }
  }

  public static void DeleteVerifiedOwnedFile(string path, string expectedIdentity, string expectedHash) {
    using (SafeFileHandle handle = OpenNoFollow(path, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
      uint attrs, tag;
      string identity;
      ReadInfo(handle, out attrs, out tag, out identity);
      if ((attrs & 0x400) != 0 || tag != 0) throw new IOException("owned file is a reparse point: " + path);
      if ((attrs & 0x10) != 0) throw new IOException("owned path is not a file: " + path);
      if (!String.IsNullOrEmpty(expectedIdentity) && !String.Equals(identity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("owned file identity changed: " + path);
      }
      VerifyFileHash(handle, path, identity, expectedHash);
      DeleteVerifiedHandle(handle, path);
    }
  }

  public static void DeleteVerifiedTree(string root, string expectedIdentity, string snapshot) {
    var chain = new System.Collections.Generic.List<SafeFileHandle>();
    var expectedType = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    var snapshotIdentity = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    var expectedHash = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    try {
      SafeFileHandle rootHandle = OpenNoFollow(root, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE);
      chain.Add(rootHandle);
      uint rootAttrs, rootTag;
      string rootIdentity;
      ReadInfo(rootHandle, out rootAttrs, out rootTag, out rootIdentity);
      if ((rootAttrs & 0x400) != 0 || rootTag != 0) throw new IOException("transaction root is a reparse point: " + root);
      if ((rootAttrs & 0x10) == 0) throw new IOException("transaction root is not a directory: " + root);
      if (!String.IsNullOrEmpty(expectedIdentity)
          && !String.Equals(rootIdentity, expectedIdentity, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("transaction root identity changed before cleanup: " + root);
      }
      ParseSnapshot(root, rootIdentity, snapshot, expectedType, snapshotIdentity, expectedHash);
      DeleteVerifiedChildren(rootHandle, root, "", expectedType, snapshotIdentity, expectedHash);
      DeleteVerifiedHandle(rootHandle, root);
    } finally {
      for (int i = chain.Count - 1; i >= 0; i--) chain[i].Dispose();
    }
  }

  static void DeleteVerifiedHandle(SafeFileHandle handle, string path) {
    IntPtr buffer = Marshal.AllocHGlobal(8);
    try {
      Marshal.WriteInt32(buffer, 0, 1);
      if (!SetFileInformationByHandle(handle, FileDispositionInformationEx, buffer, 4)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot delete verified entry: " + path);
      }
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }

  static void DeleteVerifiedChildren(
      SafeFileHandle parentHandle, string parentPath, string prefix,
      System.Collections.Generic.Dictionary<string, string> expectedType,
      System.Collections.Generic.Dictionary<string, string> expectedIdentity,
      System.Collections.Generic.Dictionary<string, string> expectedHash) {
    var actualNames = new System.Collections.Generic.List<string>();
    foreach (string entry in Directory.EnumerateFileSystemEntries(parentPath)) {
      actualNames.Add(Path.GetFileName(entry));
    }
    var expectedNames = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (string rel in expectedType.Keys) {
      if (IsDirectChild(rel, prefix)) expectedNames.Add(rel.Substring(prefix.Length == 0 ? 0 : prefix.Length + 1));
    }
    if (actualNames.Count != expectedNames.Count) {
      throw new IOException("verified tree contents changed before cleanup: " + parentPath);
    }
    foreach (string name in actualNames) {
      if (!expectedNames.Contains(name)) {
        throw new IOException("unexpected entry appeared in verified tree: " + parentPath + "\\" + name);
      }
      string path = Path.Combine(parentPath, name);
      using (SafeFileHandle handle = OpenNoFollow(path, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE)) {
        uint attrs, tag;
        string identity;
        ReadInfo(handle, out attrs, out tag, out identity);
        bool isLink = ((attrs & 0x400) != 0) || (tag != 0);
        bool isDir = (attrs & 0x10) != 0;
        string actualType = isLink ? "L" : (isDir ? "D" : "F");
        string rel = (prefix.Length == 0) ? name : (prefix + "\\" + name);
        string wantType, wantIdentity, wantHash;
        if (!expectedType.TryGetValue(rel, out wantType) || !expectedIdentity.TryGetValue(rel, out wantIdentity) || !expectedHash.TryGetValue(rel, out wantHash)) {
          throw new IOException("entry is not part of verified cleanup inventory: " + path);
        }
        if (!String.Equals(actualType, wantType, StringComparison.OrdinalIgnoreCase)
            || !String.Equals(identity, wantIdentity, StringComparison.OrdinalIgnoreCase)) {
          throw new IOException("verified entry identity or type changed before cleanup: " + path);
        }
        if (actualType == "L") {
          throw new IOException("verified tree contains a reparse point; refusing cleanup: " + path);
        }
        if (actualType == "D") {
          DeleteVerifiedChildren(handle, path, rel, expectedType, expectedIdentity, expectedHash);
          DeleteVerifiedHandle(handle, path);
        } else {
          VerifyFileHash(handle, path, identity, wantHash);
          DeleteVerifiedHandle(handle, path);
        }
      }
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

$installStateSchema = 1
$stagingPrefix = '.rune-staging-'
$transactionPrefix = '.rune-transaction-'

function Get-TargetKey([string]$targetFull) {
  $normalized = (Normalize-Dir $targetFull).ToLowerInvariant()
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($normalized))
  } finally {
    $sha.Dispose()
  }
  return (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}

function Acquire-TargetInstallLock([string]$targetFull) {
  $key = Get-TargetKey $targetFull
  $lockDir = Join-Path ([IO.Path]::GetTempPath()) 'skylight-install-locks'
  [void][IO.Directory]::CreateDirectory($lockDir)
  $lockPath = Join-Path $lockDir ($key + '.lock')
  try {
    $stream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
      $lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose
    )
  } catch {
    throw "another install operation is in progress for $targetFull (lock: $lockPath)"
  }
  return $stream
}

function Get-InstallStatePath([string]$parentFull, [string]$targetFull) {
  return Join-Path $parentFull ('.skylight-install-state-' + (Get-TargetKey $targetFull) + '.json')
}

function Write-InstallStateFile([string]$statePath, $state) {
  $bytes = $utf8.GetBytes(($state | ConvertTo-Json -Depth 10))
  $stream = $null
  try {
    $stream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
      $statePath, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None
    )
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
  }
}

function Read-InstallStateFile([string]$statePath) {
  Assert-RegularFile $statePath 'install state'
  try {
    return ([SkylightFs]::ReadAllTextNoFollow($statePath) | ConvertFrom-Json)
  } catch {
    throw "install state is invalid or unreadable: $statePath"
  }
}

function Remove-InstallStateFile([string]$statePath) {
  if ([string]::IsNullOrEmpty($statePath)) { return }
  if ([SkylightFs]::TryGetAttributes($statePath) -lt 0) { return }
  Assert-RegularFile $statePath 'install state'
  [IO.File]::Delete($statePath)
}

function Normalize-StateLedger($raw) {
  $list = @()
  foreach ($item in @($raw)) {
    if ($null -ne $item -and -not [string]::IsNullOrEmpty([string]$item.rel)) { $list += $item }
  }
  return $list
}

function New-SnapshotText([string]$rootIdentity, $ledgerEntries) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append("ROOT`t").Append($rootIdentity).Append("`n")
  foreach ($entry in (Normalize-StateLedger $ledgerEntries)) {
    $type = [string]$entry.type
    if ($type -eq 'F') {
      [void]$sb.Append([string]$entry.rel).Append("`tF`t").Append([string]$entry.identity).Append("`t").Append([string]$entry.sha256).Append("`n")
    } else {
      [void]$sb.Append([string]$entry.rel).Append("`t").Append($type).Append("`t").Append([string]$entry.identity).Append("`n")
    }
  }
  return $sb.ToString()
}

function Write-InstallCommitMarker([string]$targetFull, [string]$installId) {
  $markerPath = Join-Path $targetFull $commitMarkerName
  $timestamp = (Get-Date).ToString('o')
  $payload = '{"schemaVersion":1,"installId":"' + $installId + '","target":"' + $targetFull.Replace('\', '\\') + '","committedAt":"' + $timestamp + '"}'
  $bytes = $utf8.GetBytes($payload)
  $stream = $null
  try {
    $stream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
      $markerPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None
    )
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
  }
}

function Assert-InstallCommitMarker([string]$targetFull, [string]$installId) {
  $markerPath = Join-Path $targetFull $commitMarkerName
  Assert-RegularFile $markerPath 'install commit marker'
  $marker = [SkylightFs]::ReadAllTextNoFollow($markerPath) | ConvertFrom-Json
  if ($null -eq $marker -or $marker.schemaVersion -ne 1 -or $marker.installId -cne $installId) {
    throw "install commit marker mismatch: $markerPath"
  }
}

function Test-InstallCommitMarker([string]$targetFull, [string]$installId) {
  $markerPath = Join-Path $targetFull $commitMarkerName
  if ([SkylightFs]::TryGetAttributes($markerPath) -lt 0) { return $false }
  try {
    Assert-RegularFile $markerPath 'install commit marker'
    $marker = [SkylightFs]::ReadAllTextNoFollow($markerPath) | ConvertFrom-Json
    return ($null -ne $marker -and $marker.schemaVersion -eq 1 -and [string]::Equals([string]$marker.installId, $installId, [StringComparison]::Ordinal))
  } catch {
    return $false
  }
}

function Remove-OwnedTreeLedger([string]$rootPath, [string]$expectedRootIdentity, $ledgerEntries, [string]$label) {
  if ([SkylightFs]::TryGetAttributes($rootPath) -lt 0) { return }
  Assert-NoReparseAncestors $rootPath $label
  $snapshot = New-SnapshotText $expectedRootIdentity $ledgerEntries
  [SkylightFs]::DeleteVerifiedTree($rootPath, $expectedRootIdentity, $snapshot)
}

function Remove-OwnedShortcuts($shortcutLedger, [string]$statePath) {
  $errors = @()
  foreach ($record in @($shortcutLedger)) {
    if ($null -eq $record -or [string]::IsNullOrEmpty([string]$record.path)) { continue }
    $path = [string]$record.path
    if ([SkylightFs]::TryGetAttributes($path) -lt 0) { continue }
    try {
      Assert-NoReparseAncestors $path 'owned shortcut'
      [SkylightFs]::DeleteVerifiedOwnedFile($path, [string]$record.identity, [string]$record.sha256)
    } catch {
      $errors += "$path ($($_.Exception.Message))"
    }
  }
  if ($errors.Count -gt 0) {
    throw "owned shortcut cleanup could not be proven safe; preserved: $($errors -join '; '); recovery path: $statePath"
  }
}

function Assert-OldContainerIdentity([string]$containerDir, [string]$expectedIdentity) {
  if ([string]::IsNullOrEmpty($containerDir)) { return }
  if ([SkylightFs]::TryGetAttributes($containerDir) -lt 0) { return }
  Assert-NoReparseAncestors $containerDir 'old version container'
  Assert-Container $containerDir 'old version container'
  if ([string]::IsNullOrEmpty($expectedIdentity)) { throw "old version container identity is missing: $containerDir" }
  $guard = [SkylightFs]::OpenDirectoryGuard($containerDir)
  try {
    if (-not [string]::Equals($guard.Identity, $expectedIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "old version container identity changed: $containerDir"
    }
  } finally {
    $guard.Close()
  }
}

function Restore-PreCommitState($state, [string]$statePath, [string]$targetFull, [string]$parentFull) {
  $phase = [string]$state.phase
  $installId = [string]$state.installId
  $stageDir = [string]$state.stageDir
  $stageIdentity = [string]$state.stageIdentity
  $oldTargetIdentity = [string]$state.oldTargetIdentity
  $oldContainerDir = [string]$state.oldContainerDir
  $oldContainerIdentity = [string]$state.oldContainerIdentity
  $oldTreeIdentity = [string]$state.oldTreeIdentity
  $backupMode = [bool]$state.backupMode
  $oldTreePath = if (-not [string]::IsNullOrEmpty($oldContainerDir)) { Join-Path $oldContainerDir $backupTreeName } else { '' }
  $backupMarkerPath = if (-not [string]::IsNullOrEmpty($oldContainerDir)) { Join-Path $oldContainerDir $backupMarkerName } else { '' }
  $preserveRecovery = "old version transaction tree preserved at $oldContainerDir; recovery path: $statePath"

  $targetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
  $targetAction = 'none'
  if ($targetAttrs -ge 0) {
    Assert-NoReparseAncestors $targetFull 'pending install target'
    Assert-Container $targetFull 'pending install target'
    $currentTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    if (-not [string]::IsNullOrEmpty($oldTargetIdentity) -and [string]::Equals($currentTargetIdentity, $oldTargetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      $targetAction = 'old-intact'
    } elseif (-not [string]::IsNullOrEmpty($stageIdentity) -and [string]::Equals($currentTargetIdentity, $stageIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      $targetAction = 'new-owned'
    } else {
      throw "install target was replaced or created by another process; replacement target preserved at $targetFull; $preserveRecovery"
    }
  } else {
    if (-not [string]::IsNullOrEmpty($oldTreePath) -and [SkylightFs]::TryGetAttributes($oldTreePath) -ge 0) {
      $actualOldTreeIdentity = [SkylightFs]::GetIdentityNoFollow($oldTreePath)
      if ([string]::IsNullOrEmpty($oldTreeIdentity) -or -not [string]::Equals($actualOldTreeIdentity, $oldTreeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "old version transaction tree identity changed; preserving both sides; $preserveRecovery"
      }
      $targetAction = 'old-moved'
    } elseif (-not [string]::IsNullOrEmpty($oldTargetIdentity)) {
      throw "install target disappeared while pending state was uncommitted; preserving pending state; $preserveRecovery"
    } else {
      $targetAction = 'none'
    }
  }

  if ($targetAction -eq 'new-owned') {
    try {
      Remove-OwnedTreeLedger $targetFull $stageIdentity $state.stageLedger 'failed new install target'
    } catch {
      throw "new installation could not be proven owned for rollback; new target preserved at $targetFull; old version container preserved at $oldContainerDir; recovery path: $statePath ($($_.Exception.Message))"
    }
    if (-not [string]::IsNullOrEmpty($oldTreePath) -and [SkylightFs]::TryGetAttributes($oldTreePath) -ge 0) {
      $targetAction = 'old-moved'
    } elseif (-not [string]::IsNullOrEmpty($oldTargetIdentity)) {
      throw "old version tree is missing from the transaction container; preserving pending state; $preserveRecovery"
    } else {
      $targetAction = 'none'
    }
  }

  if ($targetAction -eq 'old-moved') {
    Assert-OldContainerIdentity $oldContainerDir $oldContainerIdentity
    if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
      throw "install target path was recreated during rollback; preserving both sides; $preserveRecovery"
    }
    $restoredIdentity = [SkylightFs]::MoveDirectoryVerified($oldTreePath, $targetFull, $oldTreeIdentity)
    if (-not [string]::Equals($restoredIdentity, $oldTreeIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "restored old tree identity mismatch: $targetFull; $preserveRecovery"
    }
  }

  if (-not [string]::IsNullOrEmpty($oldContainerDir) -and [SkylightFs]::TryGetAttributes($oldContainerDir) -ge 0) {
    Assert-OldContainerIdentity $oldContainerDir $oldContainerIdentity
    if ($backupMode -and -not [string]::IsNullOrEmpty($backupMarkerPath) -and [SkylightFs]::TryGetAttributes($backupMarkerPath) -ge 0) {
      Assert-RegularFile $backupMarkerPath 'backup marker'
      try {
        $marker = Read-BackupMarker $backupMarkerPath
        if ($null -eq $marker -or -not [string]::Equals([string]$marker.installId, $installId, [StringComparison]::OrdinalIgnoreCase)) {
          throw "backup marker installId mismatch: $backupMarkerPath"
        }
      } catch {
        throw "backup marker could not be verified for rollback; preserving container at $oldContainerDir; recovery path: $statePath ($($_.Exception.Message))"
      }
      [IO.File]::Delete($backupMarkerPath)
    }
    try {
      [SkylightFs]::DeleteEmptyVerifiedDirectory($oldContainerDir, $oldContainerIdentity)
    } catch {
      throw "old version container could not be verified empty; preserved at $oldContainerDir; recovery path: $statePath ($($_.Exception.Message))"
    }
  }

  if (-not [string]::IsNullOrEmpty($stageDir) -and [SkylightFs]::TryGetAttributes($stageDir) -ge 0) {
    try {
      Remove-OwnedTreeLedger $stageDir $stageIdentity $state.stageLedger 'owned staging directory'
    } catch {
      throw "staging directory could not be proven owned; preserved at $stageDir; recovery path: $statePath ($($_.Exception.Message))"
    }
  }

  try {
    Remove-OwnedShortcuts $state.shortcutLedger $statePath
  } catch {
    throw $_.Exception.Message
  }

  if (-not [string]::IsNullOrEmpty($statePath)) {
    Remove-InstallStateFile $statePath
  }
}

function Restore-CommittedState($state, [string]$statePath, [string]$targetFull) {
  $installId = [string]$state.installId
  $stageIdentity = [string]$state.stageIdentity
  $backupMode = [bool]$state.backupMode
  $oldContainerDir = [string]$state.oldContainerDir
  $oldContainerIdentity = [string]$state.oldContainerIdentity
  $oldTreeIdentity = [string]$state.oldTreeIdentity

  if ([SkylightFs]::TryGetAttributes($targetFull) -lt 0) {
    throw "committed install target is missing; pending state preserved; recovery path: $statePath"
  }
  Assert-NoReparseAncestors $targetFull 'committed install target'
  Assert-Container $targetFull 'committed install target'
  $actualTargetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
  if ([string]::IsNullOrEmpty($stageIdentity) -or -not [string]::Equals($actualTargetIdentity, $stageIdentity, [StringComparison]::OrdinalIgnoreCase)) {
    throw "committed install target identity cannot be verified; pending state preserved; recovery path: $statePath"
  }
  if (-not (Test-InstallCommitMarker $targetFull $installId)) {
    throw "committed install marker cannot be verified; pending state preserved; recovery path: $statePath"
  }

  if (-not [string]::IsNullOrEmpty($oldContainerDir) -and [SkylightFs]::TryGetAttributes($oldContainerDir) -ge 0) {
    if ($backupMode) {
      Assert-OldContainerIdentity $oldContainerDir $oldContainerIdentity
      try {
        Assert-BackupOwnership $oldContainerDir $targetFull $installId
      } catch {
        throw "committed install backup cannot be verified; preserved at $oldContainerDir; recovery path: $statePath ($($_.Exception.Message))"
      }
    } else {
      # Restart recovery must not authorize deletion from a disk-persisted snapshot:
      # the committed new installation stays intact and residual old tree is reported for manual recovery.
      try {
        Assert-OldContainerIdentity $oldContainerDir $oldContainerIdentity
      } catch {
        throw "committed install residual container identity cannot be verified; preserved at $oldContainerDir; recovery path: $statePath ($($_.Exception.Message))"
      }
      $warning = "install committed to $targetFull; post-commit old-tree cleanup deferred after restart: residual old tree preserved at $oldContainerDir (new installation left intact)"
      [Console]::Error.WriteLine($warning)
    }
  }
  Remove-InstallStateFile $statePath
}

function Invoke-PendingInstallRecovery([string]$targetFull, [string]$parentFull) {
  $statePath = Get-InstallStatePath $parentFull $targetFull
  if ([SkylightFs]::TryGetAttributes($statePath) -lt 0) { return }
  Assert-NoReparseAncestors $statePath 'install state'
  $state = Read-InstallStateFile $statePath
  if ($null -eq $state -or $state.schemaVersion -ne $installStateSchema) {
    throw "pending install state is invalid; preserved at $statePath"
  }
  if (-not [string]::Equals((Normalize-Dir ([string]$state.target)), $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "pending install state target mismatch; preserved at $statePath"
  }
  $installId = [string]$state.installId
  if ([string]::IsNullOrEmpty($installId) -or $installId.Length -lt 8) {
    throw "pending install state has invalid installId; preserved at $statePath"
  }
  $expectedStageDir = Join-Path $parentFull ((Split-Path -Leaf $targetFull) + $stagingPrefix + $installId.Substring(0, 8))
  $stateStageDir = [string]$state.stageDir
  if (-not [string]::Equals($stateStageDir, $expectedStageDir, [StringComparison]::OrdinalIgnoreCase)) {
    throw "pending install state staging path is out of scope; preserved at $statePath"
  }
  if (-not [string]::IsNullOrEmpty([string]$state.oldContainerDir)) {
    $expectedPrefix = if ([bool]$state.backupMode) { (Split-Path -Leaf $targetFull) + '.rune-backup-' } else { (Split-Path -Leaf $targetFull) + $transactionPrefix }
    $containerLeaf = Split-Path -Leaf ([string]$state.oldContainerDir)
    $containerParent = Normalize-Dir (Split-Path -Parent ([string]$state.oldContainerDir))
    if (-not [string]::Equals($containerParent, $parentFull, [StringComparison]::OrdinalIgnoreCase) -or -not $containerLeaf.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      throw "pending install state container path is out of scope; preserved at $statePath"
    }
  }

  $phase = [string]$state.phase
  $committed = ($phase -eq 'committed')
  if (-not $committed -and $phase -eq 'switched' -and -not [string]::IsNullOrEmpty([string]$state.stageIdentity)) {
    if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
      try {
        $cur = [SkylightFs]::GetIdentityNoFollow($targetFull)
        if ([string]::Equals($cur, [string]$state.stageIdentity, [StringComparison]::OrdinalIgnoreCase) -and (Test-InstallCommitMarker $targetFull $installId)) {
          $committed = $true
        }
      } catch {
      }
    }
  }

  if ($committed) {
    Restore-CommittedState $state $statePath $targetFull
    return
  }
  Restore-PreCommitState $state $statePath $targetFull $parentFull
}

function Copy-PayloadOwned([string]$sourceDir, [string]$destDir, [string]$prefix, $state, [string]$statePath) {
  $entries = @(Get-ChildItem -LiteralPath $sourceDir -Force | Sort-Object Name)
  foreach ($item in $entries) {
    $src = $item.FullName
    $name = $item.Name
    $rel = if ([string]::IsNullOrEmpty($prefix)) { $name } else { "$prefix\$name" }
    $dst = Join-Path $destDir $name
    $attrs = [SkylightFs]::TryGetAttributes($src)
    if ($attrs -lt 0) { throw "payload entry disappeared: $src" }
    if (Test-EntryReparse $attrs) { throw "payload contains a reparse point: $src" }
    if (($attrs -band [int][IO.FileAttributes]::Directory) -ne 0) {
      if ([SkylightFs]::TryGetAttributes($dst) -ge 0) { throw "staging destination already exists: $dst" }
      [SkylightFs]::CreateDirectoryExclusive($dst)
      $identity = [SkylightFs]::GetIdentityNoFollow($dst)
      $record = [ordered]@{ rel = $rel; type = 'D'; identity = $identity; sha256 = '' }
      $state.stageLedger = @($state.stageLedger) + @($record)
      Write-InstallStateFile $statePath $state
      Copy-PayloadOwned $src $dst $rel $state $statePath
    } else {
      if ([SkylightFs]::TryGetAttributes($dst) -ge 0) { throw "staging destination already exists: $dst" }
      $sourceInfo = [SkylightFs]::InspectFileNoFollow($src)
      $sourceParts = $sourceInfo.Split("`t")
      if ($sourceParts.Length -ne 2) { throw "cannot inspect payload file: $src" }
      $expectedHash = $sourceParts[1]
      $srcStream = $null
      $dstStream = $null
      try {
        $srcStream = [IO.File]::Open($src, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        $dstStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
          $dst, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None
        )
        $buffer = New-Object byte[] 65536
        while (($read = $srcStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $dstStream.Write($buffer, 0, $read)
        }
        $dstStream.Flush($true)
      } finally {
        if ($null -ne $dstStream) { $dstStream.Dispose() }
        if ($null -ne $srcStream) { $srcStream.Dispose() }
      }
      $destInfo = [SkylightFs]::InspectFileNoFollow($dst)
      $destParts = $destInfo.Split("`t")
      if ($destParts.Length -ne 2) { throw "cannot verify staged file: $dst" }
      if (-not [string]::Equals($destParts[1], $expectedHash, [StringComparison]::OrdinalIgnoreCase)) {
        throw "staged file content verification failed: $dst"
      }
      $record = [ordered]@{ rel = $rel; type = 'F'; identity = $destParts[0]; sha256 = $destParts[1] }
      $state.stageLedger = @($state.stageLedger) + @($record)
      Write-InstallStateFile $statePath $state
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

if (-not (Test-Path -LiteralPath $payload -PathType Container)) {
  throw "package payload is missing: $payload"
}
if (-not (Test-Path -LiteralPath (Join-Path $payload $exeName) -PathType Leaf)) {
  throw "payload executable is missing: $(Join-Path $payload $exeName)"
}
Ensure-FsHelper
$targetFull = Normalize-Dir $Target
$packageFull = Normalize-Dir $packageRoot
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
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
$installLock = $null
$installParentGuard = $null
$statePath = $null

try {
  # Per-normalized-target exclusive handle: scoped per target, automatically released by the OS on exit,
  # and always disposed in finally. A residual file name never means busy; only a live exclusive handle does.
  $installLock = Acquire-TargetInstallLock $targetFull

  # Validate existing parent and recover any pending persistent transaction record under the lock.
  $parentAttrs = [SkylightFs]::TryGetAttributes($parentFull)
  if ($parentAttrs -ge 0) {
    Assert-NoReparseAncestors $parentFull 'install target parent'
    Assert-Container $parentFull 'install target parent'
    Invoke-PendingInstallRecovery $targetFull $parentFull
  }

  $targetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
  $targetExists = ($targetAttrs -ge 0)
  if ($targetExists) {
    Assert-NoReparseAncestors $targetFull 'install target'
    Assert-Container $targetFull 'install target'
    if ([SkylightFs]::TryGetAttributes($parentFull) -lt 0) { throw "install target parent is missing: $parentFull" }
    Assert-NoReparseAncestors $parentFull 'install target parent'
    Assert-Container $parentFull 'install target parent'
  } else {
    if ([SkylightFs]::TryGetAttributes($parentFull) -lt 0) {
      [void](Ensure-DirectoryChainExclusive $parentFull 'install target parent')
    }
    Assert-NoReparseAncestors $parentFull 'install target parent'
    Assert-Container $parentFull 'install target parent'
    Invoke-PendingInstallRecovery $targetFull $parentFull
    $targetAttrs = [SkylightFs]::TryGetAttributes($targetFull)
    $targetExists = ($targetAttrs -ge 0)
    if ($targetExists) {
      Assert-NoReparseAncestors $targetFull 'install target'
      Assert-Container $targetFull 'install target'
    }
  }

  $installParentGuard = [SkylightFs]::OpenDirectoryGuard($parentFull)
  $parentIdentityBefore = $installParentGuard.Identity

  $targetIdentity = $null
  $targetItemsCount = 0
  if ($targetExists) {
    $targetIdentity = [SkylightFs]::GetIdentityNoFollow($targetFull)
    $targetItems = @([IO.Directory]::EnumerateFileSystemEntries($targetFull))
    $targetItemsCount = $targetItems.Count
    if ($targetItems.Count -gt 0 -and -not $Force) {
      throw "target is not empty; refusing to overwrite an existing installation: $targetFull (use -Force to overwrite it)"
    }
  }

  $installId = [guid]::NewGuid().ToString('N')
  $targetLeaf = Split-Path -Leaf $targetFull
  $oldTargetIdentity = if ($targetExists) { $targetIdentity } else { $null }
  if ($Backup) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupDir = Join-Path $parentFull ("$targetLeaf.rune-backup-$stamp-$($installId.Substring(0, 8))")
    $oldContainerDir = $backupDir
  } else {
    $backupDir = $null
    $oldContainerDir = Join-Path $parentFull ("$targetLeaf$transactionPrefix$($installId.Substring(0, 8))")
  }
  $stageDir = Join-Path $parentFull ("$targetLeaf$stagingPrefix$($installId.Substring(0, 8))")
  $statePath = Get-InstallStatePath $parentFull $targetFull
  if ([SkylightFs]::TryGetAttributes($statePath) -ge 0) {
    throw "pending install state remains after recovery: $statePath"
  }
  if ($Backup -and $targetExists -and $targetItemsCount -gt 0) {
    Assert-ReservedBackupMarkerAbsent $targetFull
  }
  if ([SkylightFs]::TryGetAttributes($stageDir) -ge 0) {
    throw "staging path already exists: $stageDir"
  }

  $state = [ordered]@{
    schemaVersion = $installStateSchema
    installId = $installId
    target = $targetFull
    parent = $parentFull
    backupMode = [bool]$Backup
    phase = 'staging'
    oldTargetIdentity = $oldTargetIdentity
    stageDir = $stageDir
    stageIdentity = $null
    stageLedger = @()
    shortcutLedger = @()
    oldContainerDir = $null
    oldContainerIdentity = $null
    oldTreeIdentity = $null
  }
  Write-InstallStateFile $statePath $state

  $installCommitted = $false
  $postCommitCleanupWarning = $null
  $shortcutPaths = @()
  $shortcutRecords = @()
  $version = '0.5.0'
  $oldTreeWasMoved = $false
  $oldSnapshot = $null
  $manifestPath = Join-Path $targetFull $manifestName

  try {
    if ($oldTargetIdentity) {
      Assert-InstallTargetIdentity $targetFull $oldTargetIdentity
      $oldSnapshot = [SkylightFs]::CaptureVerifiedTree($targetFull, $oldTargetIdentity)
    }
    # 1. Same-volume independent staging: copy and verify the complete new tree before moving the old tree.
    [SkylightFs]::CreateDirectoryExclusive($stageDir)
    $stageIdentity = [SkylightFs]::GetIdentityNoFollow($stageDir)
    $state['stageIdentity'] = $stageIdentity
    Write-InstallStateFile $statePath $state
    Assert-NoReparseAncestors $stageDir 'staging directory'
    Assert-Container $stageDir 'staging directory'

    Copy-PayloadOwned $payload $stageDir '' $state $statePath
    $stageIdentityNow = [SkylightFs]::GetIdentityNoFollow($stageDir)
    if (-not [string]::Equals($stageIdentityNow, $stageIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "staging directory identity changed during copy: $stageDir"
    }

    # 2. Optional shortcuts, created and recorded against their exclusive creation identity/content.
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
        if ($lnkAttrs -ge 0) {
          Assert-RegularFile $lnkPath 'existing shortcut'
          $existingLink = $null
          try { $existingLink = [SkylightShortcut]::Read($lnkPath) } catch { $existingLink = $null }
          if ($null -eq $existingLink -or $existingLink.Length -lt 3 -or -not [string]::Equals([string]$existingLink[2], 'Skylight', [StringComparison]::Ordinal)) {
            throw "shortcut target is already owned by another program: $lnkPath"
          }
        }
        $finalIconPath = ''
        if ([SkylightFs]::TryGetAttributes((Join-Path $stageDir 'icon\icon.ico')) -ge 0) {
          $finalIconPath = Join-Path $targetFull 'icon\icon.ico'
        }
        [SkylightShortcut]::Create($lnkPath, $exePath, $targetFull, 'Skylight', $finalIconPath, 0)
        Assert-RegularFile $lnkPath 'created shortcut'
        $lnkInfo = [SkylightFs]::InspectFileNoFollow($lnkPath)
        $lnkParts = $lnkInfo.Split("`t")
        if ($lnkParts.Length -ne 2) { throw "cannot verify created shortcut: $lnkPath" }
        $shortcutRecord = [ordered]@{ path = $lnkPath; identity = $lnkParts[0]; sha256 = $lnkParts[1] }
        $state.shortcutLedger = @($state.shortcutLedger) + @($shortcutRecord)
        Write-InstallStateFile $statePath $state
        $shortcutPaths += $lnkPath
        $shortcutRecords += [pscustomobject][ordered]@{
          kind = 'skylight-shortcut'
          installId = $installId
          path = $lnkPath
          targetPath = $exePath
          sha256 = $lnkParts[1]
        }
      }
    }

    # 3. Manifest written inside staging and verified before the old tree is touched.
    $stageVersionFile = Join-Path $stageDir 'VERSION'
    if ([SkylightFs]::TryGetAttributes($stageVersionFile) -ge 0) {
      Assert-RegularFile $stageVersionFile 'staged VERSION'
      $versionText = [SkylightFs]::ReadAllTextNoFollow($stageVersionFile)
      foreach ($line in ($versionText -split "`r?`n")) {
        if ($line -like 'version=*') { $version = $line.Substring('version='.Length).Trim(); break }
      }
    }
    $fileCount = @((Normalize-StateLedger $state.stageLedger) | Where-Object { [string]$_.type -eq 'F' }).Count
    $manifest = [ordered]@{
      schemaVersion = 2
      product = 'Skylight'
      installId = $installId
      version = $version
      installedAt = (Get-Date).ToString('o')
      target = $targetFull
      sourcePackage = $packageFull
      backup = $(if ($Backup) { $backupDir } else { $null })
      shortcuts = @($shortcutRecords)
      files = $fileCount
    }
    $stagedManifestPath = Join-Path $stageDir $manifestName
    if ([SkylightFs]::TryGetAttributes($stagedManifestPath) -ge 0) {
      throw "staged manifest path already exists: $stagedManifestPath"
    }
    $manifestBytes = $utf8.GetBytes(($manifest | ConvertTo-Json -Depth 8))
    $manifestStream = $null
    try {
      $manifestStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
        $stagedManifestPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None
      )
      $manifestStream.Write($manifestBytes, 0, $manifestBytes.Length)
      $manifestStream.Flush($true)
    } finally {
      if ($null -ne $manifestStream) { $manifestStream.Dispose() }
    }
    $manifestInfo = [SkylightFs]::InspectFileNoFollow($stagedManifestPath)
    $manifestParts = $manifestInfo.Split("`t")
    if ($manifestParts.Length -ne 2) { throw "cannot verify staged manifest: $stagedManifestPath" }
    $manifestRecord = [ordered]@{ rel = $manifestName; type = 'F'; identity = $manifestParts[0]; sha256 = $manifestParts[1] }
    $state.stageLedger = @($state.stageLedger) + @($manifestRecord)
    Write-InstallStateFile $statePath $state
    Assert-RegularFile $stagedManifestPath 'staged install manifest'
    $parsedManifest = $null
    try {
      $parsedManifest = [SkylightFs]::ReadAllTextNoFollow($stagedManifestPath) | ConvertFrom-Json
    } catch {
      throw "staged install manifest is invalid: $stagedManifestPath"
    }
    if ($null -eq $parsedManifest -or $parsedManifest.schemaVersion -ne 2 -or -not [string]::Equals([string]$parsedManifest.installId, $installId, [StringComparison]::Ordinal) -or -not [string]::Equals((Normalize-Dir ([string]$parsedManifest.target)), $targetFull, [StringComparison]::OrdinalIgnoreCase)) {
      throw "staged install manifest verification failed: $stagedManifestPath"
    }

    $stageSnapshot = New-SnapshotText $stageIdentity $state.stageLedger
    [SkylightFs]::VerifyVerifiedTree($stageDir, $stageIdentity, $stageSnapshot)
    $state['phase'] = 'staged'
    Write-InstallStateFile $statePath $state

    # 4. Switch: re-verify the old tree against its pre-staging trusted inventory before moving it aside.
    if ($oldTargetIdentity) {
      Assert-InstallTargetIdentity $targetFull $oldTargetIdentity
      try {
        [SkylightFs]::VerifyVerifiedTree($targetFull, $oldTargetIdentity, $oldSnapshot)
      } catch {
        throw "old install tree changed while staging; preserving old version and foreign content; recovery path: $statePath ($($_.Exception.Message))"
      }
    } else {
      if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
        throw "install target path appeared while staging; preserving both sides; recovery path: $statePath"
      }
    }
    $oldContainerIdentity = $null
    $oldTreePath = $null
    if ($oldTargetIdentity) {
      if ([SkylightFs]::TryGetAttributes($oldContainerDir) -ge 0) { throw "backup path already exists: $oldContainerDir" }
      [SkylightFs]::CreateDirectoryExclusive($oldContainerDir)
      $oldContainerIdentity = [SkylightFs]::GetIdentityNoFollow($oldContainerDir)
      $state['oldContainerDir'] = $oldContainerDir
      $state['oldContainerIdentity'] = $oldContainerIdentity
      $state['oldTreeIdentity'] = $oldTargetIdentity
      $state['phase'] = 'switching'
      Write-InstallStateFile $statePath $state
      Assert-InstallTargetIdentity $targetFull $oldTargetIdentity
      $oldTreePath = Join-Path $oldContainerDir $backupTreeName
      $movedOldIdentity = [SkylightFs]::MoveDirectoryVerified($targetFull, $oldTreePath, $oldTargetIdentity)
      $oldTreeWasMoved = $true
      if (-not [string]::Equals($movedOldIdentity, $oldTargetIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw "moved old tree identity does not match validated target: $oldTreePath"
      }
      if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
        throw "install target path was recreated after moving old tree: $targetFull"
      }
      if ($Backup) {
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
        $backupMarkerPath = Join-Path $oldContainerDir $backupMarkerName
        if ([SkylightFs]::TryGetAttributes($backupMarkerPath) -ge 0) { throw "backup marker path already exists: $backupMarkerPath" }
        $markerStream = $null
        try {
          $markerStream = New-Object -TypeName System.IO.FileStream -ArgumentList @(
            $backupMarkerPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None
          )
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
        Assert-BackupContainerLayout $oldContainerDir
        Assert-BackupOwnership $oldContainerDir $targetFull $installId
      }
      $state['phase'] = 'old-moved'
      Write-InstallStateFile $statePath $state
    }

    # 5. Move the verified staged tree into the target path.
    if ([SkylightFs]::TryGetAttributes($targetFull) -ge 0) {
      throw "install target path appeared before switching; preserving both sides; recovery path: $statePath"
    }
    $stageIdentityBeforeMove = [SkylightFs]::GetIdentityNoFollow($stageDir)
    if (-not [string]::Equals($stageIdentityBeforeMove, $stageIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "staging directory identity changed before switch: $stageDir"
    }
    $movedStageIdentity = [SkylightFs]::MoveDirectoryVerified($stageDir, $targetFull, $stageIdentity)
    if (-not [string]::Equals($movedStageIdentity, $stageIdentity, [StringComparison]::OrdinalIgnoreCase)) {
      throw "moved staging identity mismatch: $targetFull"
    }
    Assert-NoReparseAncestors $targetFull 'installed target'
    Assert-Container $targetFull 'installed target'
    Assert-InstallTargetIdentity $targetFull $stageIdentity
    $state['phase'] = 'switched'
    Write-InstallStateFile $statePath $state

    # 6. Irreversible commit: persist and verify the commit marker before any old-tree cleanup.
    Write-InstallCommitMarker $targetFull $installId
    Assert-InstallCommitMarker $targetFull $installId
    Assert-InstallTargetIdentity $targetFull $stageIdentity
    $state['phase'] = 'committed'
    Write-InstallStateFile $statePath $state
    $installCommitted = $true

    # 7. Post-commit cleanup (default mode only). Failure reports residual and never rolls back.
    if (-not $Backup -and $oldTargetIdentity -and $oldTreeWasMoved) {
      try {
        [SkylightFs]::DeleteVerifiedTree($oldTreePath, $oldTargetIdentity, $oldSnapshot)
        [SkylightFs]::DeleteEmptyVerifiedDirectory($oldContainerDir, $oldContainerIdentity)
        Remove-InstallStateFile $statePath
        $oldTreeWasMoved = $false
      } catch {
        $cleanupFailure = $_
        $postCommitCleanupWarning = "install committed to $targetFull; post-commit old-tree cleanup failed: $($cleanupFailure.Exception.Message); residual old tree preserved at $oldContainerDir (new installation left intact)"
        [Console]::Error.WriteLine($postCommitCleanupWarning)
        try { Remove-InstallStateFile $statePath } catch { }
      }
    } else {
      Remove-InstallStateFile $statePath
    }
  } catch {
    $installError = $_
    if ($installCommitted) { throw $installError }
    try { Write-InstallStateFile $statePath $state } catch { }
    $rollbackError = $null
    try {
      Restore-PreCommitState $state $statePath $targetFull $parentFull
    } catch {
      $rollbackError = $_
    }
    if ($null -ne $rollbackError) {
      throw "install failed: $($installError.Exception.Message); pre-commit recovery failed: $($rollbackError.Exception.Message)"
    }
    throw $installError
  }

  if (-not $installCommitted) { throw "install did not complete: $targetFull" }

  $result = [ordered]@{
    ok = $true
    target = $targetFull
    version = $version
    installId = $installId
    backup = $(if ($Backup) { $backupDir } else { $null })
    shortcuts = @($shortcutPaths)
    files = $manifest.files
    manifest = $manifestPath
  }
  $result | ConvertTo-Json -Depth 8
} finally {
  if ($null -ne $installParentGuard) { try { $installParentGuard.Close() } catch { }; $installParentGuard = $null }
  if ($null -ne $installLock) { try { $installLock.Dispose() } catch { }; $installLock = $null }
}
