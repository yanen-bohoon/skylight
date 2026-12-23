$ErrorActionPreference = 'Stop'
$repo = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon'
$outRoot = Join-Path $repo 'deliverables\rune-prototype\evidence\r4-release\e2e\b2'
$installRoot = 'D:\rune-r4-install'
$root = Join-Path $installRoot 'b2'
Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $root -Force | Out-Null
$fake = Start-Process -FilePath 'node' -ArgumentList @("$repo\deliverables\rune-prototype\scripts\b2-fake-host.mjs", '--home', $root, '--instance', 'r4b2fake') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'fake.out.log') -RedirectStandardError (Join-Path $root 'fake.err.log')
try {
  $ready = $false
  for ($i = 0; $i -lt 100; $i++) { if (Test-Path -LiteralPath (Join-Path $root '.host-isolated.json')) { $ready = $true; break }; Start-Sleep -Milliseconds 100 }
  if (-not $ready) { throw 'fake host did not start' }
  $out1 = Join-Path $outRoot 'run1'
  & "$repo\deliverables\rune-prototype\scripts\b2-window-e2e.ps1" -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome $root -Instance r4b2fake -ScriptPath "$repo\deliverables\rune-prototype\scripts\r4-b2-actions.json" -OutDir $out1 -ShotMs '2600,5400,7600,9600'
  Copy-Item -LiteralPath (Join-Path $root 'actions.log') -Destination (Join-Path $out1 'actions.log') -Force
  $out2 = Join-Path $outRoot 'run2'
  & "$repo\deliverables\rune-prototype\scripts\b2-window-e2e.ps1" -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome $root -Instance r4b2fake -ScriptPath "$repo\deliverables\rune-prototype\scripts\r4-b2-close.json" -OutDir $out2 -ShotMs '2400,5000,6600'
  Copy-Item -LiteralPath (Join-Path $root 'actions.log') -Destination (Join-Path $out2 'actions.log') -Force
  Write-Output 'R4_B2_E2E_OK'
} finally {
  if (-not $fake.HasExited) { Stop-Process -Id $fake.Id -Force -ErrorAction SilentlyContinue }
}
