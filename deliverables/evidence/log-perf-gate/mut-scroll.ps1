# item: viewport scroll perf gate. Mutations: full render / linear per-frame cost.
# Inject into client-src/ui/log-view.js (product behaviour), run both gates, restore, verify SHA256.
# ASCII only on purpose: Windows PowerShell 5.1 reads non-BOM UTF-8 scripts as ANSI.
$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
$file = Join-Path $root 'client-src\ui\log-view.js'
$dir = 'C:\Users\Administrator\AppData\Local\Temp\dsh-R7C5cs\perfgate'
Set-Location $root

function Hash([string]$path) { (Get-FileHash -Algorithm SHA256 -Path $path).Hash }
function Run-Gate([string]$tag, [string]$testFile, [string]$logName) {
  $log = Join-Path $dir $logName
  cmd /c "node --test --test-isolation=none test/log-persist.test.mjs $testFile > `"$log`" 2>&1" | Out-Null
  $code = $LASTEXITCODE
  $text = [System.IO.File]::ReadAllText($log)
  $bench = ([regex]::Match($text, '(?m)^\[viewport-bench\] 2 .{0,40}$')).Value
  $bench = ([regex]::Matches($text, '(?m)^\[viewport-bench\].*$') | ForEach-Object { $_.Value }) -join ' || '
  $red = @([regex]::Matches($text, '(?m)^\u2716 (.*scroll.*)$') | ForEach-Object { $_.Groups[1].Value.Trim() } | Select-Object -Unique)
  $assertLine = ([regex]::Match($text, '(?m)^\s*AssertionError[^\r\n]*')).Value.Trim()
  return [pscustomobject]@{
    gate = $tag; exit = $code; verdict = $(if ($code -eq 0) { 'GREEN' } else { 'RED' })
    bench = $bench; redTests = ($red -join ' | '); error = $assertLine
  }
}

$original = [System.IO.File]::ReadAllText($file)
$hashBefore = Hash $file
Write-Output "BEFORE client-src/ui/log-view.js = $hashBefore"

$find = '  const painted = visible.slice(viewport.start, viewport.end);'
$count = ([regex]::Matches($original, [regex]::Escape($find))).Count
if ($count -ne 1) { throw "injection point found $count times, aborting" }

$lf = [char]10
$mutations = @(
  @{ id = 'M1'; what = 'full render: paint the whole buffer every frame'; repl = '  const painted = visible;' },
  @{ id = 'M2'; what = 'rebuild the whole projection per frame (O(n) alloc, same 30 painted rows)'; repl = ('  const projection = visible.map(line => ({ ...line }));' + $lf + '  const painted = projection.slice(viewport.start, viewport.end);') }
)

try {
  foreach ($m in $mutations) {
    [System.IO.File]::WriteAllText($file, $original.Replace($find, $m.repl), (New-Object System.Text.UTF8Encoding($false)))
    Write-Output ""
    Write-Output "=== $($m.id) $($m.what) ==="
    Write-Output "MUTATED log-view.js = $(Hash $file)"
    $newGate = Run-Gate 'NEW' 'test/log-render-budget.test.mjs' "mut-$($m.id)-new.txt"
    $oldGate = Run-Gate 'OLD' 'test/zz-oldgate-scroll.test.mjs' "mut-$($m.id)-old.txt"
    foreach ($r in @($newGate, $oldGate)) {
      Write-Output ("{0,-4} {1,-5} {2}" -f $r.gate, $r.verdict, $r.bench)
      if ($r.redTests) { Write-Output ("     red: " + $r.redTests) }
      if ($r.error) { Write-Output ("     err: " + $r.error) }
    }
    [System.IO.File]::WriteAllText($file, $original, (New-Object System.Text.UTF8Encoding($false)))
  }
} finally {
  [System.IO.File]::WriteAllText($file, $original, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Output ""
Write-Output 'AFTER RESTORE:'
$hashAfter = Hash $file
Write-Output "client-src/ui/log-view.js = $hashAfter same=$($hashAfter -eq $hashBefore)"
Write-Output "test/log-render-budget.test.mjs = $((Hash (Join-Path $root 'test\log-render-budget.test.mjs')))"
if ($hashAfter -ne $hashBefore) { exit 1 }
