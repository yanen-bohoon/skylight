# 交互证据：启动原型默认态（活跃日志 + 持续追加），间隔取两张窗口截图，验证追尾。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File capture-live-window.ps1 `
#         -Exe D:\rune-target\debug\rune-skylight-prototype.exe -OutDir <dir>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$WindowTitle = 'Skylight Prototype',
  [string]$Scene = '',
  [string]$ScriptPath = ''
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class RuneLiveWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  public static List<string> Windows(uint pid) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      RECT r; GetWindowRect(h, out r);
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      list.Add(h.ToInt64() + "|" + IsWindowVisible(h) + "|" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom + "|" + sb.ToString());
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[void][RuneLiveWin]::SetProcessDpiAwarenessContext([IntPtr](-4))
$argList = @()
if ($Scene -ne '') { $argList += @('--scene', $Scene) }
if ($ScriptPath -ne '') { $argList += @('--window-script', $ScriptPath) }
if ($argList.Count -gt 0) {
  $p = Start-Process -FilePath $Exe -ArgumentList $argList -PassThru
} else {
  $p = Start-Process -FilePath $Exe -PassThru
}
Start-Sleep -Milliseconds 2200
$rows = @([RuneLiveWin]::Windows([uint32]$p.Id))
$best = $null
foreach ($line in $rows) {
  $parts = $line.Split('|')
  if ($parts.Count -lt 4 -or $parts[1] -ne 'True' -or $parts[3] -ne $WindowTitle) { continue }
  $best = @{ Handle = [IntPtr][int64]$parts[0]; Rect = $parts[2].Split(',') }
}
if ($null -eq $best) { Stop-Process -Id $p.Id -Force; throw "window '$WindowTitle' not found" }
[void][RuneLiveWin]::SetForegroundWindow($best.Handle)
Start-Sleep -Milliseconds 500
function Save-Shot([string]$name) {
  $rect = New-Object RuneLiveWin+RECT
  if (-not [RuneLiveWin]::GetWindowRect($best.Handle, [ref]$rect)) { throw 'GetWindowRect failed' }
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $x = [Math]::Max($rect.Left, $bounds.Left); $y = [Math]::Max($rect.Top, $bounds.Top)
  $w = [Math]::Min($rect.Right, $bounds.Right) - $x; $h = [Math]::Min($rect.Bottom, $bounds.Bottom) - $y
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
  $path = Join-Path $OutDir $name
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  return "$path|$($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom)"
}
$shot1 = Save-Shot 'live-1.png'
Start-Sleep -Milliseconds 3000
$shot2 = Save-Shot 'live-2.png'
$close = $p.CloseMainWindow()
Start-Sleep -Milliseconds 1500
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
@(
  "EXE $Exe",
  "PID $($p.Id)",
  "WINDOW_RECT $($best.Rect -join ',')",
  "SHOT1 $shot1",
  "SHOT2 $shot2",
  "CANCEL_HINT CloseMainWindow=$close"
) | Set-Content -Path (Join-Path $OutDir 'live.run.txt') -Encoding UTF8
Write-Output "LIVE1 $shot1"
Write-Output "LIVE2 $shot2"
