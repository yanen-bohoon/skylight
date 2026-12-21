param([int]$Round = 1, [string]$EvidenceRoot = '', [string]$ScenarioPath = '')
$ErrorActionPreference = 'Stop'
$evidence = if ([string]::IsNullOrWhiteSpace($EvidenceRoot)) { Join-Path $PSScriptRoot "..\evidence\b4" } else { $EvidenceRoot }
$out = Join-Path $evidence "round$Round"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$root = "D:\rune-b4\$([guid]::NewGuid())"
Set-Content "$out\progress.log" -Value "B4 round $Round" -Encoding utf8
$fake = Start-Process node -WindowStyle Hidden -PassThru -ArgumentList @("$PSScriptRoot\b2-fake-host.mjs",'--home',$root,'--instance','b4fake','--ssh-loopback') -RedirectStandardOutput "$out\fake.log" -RedirectStandardError "$out\stderr.log"
try {
    Start-Sleep -Seconds 1
    if ($fake.HasExited -or !(Test-Path "$root\.host-isolated.json")) { throw 'Fake Host startup failed' }
    $scenario = if ([string]::IsNullOrWhiteSpace($ScenarioPath)) { if ($Round -eq 2) { Join-Path $PSScriptRoot 'b4-managed.json' } else { Join-Path $PSScriptRoot 'b4-window.json' } } else { $ScenarioPath }
    $shots = if ($Round -eq 2) { '6100,7900,9500,11500,13600,15000,16600,19000,22000,24500,29000' } else { '6100,7900,9500,11500,13600,16600,19000,22000,26000' }
    & "$PSScriptRoot\b2-window-e2e.ps1" -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome $root -Instance b4fake -ScriptPath $scenario -OutDir $out -ShotMs $shots
    Copy-Item "$root\actions.log" "$out\actions.log"
    $events = Get-Content "$out\actions.log" | ForEach-Object { ConvertFrom-Json $_ }
    foreach ($op in 'ssh.open','ssh.profiles.list','ssh.hostkey.changes','ssh.guard.get','ssh.write','ssh.exec','ssh.snapshot','ssh.read','ssh.wait','ssh.resize','ssh.interrupt','sessions.close') {
        if ($events.action -notcontains $op) { throw "Missing $op" }
    }
    $journal = Get-Content "$out\actions.log" -Raw
    foreach ($marker in 'ssh/host-key-verification-failed','"owner":"agent","waiting":1','"queuedRejected":"terminal/busy"','"revoked":true,"owner":"human"','"humanHex":"68656c6c6f0d"','"humanHex":"03"','"rule":"custom:blocked-demo"','"rule":"A','"cols":100,"rows":30') {
        if (!$journal.Contains($marker)) { throw "Missing $marker" }
    }
    if ($Round -eq 2 -and (!$journal.Contains('"managedKey":true') -or $journal.Contains('fixture-only'))) { throw 'Missing managed request or unredacted password' }
    if ($events.action -match '^serial\.' -or $events.action -contains 'ssh.guard.set') { throw 'Unexpected actions' }
} finally {
    if (!$fake.HasExited) { Stop-Process -Id $fake.Id }
}
