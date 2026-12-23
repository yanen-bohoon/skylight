# B2 windowed E2E: drive real Rune UI with a Rune window script (key taps) against
# the B2 fake Host, capture screenshots at given times, then close the window.
# Env for legacy isolated Host attachment is set here; no production switch is changed.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$HostHome,
  [Parameter(Mandatory = $true)][string]$Instance,
  [Parameter(Mandatory = $true)][string]$ScriptPath,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$WindowTitle = 'Skylight',
  [string]$ShotMs = '3600',
  [int]$TimeoutSeconds = 30
)
$ErrorActionPreference = 'Stop'
$ProgressLog = Join-Path $OutDir 'progress.log'
function Note([string]$m) { Add-Content -LiteralPath $ProgressLog -Value ((Get-Date -Format 'HH:mm:ss.fff') + ' ' + $m) }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class B2Win {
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
[void][B2Win]::SetProcessDpiAwarenessContext([IntPtr](-4))
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Note 'start'
$env:SKYLIGHT_SOURCE = 'host'
$env:SKYLIGHT_HOME = $HostHome
$env:SKYLIGHT_INSTANCE = $Instance
Remove-Item Env:SKYLIGHT_DISCOVERY -ErrorAction SilentlyContinue

$watch = [System.Diagnostics.Stopwatch]::StartNew()
$shots = @()
$sorted = @($ShotMs.Split(',') | ForEach-Object { [int]$_.Trim() } | Sort-Object)
# R3 50: after CloseMainWindow the window shows P6 confirm -> host stop progress -> P12.
# Append two shutdown taps to a copy of the action script (absolute times from first frame).
$lastShotMs = ($sorted | Measure-Object -Maximum).Maximum
$exitScript = Join-Path $OutDir 'b2-window-exit.json'
$srcEvents = (Get-Content -LiteralPath $ScriptPath -Raw -Encoding UTF8).Trim()
if (-not $srcEvents.EndsWith(']')) { throw 'unexpected window script JSON' }
$quitAt = [Math]::Round($lastShotMs / 1000.0 + 3.0, 2)
$exitAt = [Math]::Round($lastShotMs / 1000.0 + 11.0, 2)
$exitScriptText = $srcEvents.Substring(0, $srcEvents.Length - 1).TrimEnd() + ',{"t":' + $quitAt + ',"type":"tap","key":"shutdown-quit"},{"t":' + $exitAt + ',"type":"tap","key":"shutdown-p12-exit"}]'
[IO.File]::WriteAllText($exitScript, $exitScriptText, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
Note 'launch'
$p = Start-Process -FilePath $Exe -ArgumentList @('--window-script', $exitScript) -PassThru -RedirectStandardOutput (Join-Path $OutDir 'rune-out.log') -RedirectStandardError (Join-Path $OutDir 'rune-err.log')
Note ('pid=' + $p.Id)
foreach ($ms in $sorted) {
  $wait = $ms - $watch.ElapsedMilliseconds
  Note ('shot schedule ms=' + $ms + ' wait=' + $wait)
  if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
  Note 'woke'
  if ($p.HasExited) { throw "Rune exited before shot at $ms ms" }
  $handle = 0
  for ($i = 0; $i -lt 100; $i++) {
    $handle = [B2Win]::Find([uint32]$p.Id, $WindowTitle)
    if ($handle -ne 0) { break }
    Start-Sleep -Milliseconds 100
  }
  if ($handle -eq 0) { throw "window '$WindowTitle' not found" }
  Note ('handle=' + $handle)
  [void][B2Win]::ShowWindow([IntPtr]$handle, 5)
  [void][B2Win]::SetForegroundWindow([IntPtr]$handle)
  [void][B2Win]::SetWindowPos([IntPtr]$handle, [IntPtr](-1), 0, 0, 0, 0, 3)
  Start-Sleep -Milliseconds 200
  $l = 0; $t = 0; $r = 0; $b = 0
  if (-not [B2Win]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { throw 'GetWindowRect failed' }
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $x = [Math]::Max($l, $bounds.Left); $y = [Math]::Max($t, $bounds.Top)
  $w = [Math]::Min($r, $bounds.Right) - $x; $h = [Math]::Min($b, $bounds.Bottom) - $y
  if ($w -le 0 -or $h -le 0) { throw 'empty window rect' }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
  $path = Join-Path $OutDir ("b2-" + $ms + "ms.png")
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  Note ('saved ' + $path)
  $g.Dispose(); $bmp.Dispose()
  $shots += $path
}
Note 'closing'
$closed = $false
try { $closed = $p.CloseMainWindow() } catch { Note 'closing'
$closed = $false }
Note 'wait exit'
$exited = $p.WaitForExit($TimeoutSeconds * 1000)
Note ('exited=' + $exited)
if (-not $exited) { try { Stop-Process -Id $p.Id -Force } catch {} }
@{
  Pid = $p.Id
  Shots = $shots
  CloseMainWindow = $closed
  Exited = $exited
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $OutDir 'b2-window.json') -Encoding UTF8
Write-Output ("B2_WINDOW pid={0} shots={1} closed={2} exited={3}" -f $p.Id, ($shots -join ';'), $closed, $exited)
