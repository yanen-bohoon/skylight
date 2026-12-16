# Summarise viewport-scroll gate evidence: stability runs + old/new A/B, min/median/max.
# ASCII only: Windows PowerShell 5.1 reads non-BOM UTF-8 scripts as ANSI.
$ErrorActionPreference = 'Stop'
$dir = 'C:\Users\Administrator\AppData\Local\Temp\dsh-R7C5cs\perfgate'
$rows = @()
foreach ($file in (Get-ChildItem $dir -File -Filter '*.txt')) {
  if ($file.Name -notmatch '^(stab_\d+|ab_OLD_\d+|ab_NEW_\d+|before1|oldgate_smoke)\.txt$') { continue }
  $text = [System.IO.File]::ReadAllText($file.FullName)
  $m = [regex]::Match($text, '\[viewport-bench\] 2 .*?median ([\d.]+)ms.*?p95 ([\d.]+)ms.*?worst ([\d.]+)ms')
  $smallM = [regex]::Match($text, '4000[^\d]{0,4}median ([\d.]+)ms')
  $failM = [regex]::Match($text, '(?m)\bfail (\d+)\b')
  $largeMedian = if ($m.Success) { [double]$m.Groups[1].Value } else { $null }
  $smallMedian = if ($smallM.Success) { [double]$smallM.Groups[1].Value } else { $null }
  $rows += [pscustomobject]@{
    set = $file.Name
    median = $largeMedian
    p95 = $(if ($m.Success) { [double]$m.Groups[2].Value } else { $null })
    worst = $(if ($m.Success) { [double]$m.Groups[3].Value } else { $null })
    smallMedian = $smallMedian
    ratio = $(if ($largeMedian -and $smallMedian) { [math]::Round($largeMedian / $smallMedian, 3) } else { $null })
    fail = $(if ($failM.Success) { [int]$failM.Groups[1].Value } else { -1 })
  }
}

function Stats($values) {
  $s = @($values | Where-Object { $_ -ne $null } | Sort-Object)
  if ($s.Count -eq 0) { return 'n/a' }
  $n = $s.Count
  $median = if ($n % 2 -eq 1) { $s[[int][math]::Floor($n / 2)] } else { [math]::Round(($s[$n / 2 - 1] + $s[$n / 2]) / 2, 3) }
  return ("min {0:N3} / median {1:N3} / max {2:N3}  (n={3})" -f $s[0], $median, $s[$n - 1], $n)
}

Write-Output "=== per-run table ==="
$rows | Sort-Object set | ForEach-Object {
  Write-Output ("{0,-16} fail={1,2} median={2,7:N3} p95={3,7:N3} worst={4,7:N3} small4000={5,7:N3} ratio={6,6:N2}" -f $_.set, $_.fail, $_.median, $_.p95, $_.worst, $_.smallMedian, $_.ratio)
}

Write-Output ""
Write-Output "=== distributions ==="
foreach ($g in @(@{ name = 'NEW gate, after heavy file (stab_*)'; pick = 'stab_' },
                @{ name = 'NEW gate, A/B interleaved (ab_NEW_*)'; pick = 'ab_NEW_' },
                @{ name = 'OLD 8ms gate, A/B interleaved (ab_OLD_*)'; pick = 'ab_OLD_' })) {
  $subset = @($rows | Where-Object { $_.set -like ($g.pick + '*') })
  Write-Output $g.name
  Write-Output ("  large median  " + (Stats ($subset | ForEach-Object { $_.median })))
  Write-Output ("  large p95     " + (Stats ($subset | ForEach-Object { $_.p95 })))
  Write-Output ("  large worst   " + (Stats ($subset | ForEach-Object { $_.worst })))
  if (@($subset | Where-Object { $_.smallMedian -ne $null }).Count -gt 0) {
    Write-Output ("  small median  " + (Stats ($subset | ForEach-Object { $_.smallMedian })))
    Write-Output ("  ratio         " + (Stats ($subset | ForEach-Object { $_.ratio })))
  }
  Write-Output ("  verdicts      " + (($subset | Group-Object fail | ForEach-Object { "fail=$($_.Name):$($_.Count)" }) -join ', '))
}
