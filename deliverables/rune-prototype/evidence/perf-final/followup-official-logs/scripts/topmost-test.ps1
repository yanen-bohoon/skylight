$ErrorActionPreference = 'Stop'
$root = 'D:\rune-followup-official\probe3'
$appHome = Join-Path $root 'home'
$out = Join-Path $root 'out'
Remove-Item -Recurse -Force -Path $root -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $appHome,$out | Out-Null
$exe = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Skylight') -Filter '*.exe' | Where-Object { $_.Name -ne 'node.exe' } | Select-Object -First 1).FullName
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W3 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public static long Find(uint pid, string title) {
    long found = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (sb.ToString() == title) { found = h.ToInt64(); return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$events = '[{"t":1.0,"type":"mark","name":"start"},{"t":6.0,"type":"mark","name":"mid"},{"t":12.0,"type":"mark","name":"end"}]'
$script = Join-Path $root 'script.json'
[IO.File]::WriteAllText($script, $events, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$env:SKYLIGHT_HOME = $appHome
$env:SKYLIGHT_INSTANCE = 'followup-probe3'
$env:SKYLIGHT_P1_METRICS = '1'
$env:SKYLIGHT_R3_FRAME_LOG = (Join-Path $out 'frames.csv')
$env:SKYLIGHT_STDERR_LOG = '1'
$p = Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru -RedirectStandardOutput (Join-Path $out 'stdout.log') -RedirectStandardError (Join-Path $out 'stderr.log')
"pid=$($p.Id)"
$hwnd = 0
for ($i=0; $i -lt 150; $i++) {
  $hwnd = [W3]::Find([uint32]$p.Id, 'Skylight')
  if ($hwnd -ne 0) { break }
  Start-Sleep -Milliseconds 100
}
"hwnd=$hwnd"
[void][W3]::ShowWindow([IntPtr]$hwnd, 5)
[void][W3]::SetForegroundWindow([IntPtr]$hwnd)
[void][W3]::SetWindowPos([IntPtr]$hwnd, [IntPtr](-1), 0, 0, 0, 0, 3)
"brought topmost"
Start-Sleep -Seconds 9
"after 9s hidden? iconic=" + [W3]::IsIconic([IntPtr]$hwnd) + " visible=" + [W3]::IsWindowVisible([IntPtr]$hwnd)
[void][W3]::ShowWindow([IntPtr]$hwnd, 6)
"minimized requested"
Start-Sleep -Seconds 4
"mid hidden? iconic=" + [W3]::IsIconic([IntPtr]$hwnd) + " visible=" + [W3]::IsWindowVisible([IntPtr]$hwnd)
[void][W3]::ShowWindow([IntPtr]$hwnd, 9)
"restored requested"
Start-Sleep -Seconds 4
"end iconic=" + [W3]::IsIconic([IntPtr]$hwnd) + " visible=" + [W3]::IsWindowVisible([IntPtr]$hwnd)
$p.CloseMainWindow() | Out-Null
if (-not $p.WaitForExit(8000)) { Stop-Process -Id $p.Id -Force }
Start-Sleep -Seconds 2
"STDOUT:"; Get-Content (Join-Path $out 'stdout.log')
"P1:"
Get-Content (Join-Path $out 'stderr.log') | Select-String -Pattern '^P1_METRICS' | ForEach-Object { $_.Line }
