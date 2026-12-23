param([int]$Round = 1, [string]$ScenarioPath = '', [string]$ShotMs = '', [string]$EvidenceRoot = '')
$ErrorActionPreference = 'Stop'
$evidence = if ([string]::IsNullOrWhiteSpace($EvidenceRoot)) { Join-Path $PSScriptRoot "..\evidence\b5" } else { $EvidenceRoot }
$out = Join-Path $evidence "round$Round"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$root = "D:\rune-b5\$([guid]::NewGuid())"
Set-Content "$out\progress.log" -Value "B5 round $Round" -Encoding utf8
$fake = Start-Process node -WindowStyle Hidden -PassThru -ArgumentList @("$PSScriptRoot\b2-fake-host.mjs",'--home',$root,'--instance','b5fake','--flash-fixture') -RedirectStandardOutput "$out\fake.log" -RedirectStandardError "$out\stderr.log"
try {
    Start-Sleep -Seconds 1
    if ($fake.HasExited -or !(Test-Path "$root\.host-isolated.json")) { throw 'Fake Host startup failed' }
    if ([string]::IsNullOrWhiteSpace($ScenarioPath)) { $ScenarioPath = Join-Path $PSScriptRoot "b5-round$Round.json" }
    if ([string]::IsNullOrWhiteSpace($ShotMs)) { $ShotMs = if ($Round -eq 2) { '7600,11000,12800,14200,19300,20700,25300,26800,31000,32500' } else { '8400,10200,11800,15000,18300,21200,23500,24600,27000,29500,32000,33000,37800,39500' } }
    & "$PSScriptRoot\b2-window-e2e.ps1" -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome $root -Instance b5fake -ScriptPath $ScenarioPath -OutDir $out -ShotMs $ShotMs
    Copy-Item "$root\actions.log" "$out\actions.log"
    $events = Get-Content "$out\actions.log" | ForEach-Object { ConvertFrom-Json $_ }
    $settled = @($events | Where-Object { $_.event -eq 'flash.settled' })
    if ($settled.Count -lt 5) { throw "Too few flash.settled events: $($settled.Count)" }
    $outcomes = @($settled | ForEach-Object { $_.outcome })
    $journal = Get-Content "$out\actions.log" -Raw
    $plans = @($events | Where-Object { $_.action -eq 'serial.flash' -and $_.params.action -eq 'plan' })
    if ($plans.Count -lt 4) { throw 'Missing serial.flash plan calls' }
    if (@($events | Where-Object { $_.event -eq 'flash.cancel.requested' -and $_.action -eq 'flash' }).Count -lt 1) { throw 'Missing flash cancel request' }
    foreach ($marker in '"operationId":"rune-b5-','"firmwarePath":"C:\\rune-b5\\huge.bin"','"outputTruncated":true,"outputOmittedChars":') {
        if (!$journal.Contains($marker)) { throw "Missing $marker" }
    }
    if ($Round -eq 1) {
        foreach ($o in 'ok','flash/write-failed','flash/device-lost','session/aborted') {
            if ($outcomes -notcontains $o) { throw "Missing outcome $o (got $($outcomes -join ','))" }
        }
        if (@($events | Where-Object action -eq 'sessions.retry').Count -lt 1) { throw 'Missing sessions.retry' }
        if (@($settled | Where-Object { $_.outcome -eq 'session/aborted' -and $_.cancelled -eq $true }).Count -lt 1) { throw 'Missing cancelled settle' }
        if (@($settled | Where-Object { $_.outcome -eq 'flash/device-lost' -and $_.sessionId -eq 'A' -and $_.sessionState -eq 'error' -and $_.sessionPresence -eq 'offline' }).Count -lt 1) { throw 'Missing strict device-lost state' }
        if (@($events | Where-Object { $_.action -eq 'serial.flash' -and $_.params.firmwarePath -like '*cancel-pre.bin' }).Count -lt 2) { throw 'Missing cancel replay request with same operationId' }
    } else {
        foreach ($o in 'flash/firmware-missing','ok','flash/device-lost') {
            if ($outcomes -notcontains $o) { throw "Missing outcome $o (got $($outcomes -join ','))" }
        }
        if (@($events | Where-Object action -eq 'sessions.activate').Count -lt 1) { throw 'Missing sessions.activate' }
        if (@($settled | Where-Object { $_.outcome -eq 'ok' -and $_.cancelRequested -eq $true }).Count -lt 1) { throw 'Missing write-phase cancel not honored' }
        if (@($settled | Where-Object { $_.outcome -eq 'flash/device-lost' -and $_.sessionId -eq 'B' -and $_.sessionState -eq 'open' -and $_.sessionPresence -eq 'offline' }).Count -lt 1) { throw 'Missing intermittent device-lost waiting-device state' }
        if (@($settled | Where-Object { $_.outcome -eq 'flash/firmware-missing' -and $_.action -eq 'plan' }).Count -lt 1) { throw 'Missing firmware-missing plan failure' }
    }
    # devices.list is the B6 read-only device poll (every 2s), not a flash or serial write.
    $allowed = @('host.status','sessions.list','sessions.get','sessions.activate','sessions.retry','serial.flash','devices.list')
    foreach ($e in $events) {
        if (-not $e.event -and $e.action -and ($allowed -notcontains $e.action)) { throw "Unexpected action $($e.action)" }
    }
} finally {
    if (!$fake.HasExited) { Stop-Process -Id $fake.Id }
}
