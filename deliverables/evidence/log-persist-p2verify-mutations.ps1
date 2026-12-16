$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
$w = Join-Path $root '.p2verify'
Set-Location $root

$mutations = @(
  @{ id = 'N19'; what = 'P2-1 session-side counts first rejected batch twice'; file = 'host/serial-session.js';
     from = '    if (reported) return;'; toc = '    void reported;' },
  @{ id = 'N20'; what = 'P2-2 timeout details reports queuedLines instead of pendingLines'; file = 'host/log-archive.js';
     from = '        { drainTimeoutMs: this.#drainTimeoutMs, pendingLines, linesLost },';
     toc  = '        { drainTimeoutMs: this.#drainTimeoutMs, queuedLines: this.#queue.length, linesLost },' },
  @{ id = 'N21'; what = 'P2-3 small page inflated to 64KiB (indexOf -> lastIndexOf)'; file = 'host/log-archive.js';
     from = '        const index = more.indexOf(0x0a);'; toc = '        const index = more.lastIndexOf(0x0a);' }
)

$hashesBefore = @{}
foreach ($f in @('host/log-archive.js', 'host/serial-session.js')) {
  $hashesBefore[$f] = (Get-FileHash (Join-Path $root $f) -Algorithm SHA256).Hash
}
"BEFORE:"
$hashesBefore.GetEnumerator() | ForEach-Object { "  $($_.Key) = $($_.Value)" }

$results = @()
foreach ($m in $mutations) {
  $path = Join-Path $root $m.file
  $original = [IO.File]::ReadAllText($path)
  if ($original.IndexOf($m.from) -lt 0) {
    $results += [pscustomobject]@{ id = $m.id; what = $m.what; applied = 'NOT-FOUND'; mutatedHash = ''; exit = ''; redCount = ''; redTests = '' }
    continue
  }
  $idx = $original.IndexOf($m.from)
  $mutated = $original.Substring(0, $idx) + $m.toc + $original.Substring($idx + $m.from.Length)
  try {
    [IO.File]::WriteAllText($path, $mutated)
    $mutatedHash = (Get-FileHash $path -Algorithm SHA256).Hash
    $out = (& node --test --test-isolation=none 'test/log-persist.test.mjs' 2>&1 | Out-String)
    $code = $LASTEXITCODE
    # only lines that START with the red marker count; pass lines may embed it in error text
    $red = @($out -split "`r?`n" | Where-Object { $_.StartsWith([char]0x2716) } | ForEach-Object { $_.Trim() } | Select-Object -Unique)
    $totals = @($out -split "`r?`n" | Where-Object { $_ -match '^.{0,3}(tests|pass|fail) \d+' } | ForEach-Object { $_.Trim() })
    $results += [pscustomobject]@{
      id = $m.id; what = $m.what; applied = 'yes'; mutatedHash = $mutatedHash;
      exit = $code; redCount = $red.Count; redTests = ($red -join ' ;; '); totals = ($totals -join ' | ')
    }
    "$($m.id) exit=$code red=$($red.Count)"
  } finally {
    [IO.File]::WriteAllText($path, $original)
  }
}

""
"AFTER RESTORE:"
$restoreOk = $true
foreach ($f in @('host/log-archive.js', 'host/serial-session.js')) {
  $now = (Get-FileHash (Join-Path $root $f) -Algorithm SHA256).Hash
  $same = $now -eq $hashesBefore[$f]
  if (-not $same) { $restoreOk = $false }
  "  $f : $now same=$same"
}
"ALL_RESTORED = $restoreOk"

$results | Format-List | Out-String -Width 500 | Set-Content -Path (Join-Path $w 'mutate-results.txt') -Encoding utf8
$results | ForEach-Object { "$($_.id) [$($_.applied)] exit=$($_.exit) red=$($_.redCount)" }
