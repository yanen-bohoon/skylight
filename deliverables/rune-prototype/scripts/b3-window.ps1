param([int]$Round = 1, [string]$EvidenceRoot = '')
$ErrorActionPreference = 'Stop'
$evidence = if ([string]::IsNullOrWhiteSpace($EvidenceRoot)) { Join-Path $PSScriptRoot "..\evidence\b3" } else { $EvidenceRoot }
$out = Join-Path $evidence "round$Round"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$root = "D:\rune-b3\$([guid]::NewGuid())"
Set-Content "$out\progress.log" -Value "B3 round $Round" -Encoding utf8
$fake = Start-Process node -WindowStyle Hidden -PassThru -ArgumentList @("$PSScriptRoot\b2-fake-host.mjs",'--home',$root,'--instance','b3fake','--serial-loopback') -RedirectStandardOutput "$out\fake.log" -RedirectStandardError "$out\stderr.log"
try {
    Start-Sleep -Seconds 1
    if ($fake.HasExited -or !(Test-Path "$root\.host-isolated.json")) { throw 'Fake Host startup failed' }
    & "$PSScriptRoot\b2-window-e2e.ps1" -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome $root -Instance b3fake -ScriptPath "$PSScriptRoot\b3-window.json" -OutDir $out -ShotMs '3700,8800,10700,12500,16000,20500'
    Copy-Item "$root\actions.log" "$out\actions.log"
    $events = Get-Content "$out\actions.log" | ForEach-Object { ConvertFrom-Json $_ }
    $writes = @($events | Where-Object action -eq serial.write)
    if (($writes.params.data -join ',') -ne 'aGVsbG8NCg==,QUINCg==' -or ($writes.params.devSessionId -join ',') -ne 'T,T') { throw 'Unexpected serial bytes or target' }
    foreach ($op in 'serial.open','serial.read','serial.snapshot','serial.wait','serial.raw.read','sessions.close') {
        if ($events.action -notcontains $op) { throw "Missing $op" }
    }
} finally {
    if (!$fake.HasExited) { Stop-Process -Id $fake.Id }
}
