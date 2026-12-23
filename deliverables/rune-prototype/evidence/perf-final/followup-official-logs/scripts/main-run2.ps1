$ErrorActionPreference = 'Stop'
$root = 'D:\rune-followup-official\main'
$appHome = Join-Path $root 'home'
$out = Join-Path $root 'out'
Remove-Item -Recurse -Force -Path $root -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $appHome,$out | Out-Null
$exe = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Skylight') -Filter '*.exe' | Where-Object { $_.Name -ne 'node.exe' } | Select-Object -First 1).FullName
$runnerLog = Join-Path $out 'runner.log'
$script:sw = [System.Diagnostics.Stopwatch]::StartNew()
function Log([string]$m) {
  $line = ('{0} ms={1} {2}' -f (Get-Date -Format 'HH:mm:ss.fff'), $script:sw.ElapsedMilliseconds, $m)
  [IO.File]::AppendAllText($runnerLog, $line + "`n")
  Write-Output $line
}
$p = $null; $hostPid = 0
try {
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinMain2 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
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
$cmd = 'python3 /tmp/rune-followup-official/emit_busy.py 3000 0.005 10 /tmp/rune-followup-official/busy-main.log'
$events = @(
  @{t=1.0;type='mark';name='start'},
  @{t=2.5;type='tap';key='tab-ssh-1'},
  @{t=6.0;type='tap';key='ssh-input'},
  @{t=6.3;type='paste';text=$cmd},
  @{t=6.6;type='tap';key='ssh-send'},
  @{t=6.8;type='mark';name='busy-sent'},
  @{t=8.0;type='tap';key='tab-ssh-2'},
  @{t=9.0;type='tap';key='ssh-input'},
  @{t=9.3;type='paste';text='echo IDLE-PING-1'},
  @{t=9.5;type='tap';key='ssh-send'},
  @{t=9.7;type='mark';name='idle-ping1-sent'},
  @{t=11.0;type='tap';key='ssh-input'},
  @{t=11.3;type='paste';text='echo IDLE-PING-2'},
  @{t=11.5;type='tap';key='ssh-send'},
  @{t=11.7;type='mark';name='idle-ping2-sent'},
  @{t=12.2;type='wheel';x=800;y=420;dy=-240},
  @{t=12.5;type='wheel';x=800;y=420;dy=240},
  @{t=13.0;type='tap';key='tab-ssh-1'},
  @{t=13.2;type='mark';name='back-to-busy'},
  @{t=15.0;type='mark';name='quiet-15'},
  @{t=20.0;type='mark';name='quiet-20'},
  @{t=25.0;type='mark';name='quiet-25'},
  @{t=27.0;type='tap';key='layout-toggle'},
  @{t=27.3;type='mark';name='split-h'},
  @{t=28.5;type='tap';key='layout-toggle'},
  @{t=28.8;type='mark';name='split-v'},
  @{t=30.0;type='tap';key='layout-toggle'},
  @{t=30.3;type='mark';name='split-off'},
  @{t=31.5;type='tap';key='tab-ssh-2'},
  @{t=32.0;type='tap';key='ssh-input'},
  @{t=32.3;type='paste';text='echo IDLE-AFTER-SPLIT'},
  @{t=32.6;type='tap';key='ssh-send'},
  @{t=32.8;type='mark';name='idle-split-sent'},
  @{t=34.0;type='tap';key='tab-ssh-1'},
  @{t=35.0;type='tap';key='ssh-resize'},
  @{t=35.3;type='mark';name='resize-1'},
  @{t=37.5;type='tap';key='ssh-resize'},
  @{t=37.8;type='mark';name='resize-2'},
  @{t=39.0;type='tap';key='ssh-input'},
  @{t=39.3;type='paste';text='echo AFTER-RESIZE'},
  @{t=39.6;type='tap';key='ssh-send'},
  @{t=39.8;type='mark';name='after-resize-sent'},
  @{t=42.0;type='mark';name='end'}
)
$script = Join-Path $root 'script.json'
[IO.File]::WriteAllText($script, (ConvertTo-Json -InputObject $events -Depth 5), (New-Object System.Text.UTF8Encoding -ArgumentList $false))
$env:SKYLIGHT_HOME = $appHome
$env:SKYLIGHT_INSTANCE = 'followup-main'
$env:SKYLIGHT_P1_METRICS = '1'
$env:SKYLIGHT_R3_FRAME_LOG = (Join-Path $out 'frames.csv')
$env:SKYLIGHT_STDERR_LOG = '1'
$script:sw.Restart()
$p = Start-Process -FilePath $exe -ArgumentList @('--window-script', $script) -PassThru -RedirectStandardOutput (Join-Path $out 'stdout.log') -RedirectStandardError (Join-Path $out 'stderr.log')
Log "launch pid=$($p.Id)"
$hwnd = 0
for ($i=0; $i -lt 200; $i++) {
  $hwnd = [WinMain2]::Find([uint32]$p.Id, 'Skylight')
  if ($hwnd -ne 0) { break }
  Start-Sleep -Milliseconds 50
}
if ($hwnd -eq 0) { throw 'no window' }
Log "window-found hwnd=$hwnd"
[void][WinMain2]::ShowWindow([IntPtr]$hwnd, 5)
[void][WinMain2]::SetForegroundWindow([IntPtr]$hwnd)
[void][WinMain2]::SetWindowPos([IntPtr]$hwnd, [IntPtr](-1), 0, 0, 0, 0, 3)
Log 'window-topmost'
$disc = $null
for ($i=0; $i -lt 200; $i++) {
  $f = Get-ChildItem -LiteralPath (Join-Path $appHome 'skylight') -Filter 'host-*.json' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { $disc = $f; break }
  Start-Sleep -Milliseconds 50
}
if (-not $disc) { throw 'no discovery' }
$j = Get-Content -LiteralPath $disc.FullName -Raw | ConvertFrom-Json
$baseUrl = $j.url; $token = $j.token; $hostPid = $j.pid
Log "host-disc pid=$hostPid url=$baseUrl"
function RpcRaw([string]$action, $paramsObj) {
  $body = @{ action = $action; params = $paramsObj; client = @{ kind = 'shell' } } | ConvertTo-Json -Compress -Depth 8
  try {
    $req = [System.Net.HttpWebRequest]::Create($baseUrl + '/rpc')
    $req.Method = 'POST'; $req.KeepAlive = $false; $req.ContentType = 'application/json'
    $req.Headers.Add('x-skylight-token', $token); $req.Timeout = 15000
    $bytes = [Text.Encoding]::UTF8.GetBytes($body); $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
    $resp = $req.GetResponse(); $sr = New-Object IO.StreamReader($resp.GetResponseStream())
    $txt = $sr.ReadToEnd(); $sr.Close(); $resp.Close(); return $txt
  } catch { return ('{"ok":false,"transport_error":"' + $_.Exception.Message.Replace('"',"'") + '"}') }
}
$ok = $false
for ($i=0; $i -lt 100; $i++) { $h = RpcRaw 'host.status' @{}; if ($h -match '"ok":true') { $ok = $true; break }; Start-Sleep -Milliseconds 100 }
Log "host-rpc-ready=$ok"
$common = @{ host = '127.0.0.1'; port = 2223; user = 'a001'; identityFile = 'C:\Users\Administrator\.ssh\mac_id_ed25519' }
$pBusy = $common.Clone(); $pBusy.name = 'mac-busy'
$r1 = RpcRaw 'ssh.open' $pBusy
[IO.File]::WriteAllText((Join-Path $out 'open-ssh-1.json'), $r1, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
Log ('open1=' + $r1.Substring(0, [Math]::Min(100, $r1.Length)))
$pIdle = $common.Clone(); $pIdle.name = 'mac-idle'
$r2 = RpcRaw 'ssh.open' $pIdle
[IO.File]::WriteAllText((Join-Path $out 'open-ssh-2.json'), $r2, (New-Object System.Text.UTF8Encoding -ArgumentList $false))
Log ('open2=' + $r2.Substring(0, [Math]::Min(100, $r2.Length)))
$stdoutPath = Join-Path $out 'stdout.log'
$seenLines = 0
$marks = @{}
$seen = @{}
$done = $false
$didExternal = $false
$deadline = $script:sw.ElapsedMilliseconds + 75000
while (-not $done -and $script:sw.ElapsedMilliseconds -lt $deadline) {
  if (Test-Path $stdoutPath) {
    $all = ''
    $fs = [IO.File]::Open($stdoutPath, 'Open', 'Read', 'ReadWrite')
    try { $sr = New-Object IO.StreamReader($fs); $all = $sr.ReadToEnd() } finally { $fs.Close() }
    $lines = @($all -split "`n" | Where-Object { $_ -ne '' })
    if ($lines.Count -gt $seenLines) {
      for ($idx = $seenLines; $idx -lt $lines.Count; $idx++) {
        $ln = [string]$lines[$idx]
        Log ('stdout: ' + $ln.Trim())
        if ($ln -match '^rune-mark (\S+) ') { $marks[$Matches[1]] = $script:sw.ElapsedMilliseconds }
        if ($ln -match '^rune-script-done') { $done = $true }
      }
      $seenLines = $lines.Count
    }
  }
  if (-not $didExternal -and $marks.ContainsKey('back-to-busy') -and ($script:sw.ElapsedMilliseconds - $marks['back-to-busy']) -ge 800) {
    $didExternal = $true
    Log 'external-sequence-start'
    [void][WinMain2]::ShowWindow([IntPtr]$hwnd, 6)
    Log ("action=minimize iconic=" + [WinMain2]::IsIconic([IntPtr]$hwnd))
    Start-Sleep -Milliseconds 4000
    [void][WinMain2]::ShowWindow([IntPtr]$hwnd, 9)
    Log ("action=restore iconic=" + [WinMain2]::IsIconic([IntPtr]$hwnd))
    Start-Sleep -Milliseconds 1200
    [void][WinMain2]::SetWindowPos([IntPtr]$hwnd, [IntPtr](-2), 0, 0, 1024, 700, 0x0006)
    $r = New-Object WinMain2+RECT; [void][WinMain2]::GetWindowRect([IntPtr]$hwnd, [ref]$r)
    Log "action=resize-1024x700 rect=$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
    Start-Sleep -Milliseconds 2000
    [void][WinMain2]::SetWindowPos([IntPtr]$hwnd, [IntPtr](-2), 0, 0, 1280, 820, 0x0006)
    $r = New-Object WinMain2+RECT; [void][WinMain2]::GetWindowRect([IntPtr]$hwnd, [ref]$r)
    Log "action=resize-1280x820 rect=$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
    Start-Sleep -Milliseconds 1200
    [void][WinMain2]::ShowWindow([IntPtr]$hwnd, 3)
    $r = New-Object WinMain2+RECT; [void][WinMain2]::GetWindowRect([IntPtr]$hwnd, [ref]$r)
    Log "action=maximize rect=$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
    Start-Sleep -Milliseconds 1500
    [void][WinMain2]::ShowWindow([IntPtr]$hwnd, 9)
    $r = New-Object WinMain2+RECT; [void][WinMain2]::GetWindowRect([IntPtr]$hwnd, [ref]$r)
    Log "action=restore-from-max rect=$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
    Start-Sleep -Milliseconds 1500
    Log 'external-sequence-end'
  }
  if (-not $didExternal) {
    $s2 = RpcRaw 'ssh.snapshot' @{ sessionId = 'ssh-2'; maxRows = 40; maxChars = 8000 }
    $jo = $s2 | ConvertFrom-Json
    if ($jo.ok) {
      foreach ($tag in 'IDLE-PING-1','IDLE-PING-2') {
        if (-not $seen.ContainsKey($tag) -and ($jo.value.lines -contains $tag)) { $seen[$tag] = $script:sw.ElapsedMilliseconds; Log ("seen-output $tag at ms=" + $seen[$tag]) }
      }
    } else { Log ('snapshot-poll-error ' + $s2.Substring(0,[Math]::Min(120,$s2.Length))) }
  } elseif (-not $seen.ContainsKey('IDLE-AFTER-SPLIT')) {
    $s2 = RpcRaw 'ssh.snapshot' @{ sessionId = 'ssh-2'; maxRows = 40; maxChars = 8000 }
    $jo = $s2 | ConvertFrom-Json
    if ($jo.ok -and ($jo.value.lines -contains 'IDLE-AFTER-SPLIT')) { $seen['IDLE-AFTER-SPLIT'] = $script:sw.ElapsedMilliseconds; Log ("seen-output IDLE-AFTER-SPLIT at ms=" + $seen['IDLE-AFTER-SPLIT']) }
  }
  Start-Sleep -Milliseconds 120
}
Log "loop-exit done=$done elapsed=$($script:sw.ElapsedMilliseconds)"
Start-Sleep -Milliseconds 1500
$cap = [ordered]@{}
$cap['sessions-list-end'] = RpcRaw 'sessions.list' @{}
$cap['ssh1-snapshot-end'] = RpcRaw 'ssh.snapshot' @{ sessionId='ssh-1'; maxRows=60; maxChars=20000 }
$cap['ssh2-snapshot-end'] = RpcRaw 'ssh.snapshot' @{ sessionId='ssh-2'; maxRows=60; maxChars=20000 }
$cap['ssh1-transcript-end'] = RpcRaw 'ssh.read' @{ sessionId='ssh-1'; mode='transcript'; limit=100000 }
$cap['ssh2-transcript-end'] = RpcRaw 'ssh.read' @{ sessionId='ssh-2'; mode='transcript'; limit=100000 }
$cap['ssh1-archive-now'] = RpcRaw 'ssh.archive.now' @{ sessionId='ssh-1' }
$cap['ssh2-archive-now'] = RpcRaw 'ssh.archive.now' @{ sessionId='ssh-2' }
$cap['ssh1-archive-get'] = RpcRaw 'ssh.archive.get' @{ sessionId='ssh-1' }
$cap['ssh2-archive-get'] = RpcRaw 'ssh.archive.get' @{ sessionId='ssh-2' }
$cap['sessions-list-after-archive'] = RpcRaw 'sessions.list' @{}
foreach ($k in $cap.Keys) {
  [IO.File]::WriteAllText((Join-Path $out ($k + '.json')), $cap[$k], (New-Object System.Text.UTF8Encoding -ArgumentList $false))
  Log ("saved $k bytes=" + $cap[$k].Length)
}
Log ('seen-tags=' + (($seen.GetEnumerator() | ForEach-Object { $_.Key + ':' + $_.Value }) -join ','))
Log ('markers=' + (($marks.GetEnumerator() | Sort-Object Value | ForEach-Object { $_.Key + ':' + $_.Value }) -join ','))
foreach ($sid in 'ssh-1','ssh-2') {
  $cl = RpcRaw 'sessions.close' @{ sessionId=$sid }
  Log ("close-session $sid " + $cl.Substring(0,[Math]::Min(120,$cl.Length)))
}
Start-Sleep -Milliseconds 800
$closed = $p.CloseMainWindow()
Log "close-window=$closed"
if (-not $p.WaitForExit(10000)) { Log 'app-exit-timeout-kill-own'; Stop-Process -Id $p.Id -Force } else { Log 'app-exited' }
for ($i=0; $i -lt 60; $i++) { if (-not (Get-Process -Id $hostPid -ErrorAction SilentlyContinue)) { Log 'host-exited'; break }; Start-Sleep -Milliseconds 200 }
if (Get-Process -Id $hostPid -ErrorAction SilentlyContinue) { Log 'host-still-alive' }
Log 'runner-done'
} catch {
  Log ('FATAL ' + $_.Exception.Message + ' line=' + $_.InvocationInfo.ScriptLineNumber + ' at=' + $_.InvocationInfo.Line)
  if ($p -ne $null -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  if ($hostPid -ne 0) { $hp = Get-CimInstance Win32_Process -Filter "ProcessId=$hostPid" -ErrorAction SilentlyContinue; if ($hp -and $hp.CommandLine -like '*followup-main*') { Stop-Process -Id $hostPid -Force } }
  exit 1
}
