param(
  [string]$Exe = '',
  [string]$InstalledDir = '',
  [string]$HomeDir = '',
  [Parameter(Mandatory = $true)][string]$WorkDir,
  [int]$WaitMs = 9000,
  [switch]$Prewarm
)
if ([string]::IsNullOrWhiteSpace($Exe)) {
  if ([string]::IsNullOrWhiteSpace($InstalledDir)) { throw 'Exe or InstalledDir is required' }
  $Exe = Join-Path $InstalledDir ([string][char]0x660E + [char]0x7A97 + '.exe')
}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class SkWindowProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<Dictionary<string, object>> Windows(uint target) {
    var list = new List<Dictionary<string, object>>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target) return true;
      var cls = new StringBuilder(256); GetClassNameW(h, cls, 256);
      var title = new StringBuilder(512); GetWindowTextW(h, title, 512);
      RECT r; GetWindowRect(h, out r);
      int cloaked = 0; try { DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch {}
      var row = new Dictionary<string, object>();
      row["hwnd"] = h.ToInt64();
      row["class"] = cls.ToString();
      row["title"] = title.ToString();
      row["visible"] = IsWindowVisible(h);
      row["minimized"] = IsIconic(h);
      row["cloaked"] = cloaked;
      row["left"] = r.Left; row["top"] = r.Top;
      row["width"] = r.Right - r.Left; row["height"] = r.Bottom - r.Top;
      list.Add(row);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@

function Read-SharedText([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return '' }
  try {
    $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
      return $reader.ReadToEnd()
    } finally { $stream.Dispose() }
  } catch { return '' }
}

New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
$homeDir = if ([string]::IsNullOrWhiteSpace($HomeDir)) { Join-Path $WorkDir 'home' } else { $HomeDir }
if (Test-Path -LiteralPath $homeDir) { Remove-Item -LiteralPath $homeDir -Recurse -Force }
New-Item -ItemType Directory -Path $homeDir -Force | Out-Null
$stdout = Join-Path $WorkDir 'stderr-stdout.log'
$stderr = Join-Path $WorkDir 'stderr.log'
foreach ($f in @($stdout, $stderr)) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force } }

$env:SKYLIGHT_HOME = $homeDir
$env:SKYLIGHT_STARTUP_METRICS = '1'
$env:SKYLIGHT_STDERR_LOG = '1'
Remove-Item Env:SKYLIGHT_SOURCE -ErrorAction SilentlyContinue
Remove-Item Env:SKYLIGHT_INSTANCE -ErrorAction SilentlyContinue
Remove-Item Env:SKYLIGHT_PERF_FEED -ErrorAction SilentlyContinue
Remove-Item Env:SKYLIGHT_R3_FRAME_LOG -ErrorAction SilentlyContinue
$discDir = Join-Path $homeDir 'skylight'

$started = Get-Date
$preHost = $null
$preHostPid = 0
$installDir = Split-Path -Parent $Exe
if ($Prewarm) {
  $node = Join-Path $installDir 'runtime\node.exe'
  $entry = Join-Path $installDir 'app\main.mjs'
  $preHost = Start-Process -FilePath $node -ArgumentList ('"' + $entry + '" --shell=never') -WorkingDirectory $installDir -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $WorkDir 'prehost-stdout.log') -RedirectStandardError (Join-Path $WorkDir 'prehost-stderr.log')
  $preHostPid = $preHost.Id
  $preFound = $false
  for ($i = 0; $i -lt 200; $i++) {
    $files = @(Get-ChildItem -LiteralPath $discDir -Filter 'host-*.json' -ErrorAction SilentlyContinue)
    if ($files.Count -gt 0) {
      $file = $files | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      try { $data = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $data = $null }
      if ($null -ne $data -and [int]$data.pid -eq $preHostPid) { $preFound = $true; break }
    }
    Start-Sleep -Milliseconds 100
  }
  if (-not $preFound) { throw "prewarm host did not publish discovery (pid $preHostPid)" }
  Start-Sleep -Milliseconds 500
}
$proc = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
$pidValue = [uint32]$proc.Id
$timeline = New-Object System.Collections.Generic.List[string]
$firstVisible = $null
$firstFrame = $null
$deadline = $started.AddMilliseconds($WaitMs)
while ((Get-Date) -lt $deadline) {
  $elapsed = [Math]::Round(((Get-Date) - $started).TotalMilliseconds, 1)
  $alive = $null -ne (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)
  $windows = [SkWindowProbe]::Windows($pidValue)
  $rune = @($windows | Where-Object { $_.class -eq 'RuneWindow' })
  $vis = @($rune | Where-Object { $_.visible })
  $line = "t=$elapsed alive=$alive runeWindows=$($rune.Count) visibleRune=$($vis.Count)"
  foreach ($w in $rune) { $line += " [hwnd=$($w.hwnd) title=$($w.title) visible=$($w.visible) cloaked=$($w.cloaked) rect=$($w.left),$($w.top),$($w.width),$($w.height)]" }
  $timeline.Add($line)
  if ($null -eq $firstVisible -and $vis.Count -gt 0) { $firstVisible = $line }
  $errText = Read-SharedText $stderr
  if ($null -eq $firstFrame -and $errText.Contains('event=first_frame_presented')) { $firstFrame = $line }
  if ($null -ne $firstFrame -and $null -ne $firstVisible) { break }
  Start-Sleep -Milliseconds 100
}
Start-Sleep -Milliseconds 2500
$windowsFinal = [SkWindowProbe]::Windows($pidValue)
$runeFinal = @($windowsFinal | Where-Object { $_.class -eq 'RuneWindow' })
$errText = Read-SharedText $stderr
$outText = Read-SharedText $stdout

$discovery = $null
for ($i = 0; $i -lt 100; $i++) {
  $files = @(Get-ChildItem -LiteralPath $discDir -Filter 'host-*.json' -ErrorAction SilentlyContinue)
  if ($files.Count -gt 0) {
    $file = $files | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    try { $discovery = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
    break
  }
  Start-Sleep -Milliseconds 100
}
$hostPid = if ($preHostPid -gt 0) { $preHostPid } elseif ($null -ne $discovery) { [int]$discovery.pid } else { 0 }

$killed = $false
if ($null -ne (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)) {
  Stop-Process -Id $proc.Id -Force
  $killed = $true
}
$runeExited = $proc.WaitForExit(10000)
$hostExited = $true
if ($hostPid -gt 0) {
  $hostExited = $false
  for ($i = 0; $i -lt 750; $i++) {
    if ($null -eq (Get-Process -Id $hostPid -ErrorAction SilentlyContinue)) { $hostExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
}

$result = [ordered]@{
  exe = $Exe
  workDir = $WorkDir
  home = $homeDir
  pid = $proc.Id
  hostPid = $hostPid
  killedRune = $killed
  runeExited = $runeExited
  hostExited = $hostExited
  firstVisible = $firstVisible
  firstFramePresentedObservedAt = $firstFrame
  windowsFinal = $runeFinal
  stderr = $errText
  stdout = $outText
  timelineTail = @($timeline | Select-Object -Last 20)
}
$json = $result | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText((Join-Path $WorkDir 'result.json'), $json, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$json
