# B6 evidence screenshot/close helper: find the Rune window by process id,
# copy the window region to a PNG, or close the window. Window operations only.
# Driven by b6-e2e.mjs (Windows Node).
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [string]$Out = '',
  [string]$Title = 'Skylight Prototype',
  [switch]$Close,
  [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class B6Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  public static long Find(uint pid, string title) {
    long found = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (sb.ToString() == title) { found = h.ToInt64(); return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Rect(long handle, out int left, out int top, out int right, out int bottom) {
    RECT r; bool ok = GetWindowRect(new IntPtr(handle), out r);
    left = r.Left; top = r.Top; right = r.Right; bottom = r.Bottom;
    return ok;
  }
}
"@
[void][B6Win]::SetProcessDpiAwarenessContext([IntPtr](-4))
if ($Close) {
  $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if ($null -eq $process) { Write-Output 'B6_CLOSE exited=already'; exit 0 }
  $closed = $false
  try { $closed = $process.CloseMainWindow() } catch { $closed = $false }
  $exited = $process.WaitForExit($TimeoutSeconds * 1000)
  if (-not $exited) { try { Stop-Process -Id $ProcessId -Force } catch {} }
  Write-Output ("B6_CLOSE closed={0} exited={1}" -f $closed, $exited)
  exit 0
}
if ($Out -eq '') { throw '需要 -Out 或 -Close' }
$handle = 0
for ($i = 0; $i -lt 150; $i++) {
  $handle = [B6Win]::Find([uint32]$ProcessId, $Title)
  if ($handle -ne 0) { break }
  Start-Sleep -Milliseconds 100
}
if ($handle -eq 0) { throw "window '$Title' not found for pid $ProcessId" }
[void][B6Win]::ShowWindow([IntPtr]$handle, 5)
Start-Sleep -Milliseconds 200
[void][B6Win]::SetForegroundWindow([IntPtr]$handle)
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$l = 0; $t = 0; $r = 0; $b = 0
if (-not [B6Win]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
$winW = $r - $l; $winH = $b - $t
# Evidence capture needs the whole window on screen: OS window cascade can restore it
# partly outside the desktop. Center it without resizing; app layout is unchanged.
$nx = $bounds.Left + [Math]::Max(0, [Math]::Floor(($bounds.Width - $winW) / 2))
$ny = $bounds.Top + [Math]::Max(0, [Math]::Floor(($bounds.Height - $winH) / 2))
# First activation can race Windows' initial placement; retry until the rect is stable
# and fully inside the desktop.
for ($attempt = 0; $attempt -lt 6; $attempt++) {
  [void][B6Win]::SetWindowPos([IntPtr]$handle, [IntPtr](-1), $nx, $ny, 0, 0, 1)
  Start-Sleep -Milliseconds 250
  $l = 0; $t = 0; $r = 0; $b = 0
  if (-not [B6Win]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
  if ($l -ge $bounds.Left -and $t -ge $bounds.Top -and $r -le $bounds.Right -and $b -le $bounds.Bottom) { break }
}
if (-not [B6Win]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
Write-Output ("B6_RECT {0},{1} {2}x{3} screen={4}x{5}" -f $l, $t, ($r - $l), ($b - $t), $bounds.Width, $bounds.Height)
$x = [Math]::Max($l, $bounds.Left); $y = [Math]::Max($t, $bounds.Top)
$w = [Math]::Min($r, $bounds.Right) - $x; $h = [Math]::Min($b, $bounds.Bottom) - $y
if ($w -le 0 -or $h -le 0) { throw 'empty window rect' }
$dir = Split-Path -Parent $Out
if ($dir -ne '') { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output ("B6_SHOT {0} {1}x{2}" -f $Out, $w, $h)
