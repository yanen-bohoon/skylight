# Final review round 3 - mutation probe (ASCII only so Windows PowerShell 5.1 parses it as ANSI)
$ErrorActionPreference = 'Stop'
$repo = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$outPath = Join-Path $env:TEMP 'rev3\p-mut-output.txt'
$log = New-Object System.Collections.Generic.List[string]
function Say($m) { $log.Add([string]$m); Write-Host $m }
function HashOf($p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash }
$nl = [string][char]10
$crlf = [string][char]13 + [string][char]10

$watched = @(
  'client-src/model/serial-log-model.js',
  'client-src/model/history-browser-model.js',
  'client-src/ui/sheets.js',
  'client-src/model/serial-log-settings-store.js',
  'host/log-archive.js',
  'host/rpc.js',
  'client.js'
)
$before = @{}
foreach ($f in $watched) { $before[$f] = HashOf (Join-Path $repo $f) }
Say '=== BEFORE (pristine workspace) ==='
foreach ($f in $watched) { Say ("  {0,-52} {1}" -f $f, $before[$f]) }

$results = New-Object System.Collections.Generic.List[object]

function RunMutation($label, $rel, $old, $new, $rebuild, $testFiles) {
  Say ''
  Say ("=== mutation {0} on {1} ===" -f $label, $rel)
  $path = Join-Path $repo $rel
  $text = [IO.File]::ReadAllText($path, $utf8)
  $oldNorm = $old.Replace($crlf, $nl)
  $newNorm = $new.Replace($crlf, $nl)
  $count = ([regex]::Matches($text, [regex]::Escape($oldNorm))).Count
  if ($count -ne 1) {
    Say ("  [ABORT] anchor matched {0} times (need exactly 1); mutation skipped" -f $count)
    $results.Add([pscustomobject]@{ Label = $label; Status = 'ABORT'; Tests = ''; Pass = ''; Fail = ''; Red = '' })
    return
  }
  try {
    [IO.File]::WriteAllText($path, $text.Replace($oldNorm, $newNorm), $utf8)
    if ($rebuild) {
      $buildOut = (& node (Join-Path $repo 'scripts/build-client.mjs') 2>&1 | Out-String).Trim()
      $buildOut = $buildOut -replace '[\r\n]+', ' / '
      Say ("  rebuild client.js: {0}" -f $buildOut)
    }
    $testOut = & node --test --test-isolation=none @testFiles 2>&1 | Out-String
    $tests = ([regex]::Match($testOut, 'tests (\d+)')).Groups[1].Value
    $passCount = ([regex]::Match($testOut, 'pass (\d+)')).Groups[1].Value
    $failCount = ([regex]::Match($testOut, 'fail (\d+)')).Groups[1].Value
    $failedNames = @([regex]::Matches($testOut, '(?m)^\u2716 (.+?) \([0-9.]+ms\)') | ForEach-Object { $_.Groups[1].Value.Trim() })
    Say ("  tests={0} pass={1} fail={2}" -f $tests, $passCount, $failCount)
    foreach ($n in $failedNames) { Say ("    failed: {0}" -f $n) }
    $red = if ([int]$failCount -gt 0) { 'RED' } else { 'GREEN(NOT RED!)' }
    Say ("  verdict: {0}" -f $red)
    $results.Add([pscustomobject]@{ Label = $label; Status = $red; Tests = $tests; Pass = $passCount; Fail = $failCount; Red = ($failedNames -join ' | ') })
    [IO.File]::WriteAllText((Join-Path $env:TEMP ("rev3\mut-" + $label + ".txt")), $testOut, $utf8)
  } finally {
    [IO.File]::WriteAllText($path, $text, $utf8)
    if ($rebuild) { & node (Join-Path $repo 'scripts/build-client.mjs') 2>&1 | Out-Null }
    $nowHash = HashOf $path
    $verdict = if ($nowHash -eq $before[$rel]) { "SHA256 identical " + $nowHash } else { "!!! SHA256 DIFF " + $nowHash + " != " + $before[$rel] }
    Say ("  restored {0}: {1}" -f $rel, $verdict)
  }
}

# R2-A1: drop the "source must be user" gate in readRetentionDays
$oldA1 = @'
  #readRetentionDays() {
    if (this.#retentionSource() !== 'user') return null;
    const value = this.#settings.logRetentionDays;
'@
$newA1 = @'
  #readRetentionDays() {
    const value = this.#settings.logRetentionDays;
'@
RunMutation 'R2-A1' 'client-src/model/serial-log-model.js' $oldA1 $newA1 $false @('test/log-viewer.test.mjs', 'test/log-viewer-ui.test.mjs')

# R2-A2: settings sheet no longer renders the "not set / following Host" hint
$oldA2 = @'
        retentionSourceOf(snapshot) === 'user'
          ? null
          : h('p', {
            className: 'dsl-field-hint',
            'data-dsl-log-retention-follows-host': 'true',
          }, retentionFollowsHostText(t, retentionSourceOf(snapshot), logArchiveSettings)),
'@
$newA2 = @'
        null,
'@
RunMutation 'R2-A2' 'client-src/ui/sheets.js' $oldA2 $newA2 $true @('test/log-viewer-ui.test.mjs')

# R2-B1: client goes back to guessing from summary counters, ignoring host removed
$oldB1 = @'
        const reason = hostReasons.has(name) ? hostReasons.get(name) : 'unknown';
'@
$newB1 = @'
        const reason = prune.crashed > 0 ? 'crash-residue' : (prune.evicted > 0 ? 'capacity' : 'retention');
'@
RunMutation 'R2-B1' 'client-src/model/history-browser-model.js' $oldB1 $newB1 $false @('test/log-viewer.test.mjs')

# R2-B2: host collapses crash-residue into retention
$oldB2 = @'
            summary.removed.push({ directoryName: name, reason: 'crash-residue' });
            summary.freedBytes += bytes;
            continue;
          }
          await this.#fs.rm(target, { recursive: true, force: false });
          summary.deleted += 1;
          summary.crashed += 1;
          summary.removed.push({ directoryName: name, reason: 'crash-residue' });
'@
$newB2 = @'
            summary.removed.push({ directoryName: name, reason: 'retention' });
            summary.freedBytes += bytes;
            continue;
          }
          await this.#fs.rm(target, { recursive: true, force: false });
          summary.deleted += 1;
          summary.crashed += 1;
          summary.removed.push({ directoryName: name, reason: 'retention' });
'@
RunMutation 'R2-B2' 'host/log-archive.js' $oldB2 $newB2 $false @('test/log-persist.test.mjs')

# R2-B3: RPC strips the new removed field
$oldB3 = @'
          return { ok: true, value: summary };
        } catch (error) {
          return failure(
            serviceErrorCode(error, 'session/prune-failed'),
'@
$newB3 = @'
          const { removed: dropped, ...rest } = summary;
          return { ok: true, value: rest };
        } catch (error) {
          return failure(
            serviceErrorCode(error, 'session/prune-failed'),
'@
RunMutation 'R2-B3' 'host/rpc.js' $oldB3 $newB3 $false @('test/log-viewer.test.mjs')

Say ''
Say '=== AFTER (all mutations restored) ==='
$allRestored = $true
foreach ($f in $watched) {
  $now = HashOf (Join-Path $repo $f)
  $same = $now -eq $before[$f]
  if (-not $same) { $allRestored = $false }
  Say ("  {0,-52} {1}  {2}" -f $f, $now, $(if ($same) { 'SAME' } else { 'DIFF != ' + $before[$f] }))
}
Say ("ALL_RESTORED = {0}" -f $allRestored.ToString().ToLower())
Say ''
Say '=== mutation summary ==='
foreach ($r in $results) { Say ("  {0,-8} {1,-16} tests={2} pass={3} fail={4} {5}" -f $r.Label, $r.Status, $r.Tests, $r.Pass, $r.Fail, $r.Red) }
[IO.File]::WriteAllText($outPath, ($log -join $nl) + $nl, $utf8)
