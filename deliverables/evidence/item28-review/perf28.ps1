# item 28 review: 8ms perf case - two-tree same-order comparison (sequential, alone)
$ErrorActionPreference = 'Stop'
$ws = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
$base = Join-Path $env:TEMP 'rev28\base'
$outDir = Join-Path $env:TEMP 'rev28\out'
Set-Location $ws

function Run-Case([string]$label, [string]$dir, [string[]]$files) {
  $log = Join-Path $outDir ("perf-" + $label.Replace(' ', '_').Replace('+', '_') + ".txt")
  $joined = ($files | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $cmd = 'cd /d "' + $dir + '" && node --test --test-isolation=none ' + $joined + ' > "' + $log + '" 2>&1'
  & cmd /c $cmd | Out-Null
  $exit = $LASTEXITCODE
  $text = [System.IO.File]::ReadAllText($log)
  $worst = [regex]::Matches($text, 'worst ([\d.]+)ms') | ForEach-Object { $_.Groups[1].Value }
  $fail = [regex]::Match($text, 'fail (\d+)').Groups[1].Value
  $pass = [regex]::Match($text, 'pass (\d+)').Groups[1].Value
  $verdict = if ($exit -eq 0) { 'GREEN' } else { 'RED' }
  Write-Output ("{0,-34} exit={1} {2,-5} pass={3} fail={4} worst={5}" -f $label, $exit, $verdict, $pass, $fail, ($worst -join ','))
}

Write-Output '--- workspace ---'
1..3 | ForEach-Object { Run-Case "WS render alone #$_" $ws @('test/log-render-budget.test.mjs') }
1..3 | ForEach-Object { Run-Case "WS log-persist+render #$_" $ws @('test/log-persist.test.mjs', 'test/log-render-budget.test.mjs') }
1..2 | ForEach-Object { Run-Case "WS log-viewer+render #$_" $ws @('test/log-viewer.test.mjs', 'test/log-render-budget.test.mjs') }
Write-Output '--- baseline 70933b5 ---'
1..3 | ForEach-Object { Run-Case "BASE render alone #$_" $base @('test/log-render-budget.test.mjs') }
1..3 | ForEach-Object { Run-Case "BASE serial-log+render #$_" $base @('test/serial-log.test.mjs', 'test/log-render-budget.test.mjs') }
1..2 | ForEach-Object { Run-Case "BASE line-assembler+render #$_" $base @('test/line-assembler.test.mjs', 'test/log-render-budget.test.mjs') }
