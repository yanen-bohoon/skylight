# Start a Rune example window, capture GPU backend log and a real window screenshot, then close it.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File run-rune-smoke.ps1 `
#     -Exe C:\...\rune-vendor\target\debug\hello.exe `
#     -OutDir C:\...\deliverables\rune-prototype\evidence\hello-window
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [int]$WaitSeconds = 25,
  [string]$GpuLog = '1',
  [string]$WindowTitle = 'Hello',
  [string]$Prefix = 'hello'
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class RuneWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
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
# Declare per-monitor v2 DPI awareness before measuring, so rects match physical pixels.
[void][RuneWin]::SetProcessDpiAwarenessContext([IntPtr](-4))

$stamp = Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'
$stdout = Join-Path $OutDir "$Prefix.stdout.log"
$stderr = Join-Path $OutDir "$Prefix.stderr.log"
$summary = Join-Path $OutDir "$Prefix.run.txt"
$png = Join-Path $OutDir "$Prefix-window.png"

$env:RUNE_GPU_LOG = $GpuLog
$started = Get-Date
$p = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Start-Sleep -Milliseconds 3000

$windows = @()
if (-not $p.HasExited) { $windows = @([RuneWin]::Windows([uint32]$p.Id)) }
$best = $null
$bestArea = 0
foreach ($line in $windows) {
  $parts = $line.Split('|')
  if ($parts.Count -lt 4) { continue }
  if ($parts[1] -ne 'True') { continue }
  $r = $parts[2].Split(',')
  $w = [int]$r[2] - [int]$r[0]
  $h = [int]$r[3] - [int]$r[1]
  $titleMatches = $WindowTitle -ne '' -and $parts[3] -eq $WindowTitle
  if ($titleMatches -and ($best -eq $null -or $parts[3] -eq $WindowTitle -and -not $best.Text -eq $WindowTitle)) {
    $best = @{ Handle = [IntPtr][int64]$parts[0]; Rect = $r; Text = $parts[3] }; $bestArea = $w * $h
  } elseif ($WindowTitle -eq '' -and $w * $h -gt $bestArea) {
    $bestArea = $w * $h; $best = @{ Handle = [IntPtr][int64]$parts[0]; Rect = $r; Text = $parts[3] }
  }
}

$rectText = 'n/a'
if ($best -ne $null) {
  $handle = $best.Handle
  [void][RuneWin]::ShowWindow($handle, 9)
  [void][RuneWin]::SetForegroundWindow($handle)
  Start-Sleep -Milliseconds 800
  $rect = New-Object RuneWin+RECT
  if ([RuneWin]::GetWindowRect($handle, [ref]$rect)) {
    $rectText = "$($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom)"
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $x = [Math]::Max($rect.Left, $bounds.Left)
    $y = [Math]::Max($rect.Top, $bounds.Top)
    $w = [Math]::Min($rect.Right, $bounds.Right) - $x
    $h = [Math]::Min($rect.Bottom, $bounds.Bottom) - $y
    if ($w -gt 0 -and $h -gt 0) {
      $bmp = New-Object System.Drawing.Bitmap $w, $h
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
      $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
    }
  }
}

$responded = $null
if (-not $p.HasExited) { $responded = $p.CloseMainWindow(); Start-Sleep -Milliseconds 1500 }
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
$p.WaitForExit(5000) | Out-Null

$gpuLines = @()
if (Test-Path $stderr) {
  $gpuLines = Get-Content $stderr -Encoding UTF8 | Where-Object { $_ -match 'rune:|adapter|Adapter|Dx12|D3D12|Direct3D|wgpu|backend' }
}
@(
  "START $stamp",
  "EXE $Exe",
  "PID $($p.Id)",
  "WINDOWS_SEEN $($windows.Count)",
  "WINDOW_RECT $rectText",
  "WINDOW_TEXT $($best.Text)",
  "CLOSE_MAIN_WINDOW $responded",
  "DURATION_MS $([int]((Get-Date) - $started).TotalMilliseconds)",
  "SCREEN $([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width)x$([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height)",
  "GPU_LOG_LINES $($gpuLines.Count)",
  '--- PROCESS WINDOWS ---'
) + $windows + @('--- GPU / BACKEND LINES ---') + $gpuLines | Set-Content -Path $summary -Encoding UTF8

Write-Output "OUTDIR $OutDir"
Write-Output "SCREENSHOT $png"
Write-Output "SUMMARY $summary"
Write-Output "WINDOW_RECT $rectText"
Write-Output "WINDOWS_SEEN $($windows.Count)"
Write-Output ($gpuLines -join "`n")
