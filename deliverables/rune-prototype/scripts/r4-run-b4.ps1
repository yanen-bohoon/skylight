$ErrorActionPreference = 'Stop'
$repo = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon'
$outRoot = Join-Path $repo 'deliverables\rune-prototype\evidence\r4-release\e2e\b4'
$scripts = Join-Path $repo 'deliverables\rune-prototype\scripts'

foreach ($round in @(1, 2)) {
  $scenario = if ($round -eq 1) { Join-Path $scripts 'r4-b4-actions.json' } else { Join-Path $scripts 'r4-b4-managed.json' }
  & (Join-Path $scripts 'b4-window.ps1') -Round $round -EvidenceRoot $outRoot -ScenarioPath $scenario
  Write-Output ("B4_ROUND{0}_DONE" -f $round)
}
Write-Output 'R4_B4_E2E_OK'
