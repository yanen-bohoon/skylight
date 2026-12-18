param(
    [string]$Out = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s2\openocd-run.txt',
    [string]$ErrOut = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s2\openocd-run.err.txt',
    [string]$SampleOut = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s2\port-sampling.ndjson',
    [string]$CommandOut = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s2\openocd-command.txt'
)
$ErrorActionPreference = 'Continue'
$ocd = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe'
$scripts = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\share\openocd\scripts'
$probe = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\scripts\debug-d0\s2-openocd-probe.tcl'

# Disable all OpenOCD TCP servers explicitly. `0` means auto-assign for gdb_port,
# so the previous run opened an ephemeral GDB port despite the intent to disable.
$argLine = "-s `"$scripts`" -c `"gdb_port disabled`" -c `"telnet_port disabled`" -c `"tcl_port disabled`" -c `"bindto 127.0.0.1`" -f `"board/esp32s3-builtin.cfg`" -f `"$probe`""
$started = Get-Date
$p = Start-Process -FilePath $ocd -ArgumentList $argLine -NoNewWindow -PassThru -RedirectStandardOutput $Out -RedirectStandardError $ErrOut
$cmd = [pscustomobject]@{
    at = $started.ToUniversalTime().ToString('o')
    pid = $p.Id
    executable = $ocd
    scripts = $scripts
    probe = $probe
    argumentLine = $argLine
}
$cmd | ConvertTo-Json -Compress -Depth 5 | Out-File -FilePath $CommandOut -Encoding utf8

$samples = New-Object System.Collections.Generic.List[object]
$deadline = (Get-Date).AddSeconds(60)
while (-not $p.HasExited -and (Get-Date) -lt $deadline) {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -eq $p.Id } |
        Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)
    $allConns = @(Get-NetTCPConnection -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -eq $p.Id } |
        Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)
    $sample = [pscustomobject]@{
        at = [DateTime]::UtcNow.ToString('o')
        pid = $p.Id
        running = -not $p.HasExited
        listenCount = $listeners.Count
        listeners = @($listeners)
        connectionCount = $allConns.Count
        connections = @($allConns)
    }
    $samples.Add($sample)
    $sample | ConvertTo-Json -Compress -Depth 6 | Add-Content -Path $SampleOut -Encoding utf8
    Start-Sleep -Milliseconds 150
}
if (-not $p.HasExited) {
    $timeout = [pscustomobject]@{ at = [DateTime]::UtcNow.ToString('o'); pid = $p.Id; running = $true; timeout = $true; listenCount = 0; listeners = @(); connectionCount = 0; connections = @() }
    $samples.Add($timeout)
    $timeout | ConvertTo-Json -Compress -Depth 6 | Add-Content -Path $SampleOut -Encoding utf8
    try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {}
}
try { $p.WaitForExit() } catch {}
$exitCode = $null
try { $exitCode = $p.ExitCode } catch {}

# Post-exit sample: the process is gone; query the PID anyway to document zero.
$postListeners = @()
$postConns = @()
$processPresent = $false
try {
    $postListeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -eq $p.Id } |
        Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)
    $postConns = @(Get-NetTCPConnection -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -eq $p.Id } |
        Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)
    $proc = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
    $processPresent = $null -ne $proc
} catch {}
$post = [pscustomobject]@{
    at = [DateTime]::UtcNow.ToString('o')
    pid = $p.Id
    running = $false
    exited = $true
    exitCode = $exitCode
    processPresent = $processPresent
    listenCount = $postListeners.Count
    listeners = @($postListeners)
    connectionCount = $postConns.Count
    connections = @($postConns)
}
$post | ConvertTo-Json -Compress -Depth 6 | Add-Content -Path $SampleOut -Encoding utf8
exit 0
