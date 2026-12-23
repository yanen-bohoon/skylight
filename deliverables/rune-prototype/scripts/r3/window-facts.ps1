# 只读窗口事实探针（R3）：按 PID 枚举顶层窗口，输出可见/最小化/cloak/矩形/前台；可选置前。
param(
  [Parameter(Mandatory = $true)][int]$TargetPid,
  [switch]$BringFront
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class R3WindowProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<IntPtr> Owned(uint target) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pid == target) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static int Cloaked(IntPtr h) { int v = 0; try { DwmGetWindowAttribute(h, 14, out v, 4); } catch {} return v; }
}
'@
$target = [uint32]$TargetPid
$fg = [R3WindowProbe]::GetForegroundWindow()
$rows = @()
foreach ($h in [R3WindowProbe]::Owned($target)) {
  $vis = [R3WindowProbe]::IsWindowVisible($h)
  $cloaked = [R3WindowProbe]::Cloaked($h)
  $min = [R3WindowProbe]::IsIconic($h)
  $r = New-Object R3WindowProbe+RECT
  [void][R3WindowProbe]::GetWindowRect($h, [ref]$r)
  $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
  $isFg = ([int64]$fg -eq [int64]$h)
  $rows += [pscustomobject]@{
    hwnd = [int64]$h
    visible = [bool]$vis
    minimized = [bool]$min
    cloaked = [int]$cloaked
    rect = @($r.Left, $r.Top, $w, $hh)
    foreground = [bool]$isFg
  }
  if ($BringFront -and $vis -and $cloaked -eq 0 -and $w -gt 0 -and $hh -gt 0) {
    if ($min) { [void][R3WindowProbe]::ShowWindow($h, 9) }
    [void][R3WindowProbe]::SetForegroundWindow($h)
  }
}
$result = [pscustomobject]@{
  pid = $TargetPid
  at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  foregroundHwnd = [int64]$fg
  windows = @($rows)
}
$result | ConvertTo-Json -Compress -Depth 6
