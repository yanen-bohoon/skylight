# B1 release E2E: isolated release directory with bundled Node, no system Node on PATH.
# Covers: Rune spawn/close (owned), Host single-instance, Rune attach/reconnect, MCP stdio
# initialize/tools/call, CLI status, and missing-runtime fail-closed UI.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File b1-release-e2e.ps1 `
#     -Exe 'D:\rune-b1-release\mingchuang\mingchuang.exe' `
#     -Node 'D:\rune-b1-release\mingchuang\runtime\node.exe' `
#     -Install 'D:\rune-b1-release\mingchuang' `
#     -WorkRoot 'D:\rune-b1-release\mingchuang\e2e-data'
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Node,
  [Parameter(Mandatory = $true)][string]$Install,
  [Parameter(Mandatory = $true)][string]$WorkRoot,
  [string]$WindowTitle = 'Skylight Prototype'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class B1RelWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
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
[void][B1RelWin]::SetProcessDpiAwarenessContext([IntPtr](-4))

$results = [ordered]@{}
$failures = New-Object System.Collections.Generic.List[string]
function Check([bool]$condition, [string]$name) {
  if (-not $condition) { $script:failures.Add($name) }
}
function Norm([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}
function WaitDiscovery([string]$hostHome, [int]$seconds) {
  $dir = Join-Path $hostHome 'skylight'
  for ($i = 0; $i -lt ($seconds * 10); $i++) {
    $files = @(Get-ChildItem -LiteralPath $dir -Filter 'host-*.json' -ErrorAction SilentlyContinue)
    if ($files.Count -gt 0) {
      $file = $files | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      $raw = Get-Content -LiteralPath $file.FullName -Raw
      try { $d = $raw | ConvertFrom-Json } catch { $d = $null }
      if ($null -ne $d -and [int]$d.pid -gt 0) { return @{ Data = $d; File = $file.FullName; Count = $files.Count } }
    }
    Start-Sleep -Milliseconds 100
  }
  return $null
}
function HostFacts([int]$hostPid) {
  $row = Get-CimInstance Win32_Process -Filter "ProcessId = $hostPid" -ErrorAction SilentlyContinue
  if ($null -eq $row) { return $null }
  return @{ Exe = [string]$row.ExecutablePath; CommandLine = [string]$row.CommandLine }
}
function SaveShot([int]$runePid, [string]$path) {
  for ($i = 0; $i -lt 100; $i++) {
    if ((Get-Process -Id $runePid -ErrorAction SilentlyContinue) -eq $null) { return $false }
    $handle = [B1RelWin]::Find([uint32]$runePid, $WindowTitle)
    if ($handle -ne 0) { break }
    Start-Sleep -Milliseconds 100
  }
  if ($handle -eq 0) { return $false }
  [void][B1RelWin]::SetForegroundWindow([IntPtr]$handle)
  Start-Sleep -Milliseconds 600
  $l = 0; $t = 0; $r = 0; $b = 0
  if (-not [B1RelWin]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { return $false }
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $x = [Math]::Max($l, $bounds.Left); $y = [Math]::Max($t, $bounds.Top)
  $w = [Math]::Min($r, $bounds.Right) - $x; $h = [Math]::Min($b, $bounds.Bottom) - $y
  if ($w -le 0 -or $h -le 0) { return $false }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  return $true
}
function Stop-Rune([System.Diagnostics.Process]$p, [int]$seconds) {
  $closed = $false
  try {
    if (-not $p.HasExited) {
      for ($i = 0; $i -lt 150; $i++) {
        if ($p.HasExited -or $p.MainWindowHandle -ne 0) { break }
        Start-Sleep -Milliseconds 100
      }
      $closed = $p.CloseMainWindow()
    }
  } catch { $closed = $false }
  $exited = $p.WaitForExit($seconds * 1000)
  if (-not $exited) { try { Stop-Process -Id $p.Id -Force } catch {} }
  return @{ Closed = $closed; Exited = $exited }
}
function Run-Node([string]$arguments, [string]$stdinText, [int]$timeoutMs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = $arguments
  $psi.WorkingDirectory = $Install
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  if ($null -ne $stdinText) { $p.StandardInput.Write($stdinText) }
  $p.StandardInput.Close()
  $stdout = $p.StandardOutput.ReadToEnd()
  $stderr = $p.StandardError.ReadToEnd()
  if (-not $p.WaitForExit($timeoutMs)) { try { $p.Kill() } catch {}; throw 'node command timed out' }
  return @{ Code = $p.ExitCode; Out = $stdout; Err = $stderr }
}

try {
  New-Item -ItemType Directory -Force -Path $WorkRoot | Out-Null
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  Remove-Item Env:SKYLIGHT_SOURCE -ErrorAction SilentlyContinue
  Remove-Item Env:SKYLIGHT_PERF_FEED -ErrorAction SilentlyContinue
  Remove-Item Env:SKYLIGHT_INSTANCE -ErrorAction SilentlyContinue
  $systemNode = Get-Command node -ErrorAction SilentlyContinue
  $results.SystemNodeOnPath = [bool]$systemNode
  $results.Path = $env:PATH
  $results.NodeVersion = (& $Node --version).Trim()
  Check ($null -eq $systemNode) 'system node must be absent from PATH'
  Check ($results.NodeVersion -eq 'v24.15.0') 'bundled node version'

  # ---------------------------------------------------------------- A. owned spawn/close
  $homeA = Join-Path $WorkRoot 'spawn home'
  Remove-Item -LiteralPath $homeA -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $homeA | Out-Null
  $env:SKYLIGHT_HOME = $homeA
  $runeA = Start-Process -FilePath $Exe -PassThru
  $discA = WaitDiscovery $homeA 40
  if ($null -eq $discA) { throw 'A: Rune did not spawn a Host' }
  $factsA = HostFacts ([int]$discA.Data.pid)
  $shotA = SaveShot $runeA.Id (Join-Path $WorkRoot 'release-spawn.png')
  $entryA = Join-Path $Install 'app\main.mjs'
  $exeOk = $null -ne $factsA -and (Norm $factsA.Exe) -eq (Norm $Node)
  $entryOk = $null -ne $factsA -and $factsA.CommandLine.Contains($entryA)
  $shellOk = $null -ne $factsA -and $factsA.CommandLine.Contains('--shell=never')
  $instanceOk = $null -ne $factsA -and -not $factsA.CommandLine.Contains('--instance=')
  $closeA = Stop-Rune $runeA 20
  $hostAExited = $false
  for ($i = 0; $i -lt 150; $i++) {
    if ($null -eq (Get-Process -Id ([int]$discA.Data.pid) -ErrorAction SilentlyContinue)) { $hostAExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $hostAExited) { try { Stop-Process -Id ([int]$discA.Data.pid) -Force } catch {} }
  $results.OwnedSpawn = [ordered]@{
    HostPid = [int]$discA.Data.pid; DiscoveryCount = $discA.Count
    HostExe = $factsA.Exe; HostCommandLine = $factsA.CommandLine
    ExeIsBundled = $exeOk; EntryIsBundled = $entryOk; ShellNever = $shellOk; NoInstanceArg = $instanceOk
    Screenshot = $shotA; CloseMainWindow = $closeA.Closed; RuneExited = $closeA.Exited; HostExited = $hostAExited
  }
  Check $exeOk 'owned host uses bundled node.exe'
  Check $entryOk 'owned host entry under install'
  Check $shellOk 'owned host uses --shell=never'
  Check $instanceOk 'normal entry has no --instance'
  Check $shotA 'owned spawn screenshot'
  Check $closeA.Exited 'Rune exits on close'
  Check $hostAExited 'owned Host exits on close'

  # ---------------------------------------------------------------- B. attach/MCP/CLI/single-instance
  $homeB = Join-Path $WorkRoot 'attach home'
  Remove-Item -LiteralPath $homeB -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $homeB | Out-Null
  $env:SKYLIGHT_HOME = $homeB
  $hostEntry = Join-Path $Install 'app\main.mjs'
  $hostArgs = '"' + $hostEntry + '" --shell=never'
  $hostOut = Join-Path $WorkRoot 'attach-host.out.log'
  $hostErr = Join-Path $WorkRoot 'attach-host.err.log'
  $hostB = Start-Process -FilePath $Node -ArgumentList $hostArgs -WorkingDirectory $Install -PassThru -WindowStyle Hidden -RedirectStandardOutput $hostOut -RedirectStandardError $hostErr
  $discB = WaitDiscovery $homeB 30
  if ($null -eq $discB) { throw 'B: external Host did not start' }
  Check ([int]$discB.Data.pid -eq $hostB.Id) 'discovery pid is external host'

  $secondOut = Join-Path $WorkRoot 'second-host.out.log'
  $secondErr = Join-Path $WorkRoot 'second-host.err.log'
  $second = Start-Process -FilePath $Node -ArgumentList $hostArgs -WorkingDirectory $Install -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $secondOut -RedirectStandardError $secondErr
  $secondExit = $second.ExitCode
  $discB2 = WaitDiscovery $homeB 3
  Check ($secondExit -eq 2) 'second Host loses pipe lock with exit 2'
  Check ($null -ne $discB2 -and $discB2.Count -eq 1 -and [int]$discB2.Data.pid -eq $hostB.Id) 'single discovery/host pid'

  $mcpInput = @(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"b1-release","version":"0.1"}}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"serial_status","arguments":{"project":"b1-release"}}}'
  ) -join "`n"
  $mcp = Run-Node ('"' + (Join-Path $Install 'mcp\proxy.mjs') + '" --agent-name b1-release') ($mcpInput + "`n") 45000
  $mcpOut = Join-Path $WorkRoot 'mcp-stdio.jsonl'
  Set-Content -LiteralPath $mcpOut -Value $mcp.Out -Encoding UTF8
  Set-Content -LiteralPath (Join-Path $WorkRoot 'mcp-stdio.err.log') -Value $mcp.Err -Encoding UTF8
  $mcpLines = @($mcp.Out -split "`n" | Where-Object { $_.Trim() -ne '' } | ForEach-Object { $_ | ConvertFrom-Json })
  $initMsg = $mcpLines | Where-Object { $_.id -eq 1 } | Select-Object -First 1
  $toolsMsg = $mcpLines | Where-Object { $_.id -eq 2 } | Select-Object -First 1
  $callMsg = $mcpLines | Where-Object { $_.id -eq 3 } | Select-Object -First 1
  $toolCount = 0
  if ($null -ne $toolsMsg -and $null -ne $toolsMsg.result.tools) { $toolCount = @($toolsMsg.result.tools).Count }
  $callText = ''
  if ($null -ne $callMsg -and $null -ne $callMsg.result.content) { $callText = [string]$callMsg.result.content[0].text }
  $callOk = $callText.Contains('"ok":true')
  $results.Mcp = [ordered]@{
    ExitCode = $mcp.Code; Init = ($null -ne $initMsg); ToolCount = $toolCount
    StatusCallOk = $callOk; StatusCall = $callText; Stdout = $mcpOut
  }
  Check ($mcp.Code -eq 0) 'MCP proxy exit 0'
  Check ($null -ne $initMsg) 'MCP initialize response'
  Check ($toolCount -eq 12) 'MCP tools/list has 12 tools'
  Check $callOk 'MCP serial_status call reaches Host'

  $cli = Run-Node ('"' + (Join-Path $Install 'scripts\serial-cli.mjs') + '" status') $null 30000
  Set-Content -LiteralPath (Join-Path $WorkRoot 'cli-status.log') -Value ($cli.Out + $cli.Err) -Encoding UTF8
  $cliJson = $null
  try { $cliJson = ($cli.Out -split "`n" | Where-Object { $_.Trim() -ne '' } | Select-Object -First 1) | ConvertFrom-Json } catch {}
  $cliOk = $cli.Code -eq 0 -and $null -ne $cliJson -and $cliJson.ok -eq $true
  $results.Cli = [ordered]@{ ExitCode = $cli.Code; Ok = $cliOk; Output = $cli.Out.Trim() }
  Check $cliOk 'CLI status reaches Host'

  $runeB = Start-Process -FilePath $Exe -PassThru
  $shotB = SaveShot $runeB.Id (Join-Path $WorkRoot 'release-attach.png')
  $discB3 = WaitDiscovery $homeB 3
  $attached = $null -ne $discB3 -and $discB3.Count -eq 1 -and [int]$discB3.Data.pid -eq $hostB.Id
  $hostAliveBefore = $null -ne (Get-Process -Id $hostB.Id -ErrorAction SilentlyContinue)
  $closeB = Stop-Rune $runeB 20
  Start-Sleep -Milliseconds 800
  $hostAliveAfter = $null -ne (Get-Process -Id $hostB.Id -ErrorAction SilentlyContinue)
  $results.Attach = [ordered]@{
    HostPid = $hostB.Id; DiscoveryCount = $discB3.Count; SameHost = $attached
    Screenshot = $shotB; RuneExited = $closeB.Exited
    HostAliveBeforeClose = $hostAliveBefore; HostAliveAfterClose = $hostAliveAfter
  }
  Check $attached 'Rune attaches without spawning a second Host'
  Check $closeB.Exited 'attached Rune exits on close'
  Check $hostAliveAfter 'attached Host survives Rune close'

  $headers = @{ 'x-skylight-token' = $discB.Data.token }
  $body = '{"action":"host.shutdown","params":{"reason":"b1-release-e2e"},"client":{"kind":"shell"}}'
  $answer = Invoke-RestMethod -Uri ($discB.Data.url + '/rpc') -Method Post -Headers $headers -ContentType 'application/json' -Body $body
  $hostBExited = $false
  for ($i = 0; $i -lt 150; $i++) {
    if ($null -eq (Get-Process -Id $hostB.Id -ErrorAction SilentlyContinue)) { $hostBExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $hostBExited) { try { Stop-Process -Id $hostB.Id -Force } catch {} }
  $results.ExternalHostShutdown = [ordered]@{ Answer = ($answer | ConvertTo-Json -Compress); Exited = $hostBExited }
  Check $hostBExited 'external Host stops on host.shutdown'

  # ---------------------------------------------------------------- C. missing runtime fails closed
  $missingDir = Join-Path $WorkRoot 'missing runtime'
  Remove-Item -LiteralPath $missingDir -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $missingDir | Out-Null
  $missingExe = Join-Path $missingDir 'mingchuang.exe'
  Copy-Item -LiteralPath $Exe -Destination $missingExe
  $homeC = Join-Path $WorkRoot 'missing home'
  Remove-Item -LiteralPath $homeC -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $homeC | Out-Null
  $env:SKYLIGHT_HOME = $homeC
  $runeC = Start-Process -FilePath $missingExe -PassThru
  Start-Sleep -Milliseconds 2500
  $shotC = SaveShot $runeC.Id (Join-Path $WorkRoot 'release-missing-runtime.png')
  $discC = WaitDiscovery $homeC 2
  $closeC = Stop-Rune $runeC 20
  $results.MissingRuntime = [ordered]@{
    DiscoveryCount = $(if ($null -eq $discC) { 0 } else { $discC.Count })
    Screenshot = $shotC; RuneExited = $closeC.Exited
  }
  Check ($null -eq $discC) 'missing runtime spawns no Host'
  Check $shotC 'missing runtime screenshot'

  $results.Failures = @($failures)
  $results.Pass = ($failures.Count -eq 0)
} catch {
  $results.Error = $_.Exception.Message
  $results.Failures = @($failures)
  $results.Pass = $false
} finally {
  $results | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $WorkRoot 'release-e2e.json') -Encoding UTF8
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue
}
$results | ConvertTo-Json -Depth 8
if (-not $results.Pass) { exit 1 }
