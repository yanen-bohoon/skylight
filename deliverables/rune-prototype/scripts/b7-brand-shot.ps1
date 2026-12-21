# B7-brand evidence screenshot helper (item 144).
# Starts the Rune binary (optionally with a deterministic scene), raises the window above
# an always-on-top IDE window, captures the full window at 1:1, then closes it.
# Window operations only; no product switches beyond the existing --scene test entry.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Scene = '',
  [string]$WindowTitle = 'Skylight Prototype',
  [int]$WaitMs = 2500,
  [string]$HomeDir = '',
  [switch]$KeepRunning
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class B7BrandWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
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
[void][B7BrandWin]::SetProcessDpiAwarenessContext([IntPtr](-4))

$argList = @()
if ($Scene -ne '') { $argList += @('--scene', $Scene) }
if ($HomeDir -ne '') { $env:SKYLIGHT_HOME = $HomeDir }
if ($argList.Count -gt 0) {
  $p = Start-Process -FilePath $Exe -ArgumentList $argList -PassThru
} else {
  $p = Start-Process -FilePath $Exe -PassThru
}
$handle = 0
for ($i = 0; $i -lt 150; $i++) {
  $handle = [B7BrandWin]::Find([uint32]$p.Id, $WindowTitle)
  if ($handle -ne 0) { break }
  Start-Sleep -Milliseconds 100
}
if ($handle -eq 0) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; throw "window '$WindowTitle' not found for pid $($p.Id)" }
Start-Sleep -Milliseconds $WaitMs
[void][B7BrandWin]::ShowWindow([IntPtr]$handle, 5)
# Center first (same-size move) so Windows' cascading placement cannot push the window off
# screen, then raise it above the always-on-top IDE window. Size and layout are unchanged.
$l = 0; $t = 0; $r = 0; $b = 0
if (-not [B7BrandWin]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$winW = $r - $l; $winH = $b - $t
$nx = $bounds.Left + [Math]::Max(0, [Math]::Floor(($bounds.Width - $winW) / 2))
$ny = $bounds.Top + [Math]::Max(0, [Math]::Floor(($bounds.Height - $winH) / 2))
[void][B7BrandWin]::SetWindowPos([IntPtr]$handle, [IntPtr](-1), $nx, $ny, 0, 0, 0x41)
[void][B7BrandWin]::SetForegroundWindow([IntPtr]$handle)
Start-Sleep -Milliseconds 500
$l = 0; $t = 0; $r = 0; $b = 0
if (-not [B7BrandWin]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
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
[void][B7BrandWin]::SetWindowPos([IntPtr]$handle, [IntPtr](-2), 0, 0, 0, 0, 0x43)
Write-Output ("BRAND_SHOT {0} {1}x{2} rect={3},{4},{5},{6} pid={7}" -f $Out, $w, $h, $l, $t, $r, $b, $p.Id)
if (-not $KeepRunning) {
  $closed = $false
  try { $closed = $p.CloseMainWindow() } catch { $closed = $false }
  if (-not $p.WaitForExit(15000)) { try { Stop-Process -Id $p.Id -Force } catch {} }
  Write-Output ("BRAND_CLOSE closed={0}" -f $closed)
}
