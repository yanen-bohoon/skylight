# item 28 review: three mutations must go red (in-place inject -> run -> restore -> verify SHA256)
$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
$model = Join-Path $root 'client-src\model\archive-viewer-model.js'
$client = Join-Path $root 'client.js'
$builder = Join-Path $root 'scripts\build-client.mjs'
$outDir = Join-Path $env:TEMP 'rev28\out'

function Hash([string]$path) { (Get-FileHash -Algorithm SHA256 -Path $path).Hash }
function Read-Text([string]$path) { [System.IO.File]::ReadAllText($path) }
function Write-Text([string]$path, [string]$text) { [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false))) }
function Run-Tests([string]$logPath) {
  # cmd keeps node's stderr out of PowerShell's error stream
  $cmd = 'node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs > "' + $logPath + '" 2>&1'
  & cmd /c $cmd | Out-Null
  return (Get-Content -Path $logPath -Raw -Encoding UTF8)
}

$modelBefore = Read-Text $model
$modelHash = Hash $model
$clientHash = Hash $client
$testsBefore = Hash (Join-Path $root 'test\log-viewer.test.mjs')
$uiBefore = Hash (Join-Path $root 'test\log-viewer-ui.test.mjs')
Write-Output "BEFORE model  = $modelHash"
Write-Output "BEFORE client = $clientHash"
Write-Output "BEFORE test/log-viewer.test.mjs    = $testsBefore"
Write-Output "BEFORE test/log-viewer-ui.test.mjs = $uiBefore"

$mutations = @(
  @{ id = 'M1'; label = 'remove byte gate'; find = 'while (dropCount < lines.length && bytes > this.#maxBytes) {'; repl = 'while (dropCount < lines.length && bytes > Number.MAX_SAFE_INTEGER) {' },
  @{ id = 'M2'; label = 'remove row gate'; find = 'let dropCount = Math.max(0, lines.length - this.#maxLines);'; repl = 'let dropCount = 0;' },
  @{ id = 'M3'; label = 'drop newest instead of oldest'; find = 'this.#lines = lines.slice(dropCount);'; repl = 'this.#lines = lines.slice(0, lines.length - dropCount);' }
)

Set-Location $root
foreach ($m in $mutations) {
  $count = ([regex]::Matches($modelBefore, [regex]::Escape($m.find))).Count
  if ($count -ne 1) { throw "$($m.id): injection point found $count times, aborting" }
  try {
    Write-Text $model ($modelBefore.Replace($m.find, $m.repl))
    & node $builder | Out-Null
    Write-Output ''
    Write-Output "== $($m.id) $($m.label) =="
    $raw = Run-Tests (Join-Path $outDir "mut-$($m.id).txt")
    $tests = [regex]::Match($raw, 'tests (\d+)').Groups[1].Value
    $pass = [regex]::Match($raw, 'pass (\d+)').Groups[1].Value
    $fail = [regex]::Match($raw, 'fail (\d+)').Groups[1].Value
    Write-Output "  tests=$tests pass=$pass fail=$fail"
    $lines = $raw -split "`r?`n"
    foreach ($line in $lines) {
      $t = $line.Trim()
      if ($t.StartsWith([string][char]0x2716)) { Write-Output "  RED: $t" }
    }
  } finally {
    Write-Text $model $modelBefore
    & node $builder | Out-Null
  }
}

$modelHashAfter = Hash $model
$clientHashAfter = Hash $client
$testsAfter = Hash (Join-Path $root 'test\log-viewer.test.mjs')
$uiAfter = Hash (Join-Path $root 'test\log-viewer-ui.test.mjs')
Write-Output ''
Write-Output "AFTER model  = $modelHashAfter  SAME=$($modelHashAfter -eq $modelHash)"
Write-Output "AFTER client = $clientHashAfter  SAME=$($clientHashAfter -eq $clientHash)"
Write-Output "AFTER test/log-viewer.test.mjs    SAME=$($testsAfter -eq $testsBefore)"
Write-Output "AFTER test/log-viewer-ui.test.mjs SAME=$($uiAfter -eq $uiBefore)"
$all = ($modelHashAfter -eq $modelHash) -and ($clientHashAfter -eq $clientHash) -and ($testsAfter -eq $testsBefore) -and ($uiAfter -eq $uiBefore)
Write-Output "ALL_RESTORED=$all"
if (-not $all) { exit 1 }
