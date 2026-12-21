param(
  [string]$PackageRoot = '',
  [string]$InstallRoot = 'D:\rune-b7-install',
  [string]$EvidenceOut = '',
  [switch]$KeepDirs
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class B7E2EWin {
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
[void][B7E2EWin]::SetProcessDpiAwarenessContext([IntPtr](-4))

# B7 acceptance E2E: package inspection, isolated install, Rune startup with bundled runtime,
# MCP/CLI/ABI, existing-data read, uninstall, rollback. ASCII-only source.
$exeName = [string][char]0x660E + [char]0x7A97 + '.exe'
$appName = [string][char]0x660E + [char]0x7A97
if ([string]::IsNullOrWhiteSpace($PackageRoot)) {
  $PackageRoot = 'D:\rune-b7-release\' + $appName + ' 0.4.0 ' + [char]0x6B63 + [char]0x5F0F + [char]0x5305
}
$installAName = $appName + ' ' + [char]0x5B89 + [char]0x88C5 + [char]0x9A8C + [char]0x8BC1   # install verification
$installBName = $appName + ' ' + [char]0x56DE + [char]0x6EDA + [char]0x9A8C + [char]0x8BC1   # rollback verification
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = [IO.Path]::GetFullPath((Join-Path $scriptDir '..\..\..'))
if ([string]::IsNullOrWhiteSpace($EvidenceOut)) {
  $EvidenceOut = Join-Path $repo 'deliverables\rune-prototype\evidence\b7'
}
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
function Write-Text([string]$path, [string]$text) {
  $parent = Split-Path -Parent $path
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  [IO.File]::WriteAllText($path, $text, $script:utf8)
}
function Norm([string]$path) {
  return [IO.Path]::GetFullPath($path).TrimEnd([char[]]@('\', '/'))
}

$results = [ordered]@{ startedAt = (Get-Date).ToString('o'); checks = @(); failures = @() }
$failures = [System.Collections.Generic.List[string]]::new()
function Check([bool]$condition, [string]$name) {
  $script:results.checks += [ordered]@{ name = $name; ok = [bool]$condition }
  if (-not $condition) { $script:failures.Add($name) }
}
function Save-Json([string]$path, $value) {
  Write-Text $path ($value | ConvertTo-Json -Depth 10)
}

function Wait-Discovery([string]$hostHome, [int]$seconds) {
  $dir = Join-Path $hostHome 'skylight'
  for ($i = 0; $i -lt ($seconds * 10); $i++) {
    $files = @(Get-ChildItem -LiteralPath $dir -Filter 'host-*.json' -ErrorAction SilentlyContinue)
    if ($files.Count -gt 0) {
      $file = $files | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      $raw = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8
      try { $data = $raw | ConvertFrom-Json } catch { $data = $null }
      if ($null -ne $data -and [int]$data.pid -gt 0) { return @{ Data = $data; File = $file.FullName; Count = $files.Count } }
    }
    Start-Sleep -Milliseconds 100
  }
  return $null
}
function Host-Facts([int]$hostPid) {
  $row = Get-CimInstance Win32_Process -Filter "ProcessId = $hostPid" -ErrorAction SilentlyContinue
  if ($null -eq $row) { return $null }
  return @{ Exe = [string]$row.ExecutablePath; CommandLine = [string]$row.CommandLine }
}
function Save-Shot([int]$runePid, [string]$path) {
  $handle = 0
  for ($i = 0; $i -lt 120; $i++) {
    if ($null -eq (Get-Process -Id $runePid -ErrorAction SilentlyContinue)) { return $null }
    $handle = [B7E2EWin]::Find([uint32]$runePid, 'Skylight')
    if ($handle -ne 0) { break }
    Start-Sleep -Milliseconds 100
  }
  if ($handle -eq 0) { return $null }
  [void][B7E2EWin]::SetForegroundWindow([IntPtr]$handle)
  Start-Sleep -Milliseconds 700
  $l = 0; $t = 0; $r = 0; $b = 0
  if (-not [B7E2EWin]::Rect($handle, [ref]$l, [ref]$t, [ref]$r, [ref]$b)) { return $null }
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $x = [Math]::Max($l, $bounds.Left); $y = [Math]::Max($t, $bounds.Top)
  $w = [Math]::Min($r, $bounds.Right) - $x; $h = [Math]::Min($b, $bounds.Bottom) - $y
  if ($w -le 0 -or $h -le 0) { return $null }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  return [ordered]@{ ok = $true; left = $l; top = $t; right = $r; bottom = $b; width = ($r - $l); height = ($b - $t) }
}
function Stop-Rune([System.Diagnostics.Process]$process, [int]$seconds) {
  $closed = $false
  try {
    if (-not $process.HasExited) {
      for ($i = 0; $i -lt 150; $i++) {
        if ($process.HasExited -or $process.MainWindowHandle -ne 0) { break }
        Start-Sleep -Milliseconds 100
      }
      $closed = $process.CloseMainWindow()
    }
  } catch { $closed = $false }
  $exited = $process.WaitForExit($seconds * 1000)
  if (-not $exited) { try { Stop-Process -Id $process.Id -Force } catch {} }
  return [ordered]@{ closed = $closed; exited = $exited }
}
function Run-Node([string]$nodePath, [string]$arguments, [string]$stdinText, [int]$timeoutMs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodePath
  $psi.Arguments = $arguments
  $psi.WorkingDirectory = $installA
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($psi)
  if ($null -ne $stdinText) { $process.StandardInput.Write($stdinText) }
  $process.StandardInput.Close()
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  if (-not $process.WaitForExit($timeoutMs)) { try { $process.Kill() } catch {}; throw 'node command timed out' }
  return [ordered]@{ code = $process.ExitCode; out = $stdout; err = $stderr }
}
function Invoke-Rpc([string]$url, [string]$token, [string]$action, [string]$paramsJson) {
  $headers = @{ 'x-skylight-token' = $token }
  $body = '{"action":"' + $action + '","params":' + $paramsJson + ',"client":{"kind":"shell"}}'
  return Invoke-RestMethod -Uri ($url + '/rpc') -Method Post -Headers $headers -ContentType 'application/json' -Body $body
}
function Hash-Files([string[]]$paths) {
  $map = [ordered]@{}
  foreach ($path in $paths) {
    $map[$path] = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower()
  }
  return $map
}

$work = Join-Path $InstallRoot 'work'
$installA = Join-Path $InstallRoot $installAName
$installB = Join-Path $InstallRoot $installBName
$desktopDir = Join-Path $InstallRoot 'desktop'
$startMenuDir = Join-Path $InstallRoot 'startmenu'

try {
  New-Item -ItemType Directory -Path $EvidenceOut -Force | Out-Null
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  Remove-Item Env:SKYLIGHT_SOURCE -ErrorAction SilentlyContinue
  Remove-Item Env:SKYLIGHT_INSTANCE -ErrorAction SilentlyContinue
  Remove-Item Env:SKYLIGHT_PERF_FEED -ErrorAction SilentlyContinue
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue
  $systemNode = Get-Command node -ErrorAction SilentlyContinue
  $results.environment = [ordered]@{
    path = $env:PATH
    systemNodeOnPath = [bool]$systemNode
    packageRoot = $PackageRoot
    installRoot = $InstallRoot
    evidence = $EvidenceOut
  }
  Check ($null -eq $systemNode) 'PATH has no system Node'

  # ---------------------------------------------------------------- A. package inspection
  $payload = Join-Path $PackageRoot 'payload'
  $manifestPath = Join-Path $PackageRoot 'package-manifest.json'
  Check (Test-Path -LiteralPath (Join-Path $payload $exeName) -PathType Leaf) 'payload has the Rune executable'
  Check (Test-Path -LiteralPath (Join-Path $payload 'runtime\node.exe') -PathType Leaf) 'payload has bundled runtime/node.exe'
  Check (Test-Path -LiteralPath (Join-Path $payload 'runtime\LICENSE') -PathType Leaf) 'payload has the Node LICENSE'
  Check (Test-Path -LiteralPath (Join-Path $payload 'app\main.mjs') -PathType Leaf) 'payload has app/main.mjs'
  Check (Test-Path -LiteralPath (Join-Path $payload 'host\actions.js') -PathType Leaf) 'payload has host/'
  Check (Test-Path -LiteralPath (Join-Path $payload 'mcp\proxy.mjs') -PathType Leaf) 'payload has mcp/proxy.mjs'
  Check (Test-Path -LiteralPath (Join-Path $payload 'scripts\serial-cli.mjs') -PathType Leaf) 'payload has scripts/serial-cli.mjs'
  Check (Test-Path -LiteralPath (Join-Path $payload 'node_modules\serialport') -PathType Container) 'payload has production node_modules/serialport'
  Check (Test-Path -LiteralPath (Join-Path $payload 'node_modules\ssh2') -PathType Container) 'payload has production node_modules/ssh2'
  Check (Test-Path -LiteralPath (Join-Path $payload 'node_modules\koffi') -PathType Container) 'payload has production node_modules/koffi'
  Check (Test-Path -LiteralPath (Join-Path $payload 'node_modules\ws') -PathType Container) 'payload has production node_modules/ws'
  Check (Test-Path -LiteralPath (Join-Path $payload 'icon\icon.ico') -PathType Leaf) 'payload has the shortcut icon'

  $forbiddenPaths = @(
    (Join-Path $payload 'shell'),
    (Join-Path $payload 'client.js'),
    (Join-Path $payload 'client-src'),
    (Join-Path $payload 'node_modules\electron'),
    (Join-Path $payload 'node_modules\electron-builder'),
    (Join-Path $payload 'scripts\build-client.mjs')
  )
  foreach ($forbidden in $forbiddenPaths) {
    Check (-not (Test-Path -LiteralPath $forbidden)) ("payload has no " + $forbidden.Substring($payload.Length).TrimStart('\'))
  }
  $electronExes = @(Get-ChildItem -LiteralPath $payload -Recurse -File -Filter 'electron.exe' -ErrorAction SilentlyContinue)
  Check ($electronExes.Count -eq 0) 'payload has no electron.exe'

  $payloadPkg = Get-Content -LiteralPath (Join-Path $payload 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  Check ($payloadPkg.type -eq 'module') 'payload package.json is an ES module package'
  Check ($payloadPkg.main -eq 'app/main.mjs') 'payload package.json main is the Host entry'

  $repoPkg = Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  Check ($repoPkg.main -eq 'app/main.mjs') 'repo package.json main is app/main.mjs'
  Check ($null -eq $repoPkg.build) 'repo package.json no longer has electron-builder config'
  Check ($null -eq $repoPkg.scripts.dev) 'repo package.json no longer has an Electron dev script'
  Check (-not ([string]$repoPkg.scripts.start).Contains('electron')) 'repo npm start does not launch Electron'
  Check (-not ([string]$repoPkg.scripts.start).Contains('shell/main.mjs')) 'repo npm start does not launch the shell'
  Check (-not (@($repoPkg.files) -contains 'client.js')) 'repo package.json files exclude client.js'
  Check (-not (@($repoPkg.files) -contains 'shell')) 'repo package.json files exclude shell/'
  Check ($null -eq $repoPkg.exports.'./client') 'repo package.json exports exclude ./client'

  # Verify every hash in the package manifest.
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $badEntries = [System.Collections.Generic.List[string]]::new()
  foreach ($entry in $manifest.files) {
    $entryPath = Join-Path $PackageRoot ($entry.path -replace '/', '\')
    if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) { $badEntries.Add('missing:' + $entry.path); continue }
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $entryPath).Hash.ToLower()
    if ($actualHash -ne $entry.sha256) { $badEntries.Add('hash:' + $entry.path) }
  }
  Check ($badEntries.Count -eq 0) 'package manifest hashes match the package tree'
  $results.package = [ordered]@{
    fileCount = $manifest.fileCount
    totalBytes = $manifest.totalBytes
    sourceHead = $manifest.sourceHead
    nodeVersion = $manifest.nodeVersion
    badEntries = $badEntries.ToArray()
  }

  # ---------------------------------------------------------------- B. isolated install
  foreach ($dir in @($installA, $installB, $desktopDir, $startMenuDir, $work)) {
    if (Test-Path -LiteralPath $dir) {
      if (-not (Norm $dir).StartsWith((Norm $InstallRoot) + '\')) { throw "refusing to clean outside InstallRoot: $dir" }
      Remove-Item -LiteralPath $dir -Recurse -Force
    }
  }
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  $installScript = Join-Path $PackageRoot 'install.ps1'
  $installOut = Join-Path $work 'install-a.json'
  $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $installProc = Start-Process -FilePath $powershellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $installScript + '"'), '-Target', ('"' + $installA + '"'), '-DesktopShortcutDir', ('"' + $desktopDir + '"'), '-StartMenuShortcutDir', ('"' + $startMenuDir + '"')) -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $installOut -RedirectStandardError (Join-Path $work 'install-a.err.log')
  $installJson = $null
  try { $installJson = Get-Content -LiteralPath $installOut -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  Check ($installProc.ExitCode -eq 0) 'installer exits 0'
  Check ($null -ne $installJson -and $installJson.ok -eq $true) 'installer reports ok'
  Check (Test-Path -LiteralPath (Join-Path $installA $exeName) -PathType Leaf) 'isolated install has the Rune executable'
  Check (Test-Path -LiteralPath (Join-Path $installA 'install-manifest.json') -PathType Leaf) 'isolated install writes install-manifest.json'
  Check ((Test-Path -LiteralPath (Join-Path $desktopDir ($appName + '.lnk'))) -and (Test-Path -LiteralPath (Join-Path $startMenuDir ($appName + '.lnk')))) 'installer creates desktop and start-menu shortcuts'
  $wsh = New-Object -ComObject WScript.Shell
  $lnk = $wsh.CreateShortcut((Join-Path $desktopDir ($appName + '.lnk')))
  $lnkTargetOk = (Norm $lnk.TargetPath) -eq (Norm (Join-Path $installA $exeName))
  $lnkIconOk = ([string]$lnk.IconLocation).StartsWith((Norm (Join-Path $installA 'icon\icon.ico')))
  Check $lnkTargetOk 'desktop shortcut targets the installed Rune executable'
  Check $lnkIconOk 'desktop shortcut uses the packaged icon'
  $payloadFileCount = @($manifest.files | Where-Object { ([string]$_.path).StartsWith('payload/') }).Count
  $installedFileCount = @(Get-ChildItem -LiteralPath $installA -Recurse -File -Force).Count
  Check ($installedFileCount -eq ($payloadFileCount + 1)) 'installed file count equals payload plus install manifest'
  foreach ($forbidden in @('shell', 'client.js', 'client-src', 'node_modules\electron', 'node_modules\electron-builder', 'scripts\build-client.mjs')) {
    Check (-not (Test-Path -LiteralPath (Join-Path $installA $forbidden))) ("install has no " + $forbidden)
  }
  $installListLines = New-Object System.Collections.Generic.List[string]
  $installListLines.Add("relative`tbytes`tsha256")
  Get-ChildItem -LiteralPath $installA -Recurse -File -Force | Sort-Object FullName | ForEach-Object {
    $relative = $_.FullName.Substring($installA.Length).TrimStart([char[]]@('\', '/')).Replace('\', '/')
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLower()
    $installListLines.Add("$relative`t$($_.Length)`t$hash")
  }
  Write-Text (Join-Path $EvidenceOut 'install-file-list.txt') (($installListLines.ToArray()) -join "`n") 
  Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $EvidenceOut 'package-manifest.json') -Force
  $results.install = [ordered]@{
    exitCode = $installProc.ExitCode
    target = $installA
    shortcuts = @($lnk.FullName)
    installedFileCount = $installedFileCount
    payloadFileCount = $payloadFileCount
    lnkTarget = [string]$lnk.TargetPath
    lnkIcon = [string]$lnk.IconLocation
  }

  # ---------------------------------------------------------------- C. normal startup: Rune + bundled Host
  $homeStart = Join-Path $work 'home-start'
  New-Item -ItemType Directory -Path $homeStart -Force | Out-Null
  $env:SKYLIGHT_HOME = $homeStart
  $startOut = Join-Path $work 'start-rune.out.log'
  $startErr = Join-Path $work 'start-rune.err.log'
  # R3 50：关窗走 P6 确认 -> 退出中 -> P12；CloseMainWindow 后由窗口脚本点「退出主机」再点 P12「退出」。
  $startupScript = Join-Path $work 'b7-startup-shutdown.json'
  Write-Text $startupScript '[{"t":30.0,"type":"tap","key":"shutdown-quit"},{"t":38.0,"type":"tap","key":"shutdown-p12-exit"}]'
  $runeStart = Start-Process -FilePath (Join-Path $installA $exeName) -ArgumentList ('--window-script "' + $startupScript + '"') -PassThru -RedirectStandardOutput $startOut -RedirectStandardError $startErr
  $disc = Wait-Discovery $homeStart 40
  if ($null -eq $disc) { throw 'A: Rune did not spawn a Host' }
  $facts = Host-Facts ([int]$disc.Data.pid)
  $bundledNode = Join-Path $installA 'runtime\node.exe'
  $hostEntry = Join-Path $installA 'app\main.mjs'
  $exeOk = $null -ne $facts -and (Norm $facts.Exe) -eq (Norm $bundledNode)
  $entryOk = $null -ne $facts -and $facts.CommandLine.Contains($hostEntry)
  $shellNever = $null -ne $facts -and $facts.CommandLine.Contains('--shell=never')
  $noInstance = $null -ne $facts -and -not $facts.CommandLine.Contains('--instance=')
  $noElectron = $null -ne $facts -and -not $facts.CommandLine.ToLower().Contains('electron')
  $shot = Save-Shot $runeStart.Id (Join-Path $EvidenceOut 'install-start.png')
  $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($runeStart.Id)" -ErrorAction SilentlyContinue)
  $childExplains = @($children | ForEach-Object {
    [ordered]@{ pid = [int]$_.ProcessId; exe = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine }
  })
  $childIsNode = @($children | Where-Object { $_.ExecutablePath -and (Norm ([string]$_.ExecutablePath)) -eq (Norm $bundledNode) }).Count -ge 1
  $closeStart = Stop-Rune $runeStart 60
  $hostExited = $false
  for ($i = 0; $i -lt 150; $i++) {
    if ($null -eq (Get-Process -Id ([int]$disc.Data.pid) -ErrorAction SilentlyContinue)) { $hostExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $hostExited) { try { Stop-Process -Id ([int]$disc.Data.pid) -Force } catch {} }
  Check $exeOk 'Host is launched by the bundled runtime/node.exe'
  Check $entryOk 'Host command line points at the installed app/main.mjs'
  Check $shellNever 'Host runs with --shell=never'
  Check $noInstance 'normal entry has no --instance'
  Check $noElectron 'Host command line has no Electron'
  Check $childIsNode 'Rune child process is the bundled Node'
  Check ($null -ne $shot -and $shot.ok) 'Rune window screenshot captured'
  Check ($null -ne $shot -and $shot.width -ge 1200 -and $shot.height -ge 700) 'Rune window has the expected geometry'
  Check $closeStart.exited 'Rune exits on window close'
  Check $hostExited 'owned Host exits on Rune close'
  Save-Json (Join-Path $EvidenceOut 'startup.json') ([ordered]@{
    hostPid = [int]$disc.Data.pid
    hostExe = $facts.Exe
    hostCommandLine = $facts.CommandLine
    discoveryCount = $disc.Count
    children = $childExplains
    screenshot = $shot
    close = $closeStart
    hostExited = $hostExited
  })
  $results.startup = [ordered]@{
    hostPid = [int]$disc.Data.pid; hostExe = $facts.Exe; hostCommandLine = $facts.CommandLine
    screenshot = $shot; close = $closeStart; hostExited = $hostExited
  }
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue

  # ---------------------------------------------------------------- D. MCP / CLI / native ABI
  $homeMcp = Join-Path $work 'home-mcp'
  New-Item -ItemType Directory -Path $homeMcp -Force | Out-Null
  $env:SKYLIGHT_HOME = $homeMcp
  $hostOut = Join-Path $work 'external-host.out.log'
  $hostErr = Join-Path $work 'external-host.err.log'
  $externalHost = Start-Process -FilePath $bundledNode -ArgumentList ('"' + $hostEntry + '" --shell=never') -WorkingDirectory $installA -PassThru -WindowStyle Hidden -RedirectStandardOutput $hostOut -RedirectStandardError $hostErr
  $discMcp = Wait-Discovery $homeMcp 30
  if ($null -eq $discMcp) { throw 'MCP: external Host did not start' }
  Check ([int]$discMcp.Data.pid -eq $externalHost.Id) 'external Host owns the discovery file'

  $mcpInput = @(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"b7-e2e","version":"0.1"}}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"serial_status","arguments":{"project":"b7-e2e"}}}'
  ) -join "`n"
  $mcp = Run-Node $bundledNode ('"' + (Join-Path $installA 'mcp\proxy.mjs') + '" --agent-name b7-e2e') ($mcpInput + "`n") 45000
  Write-Text (Join-Path $EvidenceOut 'mcp-stdio.jsonl') $mcp.out
  Write-Text (Join-Path $EvidenceOut 'mcp-stdio.err.log') $mcp.err
  $mcpLines = @($mcp.out -split "`n" | Where-Object { $_.Trim() -ne '' } | ForEach-Object { $_ | ConvertFrom-Json })
  $initMsg = $mcpLines | Where-Object { $_.id -eq 1 } | Select-Object -First 1
  $toolsMsg = $mcpLines | Where-Object { $_.id -eq 2 } | Select-Object -First 1
  $callMsg = $mcpLines | Where-Object { $_.id -eq 3 } | Select-Object -First 1
  $toolCount = 0
  if ($null -ne $toolsMsg -and $null -ne $toolsMsg.result.tools) { $toolCount = @($toolsMsg.result.tools).Count }
  $callText = ''
  if ($null -ne $callMsg -and $null -ne $callMsg.result.content) { $callText = [string]$callMsg.result.content[0].text }
  Check ($mcp.code -eq 0) 'MCP proxy exits 0'
  Check ($null -ne $initMsg) 'MCP initialize responds'
  Check ($toolCount -eq 17) 'MCP tools/list has 17 tools (12 base + 5 debug, v1.3 freeze)'
  Check ($callText.Contains('"ok":true')) 'MCP serial_status reaches the installed Host'

  $cli = Run-Node $bundledNode ('"' + (Join-Path $installA 'scripts\serial-cli.mjs') + '" status') $null 30000
  Write-Text (Join-Path $EvidenceOut 'cli-status.log') ($cli.out + $cli.err)
  $cliJson = $null
  try { $cliJson = ($cli.out -split "`n" | Where-Object { $_.Trim() -ne '' } | Select-Object -First 1) | ConvertFrom-Json } catch {}
  Check ($cli.code -eq 0 -and $null -ne $cliJson -and $cliJson.ok -eq $true) 'CLI status reaches the installed Host'
  $results.mcp = [ordered]@{ exitCode = $mcp.code; toolCount = $toolCount; statusOk = $callText.Contains('"ok":true'); cli = $cli.out.Trim() }

  $abiScript = @'
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const req = createRequire(path.join(process.cwd(), 'package.json'));
function versionOf(name) {
  let dir = path.dirname(req.resolve(name));
  while (dir && dir !== path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')).version || null; } catch { return null; }
    }
    dir = path.dirname(dir);
  }
  return null;
}
const out = { node: process.versions.node, modules: process.versions.modules, electron: 'absent', loaded: {}, native: {} };
try { req.resolve('electron'); out.electron = 'present'; } catch {}
out.loaded.serialport = versionOf('serialport');
out.loaded.bindingsCpp = versionOf('@serialport/bindings-cpp');
out.loaded.koffi = versionOf('koffi');
out.loaded.ssh2 = versionOf('ssh2');
out.loaded.ws = versionOf('ws');
const bindings = req('@serialport/bindings-cpp');
const binding = bindings.autoDetect();
out.native.binding = typeof binding === 'object' && typeof binding.list === 'function';
const koffi = req('koffi');
out.native.koffiLoad = typeof koffi.load === 'function';
try { koffi.load('kernel32.dll'); out.native.kernel32 = true; } catch (error) { out.native.kernel32 = false; out.native.kernel32Error = String(error && error.message); }
const ssh2 = req('ssh2');
out.native.ssh2Client = typeof ssh2.Client === 'function';
try { req('cpu-features'); out.native.cpuFeatures = true; } catch (error) { out.native.cpuFeatures = false; }
const ssh2Dir = path.dirname(req.resolve('ssh2'));
out.native.sshCrypto = fs.existsSync(path.join(ssh2Dir, 'protocol', 'crypto', 'build', 'Release', 'sshcrypto.node'));
const ws = req('ws');
out.native.wsServer = typeof ws.Server === 'function';
(async () => {
  const ports = await binding.list();
  out.native.serialportList = Array.isArray(ports) ? ports.length : -1;
  console.log(JSON.stringify(out));
})().catch((error) => { console.error(error && error.stack || error); process.exit(1); });
'@
  $abiPath = Join-Path $work 'abi-check.cjs'
  Write-Text $abiPath $abiScript
  $abi = Run-Node $bundledNode ('"' + $abiPath + '"') $null 30000
  Write-Text (Join-Path $EvidenceOut 'native-abi.json') $abi.out
  Write-Text (Join-Path $EvidenceOut 'native-abi.err.log') $abi.err
  $abiJson = $null
  try { $abiJson = $abi.out | ConvertFrom-Json } catch {}
  Check ($abi.code -eq 0 -and $null -ne $abiJson) 'native ABI check runs under the bundled Node'
  Check ($null -ne $abiJson -and $abiJson.electron -eq 'absent') 'Electron is not resolvable in the install'
  Check ($null -ne $abiJson -and $abiJson.native.binding -eq $true -and $abiJson.native.serialportList -ge 0) 'serialport native binding loads'
  Check ($null -ne $abiJson -and $abiJson.native.koffiLoad -eq $true) 'koffi native module loads'
  Check ($null -ne $abiJson -and $abiJson.native.ssh2Client -eq $true) 'ssh2 loads'
  Check ($null -ne $abiJson -and $abiJson.native.cpuFeatures -eq $true) 'cpu-features native module loads'
  Check ($null -ne $abiJson -and $abiJson.native.sshCrypto -eq $true) 'ssh2 sshcrypto native module is packaged'
  Check ($null -ne $abiJson -and $abiJson.native.wsServer -eq $true) 'ws loads'
  $results.abi = $abiJson

  $headers = @{ 'x-skylight-token' = $discMcp.Data.token }
  $shutdownBody = '{"action":"host.shutdown","params":{"reason":"b7-e2e"},"client":{"kind":"shell"}}'
  $shutdownAnswer = Invoke-RestMethod -Uri ($discMcp.Data.url + '/rpc') -Method Post -Headers $headers -ContentType 'application/json' -Body $shutdownBody
  $externalExited = $false
  for ($i = 0; $i -lt 150; $i++) {
    if ($null -eq (Get-Process -Id $externalHost.Id -ErrorAction SilentlyContinue)) { $externalExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $externalExited) { try { Stop-Process -Id $externalHost.Id -Force } catch {} }
  Check $externalExited 'external Host stops on host.shutdown'
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue

  # ---------------------------------------------------------------- E. existing settings/history read in place
  $homeHistory = Join-Path $work 'home-history'
  $sshDir = Join-Path $homeHistory 'ssh'
  $seedDir = Join-Path $homeHistory 'logs\770a5f097cd8e61e\seed-history'
  New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
  New-Item -ItemType Directory -Path $seedDir -Force | Out-Null
  $seedProfile = Join-Path $sshDir 'ssh-profiles.json'
  $seedMeta = Join-Path $seedDir 'meta.json'
  $seedLines = Join-Path $seedDir 'lines.ndjson'
  Write-Text $seedProfile '{"version":1,"projects":{"uncategorized":{"profiles":{"seed-profile":{"id":"seed-profile","projectKey":"uncategorized","alias":"seeded-profile","host":"127.0.0.1","port":22,"user":"demo","authMode":"external","keyId":null,"identityFile":"C:\\Users\\demo\\.ssh\\id_ed25519","hostKeyFingerprint":null,"hostKeyPolicy":"dev-auto","keyState":"ready","lastConnectedAt":null,"createdAt":1700000000000,"updatedAt":1700000000000}}}}}'
  Write-Text $seedMeta '{"sessionId":"seed-history","kind":"serial","path":"COM9","baudRate":115200,"createdAt":1700000000000,"closedAt":1700000001000}'
  $seedLineText = @'
{"t":1700000000000,"s":"rx","x":"RX seeded boot\r\n"}
{"t":1700000000100,"s":"tx","x":"TX seeded hello\r\n"}
'@
  Write-Text $seedLines ($seedLineText + "`n")
  $seedFiles = @($seedProfile, $seedMeta, $seedLines)
  $hashesBefore = Hash-Files $seedFiles
  Save-Json (Join-Path $EvidenceOut 'existing-data-before.json') $hashesBefore

  $historyScript = Join-Path $work 'b7-history.json'
  Write-Text $historyScript '[{"t":3.0,"type":"tap","key":"tree-history","wait_s":2.5},{"t":6.0,"type":"tap","key":"history-session-seed-history","wait_s":2.0},{"t":30.0,"type":"tap","key":"shutdown-quit"},{"t":38.0,"type":"tap","key":"shutdown-p12-exit"}]'
  $env:SKYLIGHT_HOME = $homeHistory
  $historyOut = Join-Path $work 'history-rune.out.log'
  $historyErr = Join-Path $work 'history-rune.err.log'
  $runeHistory = Start-Process -FilePath (Join-Path $installA $exeName) -ArgumentList ('--window-script "' + $historyScript + '"') -PassThru -RedirectStandardOutput $historyOut -RedirectStandardError $historyErr
  $discHistory = Wait-Discovery $homeHistory 40
  if ($null -eq $discHistory) { throw 'history: Rune did not spawn a Host' }
  Start-Sleep -Seconds 10
  $historyShot = Save-Shot $runeHistory.Id (Join-Path $EvidenceOut 'history-existing-data.png')
  $logsAnswer = Invoke-Rpc $discHistory.Data.url $discHistory.Data.token 'logs.sessions' '{"projectKey":"uncategorized"}'
  $profilesAnswer = Invoke-Rpc $discHistory.Data.url $discHistory.Data.token 'ssh.profiles.list' '{"projectKey":"uncategorized"}'
  $seededSession = @($logsAnswer.value.sessions | Where-Object { $_.sessionId -eq 'seed-history' }).Count -eq 1
  $seededProfile = @($profilesAnswer.value.profiles | Where-Object { $_.id -eq 'seed-profile' -and $_.alias -eq 'seeded-profile' }).Count -eq 1
  Check $seededSession 'existing log history is listed from the unchanged storage root'
  Check $seededProfile 'existing SSH profile is listed from the unchanged storage root'
  Check ($null -ne $historyShot -and $historyShot.ok) 'Rune history screenshot captured'
  Save-Json (Join-Path $EvidenceOut 'history-rpc.json') ([ordered]@{ logsSessions = $logsAnswer; sshProfiles = $profilesAnswer })
  $closeHistory = Stop-Rune $runeHistory 60
  $historyHostExited = $false
  for ($i = 0; $i -lt 150; $i++) {
    if ($null -eq (Get-Process -Id ([int]$discHistory.Data.pid) -ErrorAction SilentlyContinue)) { $historyHostExited = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $historyHostExited) { try { Stop-Process -Id ([int]$discHistory.Data.pid) -Force } catch {} }
  $hashesAfter = Hash-Files $seedFiles
  Save-Json (Join-Path $EvidenceOut 'existing-data-after.json') $hashesAfter
  $unchanged = ($hashesBefore | ConvertTo-Json -Compress) -eq ($hashesAfter | ConvertTo-Json -Compress)
  $historyScriptDone = (Test-Path -LiteralPath $historyOut) -and ((Get-Content -LiteralPath $historyOut -Raw -Encoding UTF8) -match 'rune-script-done')
  Check $unchanged 'existing storage files are byte-identical after Rune reads them'
  Check $historyScriptDone 'Rune window script opened history and read the seeded session'
  Check $closeHistory.exited 'history Rune exits on window close'
  Check $historyHostExited 'history Host exits on Rune close'
  $results.existingData = [ordered]@{
    hashesBefore = $hashesBefore; hashesAfter = $hashesAfter; unchanged = $unchanged
    seededSessionListed = $seededSession; seededProfileListed = $seededProfile
    historyScreenshot = $historyShot; scriptDone = $historyScriptDone
    logsSessions = $logsAnswer; profiles = $profilesAnswer
  }
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue

  # ---------------------------------------------------------------- F. uninstall
  $uninstallScript = Join-Path $PackageRoot 'uninstall.ps1'
  $uninstallOut = Join-Path $work 'uninstall-a.json'
  $uninstallProc = Start-Process -FilePath $powershellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $uninstallScript + '"'), '-Target', ('"' + $installA + '"')) -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $uninstallOut -RedirectStandardError (Join-Path $work 'uninstall-a.err.log')
  $uninstallJson = $null
  try { $uninstallJson = Get-Content -LiteralPath $uninstallOut -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  $lnkGone = -not (Test-Path -LiteralPath (Join-Path $desktopDir ($appName + '.lnk'))) -and -not (Test-Path -LiteralPath (Join-Path $startMenuDir ($appName + '.lnk')))
  $dataKept = (Test-Path -LiteralPath $seedProfile) -and (Test-Path -LiteralPath $seedLines)
  Check ($uninstallProc.ExitCode -eq 0 -and $null -ne $uninstallJson -and $uninstallJson.ok -eq $true) 'uninstaller reports ok'
  Check (-not (Test-Path -LiteralPath $installA)) 'uninstaller removes the install directory'
  Check $lnkGone 'uninstaller removes the recorded shortcuts'
  Check $dataKept 'uninstaller leaves user data in place'
  Save-Json (Join-Path $EvidenceOut 'uninstall.json') $uninstallJson
  $results.uninstall = [ordered]@{ exitCode = $uninstallProc.ExitCode; result = $uninstallJson; shortcutsGone = $lnkGone; dataKept = $dataKept }

  # ---------------------------------------------------------------- G. rollback
  New-Item -ItemType Directory -Path $installB -Force | Out-Null
  $oldMarker = Join-Path $installB 'old-version.txt'
  Write-Text $oldMarker 'old electron 0.4.0 install (simulated previous version)'
  $rollbackInstallOut = Join-Path $work 'install-b.json'
  $installBProc = Start-Process -FilePath $powershellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $installScript + '"'), '-Target', ('"' + $installB + '"'), '-Force', '-NoShortcuts') -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $rollbackInstallOut -RedirectStandardError (Join-Path $work 'install-b.err.log')
  $installBJson = $null
  try { $installBJson = Get-Content -LiteralPath $rollbackInstallOut -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  $backupDir = $null
  if ($null -ne $installBJson) { $backupDir = [string]$installBJson.backup }
  $newInstalled = Test-Path -LiteralPath (Join-Path $installB $exeName) -PathType Leaf
  $markerMoved = $null -ne $backupDir -and (Test-Path -LiteralPath (Join-Path $backupDir 'old-version.txt') -PathType Leaf)
  Check ($installBProc.ExitCode -eq 0 -and $null -ne $installBJson -and $installBJson.ok -eq $true) 'forced install over an existing tree reports ok'
  Check ($newInstalled -and -not (Test-Path -LiteralPath $oldMarker)) 'forced install replaces the old tree and keeps it as a backup'
  Check $markerMoved 'previous version is preserved in the backup directory'

  $rollbackOut = Join-Path $work 'rollback.json'
  $rollbackProc = Start-Process -FilePath $powershellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + (Join-Path $PackageRoot 'rollback.ps1') + '"'), '-Target', ('"' + $installB + '"')) -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $rollbackOut -RedirectStandardError (Join-Path $work 'rollback.err.log')
  $rollbackJson = $null
  try { $rollbackJson = Get-Content -LiteralPath $rollbackOut -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  $restored = (Test-Path -LiteralPath $oldMarker -PathType Leaf) -and -not (Test-Path -LiteralPath (Join-Path $installB $exeName))
  $backupGone = $null -eq $backupDir -or -not (Test-Path -LiteralPath $backupDir)
  Check ($rollbackProc.ExitCode -eq 0 -and $null -ne $rollbackJson -and $rollbackJson.ok -eq $true) 'rollback reports ok'
  Check $restored 'rollback restores the previous version tree'
  Check $backupGone 'rollback consumes the backup directory'
  Save-Json (Join-Path $EvidenceOut 'rollback.json') ([ordered]@{ install = $installBJson; rollback = $rollbackJson; restored = $restored; backupGone = $backupGone })
  $results.rollback = [ordered]@{ install = $installBJson; rollback = $rollbackJson; restored = $restored; markerBackup = $backupDir }

  # cleanup test directories only (evidence is already written)
  if (-not $KeepDirs) {
    foreach ($dir in @($installB, $desktopDir, $startMenuDir, $work)) {
      if ((Test-Path -LiteralPath $dir) -and (Norm $dir).StartsWith((Norm $InstallRoot) + '\')) {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
} catch {
  $results.error = $_.Exception.Message
  $results.errorStack = $_.ScriptStackTrace
  $failures.Add('unhandled: ' + $_.Exception.Message)
} finally {
  Remove-Item Env:SKYLIGHT_HOME -ErrorAction SilentlyContinue
  $results.failures = $failures.ToArray()
  $results.pass = ($failures.Count -eq 0 -and -not $results.Contains('error'))
  $results.finishedAt = (Get-Date).ToString('o')
  Save-Json (Join-Path $EvidenceOut 'b7-e2e.json') $results
}
$results | ConvertTo-Json -Depth 8
if (-not $results.pass) { exit 1 }
