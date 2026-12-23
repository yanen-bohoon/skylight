# 变异必红：每条变异只改一处，跑本卡的用例，再还原并用 SHA256 核对。
# 兼容 Windows PowerShell 5.1（本机有，pwsh 7 没有）：写文件统一走 .NET 的 UTF8 无 BOM。
#   powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/evidence/mutations.ps1
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
Push-Location $root

function Write-Utf8([string]$path, [string]$text) {
  [IO.File]::WriteAllText($path, $text, $utf8NoBom)
}

try {
  $gateFile = Join-Path $root 'host/read-backpressure.js'
  $sessionFile = Join-Path $root 'host/serial-session.js'
  $originalGate = [IO.File]::ReadAllText($gateFile, [Text.Encoding]::UTF8)
  $originalSession = [IO.File]::ReadAllText($sessionFile, [Text.Encoding]::UTF8)
  $shaGate = (Get-FileHash $gateFile -Algorithm SHA256).Hash
  $shaSession = (Get-FileHash $sessionFile -Algorithm SHA256).Hash
  $pattern = '先放行再告警|两档都在安全窗口|排不空'
  $result = New-Object System.Collections.Generic.List[string]

  $result.Add('源文件 SHA256（还原基准）:')
  $result.Add("  host/read-backpressure.js  $shaGate")
  $result.Add("  host/serial-session.js     $shaSession")
  $result.Add('')

  function Invoke-Case([string]$id, [string]$file, [string]$original, [string[]]$mutations, [string]$logName) {
    $result.Add("== $id ==")
    foreach ($m in $mutations) { $result.Add("   变异: $m") }
    $text = $original
    foreach ($m in $mutations) {
      $pair = $m -split ' => ', 2
      if (-not $text.Contains($pair[0])) { throw "变异锚点没命中: $($pair[0])" }
      $text = $text.Replace($pair[0], $pair[1])
    }
    if ($mutations.Count -gt 0) { Write-Utf8 $file $text }
    $log = & node --test --test-isolation=none "--test-name-pattern=$pattern" 'test/source-backpressure.test.mjs' 2>&1
    Write-Utf8 (Join-Path $PSScriptRoot $logName) (($log | ForEach-Object { "$_" }) -join "`n")
    $result.Add("   " + (($log | Select-String -Pattern '^. pass ' | Select-Object -First 1).Line))
    $result.Add("   " + (($log | Select-String -Pattern '^. fail ' | Select-Object -First 1).Line))
    foreach ($line in ($log | Select-String -Pattern '^.{0,2}✖ ' | ForEach-Object { $_.Line })) { $result.Add("   红: $line") }
    foreach ($line in ($log | Select-String -Pattern 'AssertionError' | ForEach-Object { $_.Line.Trim() })) { $result.Add("   原因: $line") }
    $result.Add('')
    Write-Utf8 $file $original
    $shaNow = (Get-FileHash $file -Algorithm SHA256).Hash
    $result.Add("  还原后 SHA256: $shaNow")
    $result.Add('')
  }

  Invoke-Case 'M0 对照（未改动，应绿）' $gateFile $originalGate @() 'mut-M0-control.txt'
  Invoke-Case 'M1 把「先 resume」改回「只告警不放开」（应红）' $gateFile $originalGate @(
    '      this.#releaseAtSafeWindow(); =>      // 变异 M1：到点只告警、不放开（还原旧行为）'
  ) 'mut-M1-no-resume.txt'
  Invoke-Case 'M2 把「分批放行」改成「一次全放开」（应红）' $gateFile $originalGate @(
    '      if (this.#holds.size === 0) return; =>      return; // 变异 M2：一次全放开，放行窗口结束不再按回'
  ) 'mut-M2-one-shot.txt'
  Invoke-Case 'M3 把计数改回「只在到点那一刻按迟到算」（应红，红在排不空那条）' $sessionFile $originalSession @(
    '    const lostBytes = Math.max(0, arrivedBytes - readBytes - freeBytes); =>    const lostBytes = Math.max(0, Math.round((bytesPerSecond * (pausedMs - safeMs)) / 1000)); // 变异 M3：只按迟到算'
  ) 'mut-M3-lateness-only.txt'

  $shaGateNow = (Get-FileHash $gateFile -Algorithm SHA256).Hash
  $shaSessionNow = (Get-FileHash $sessionFile -Algorithm SHA256).Hash
  $result.Add("交付时 SHA256: gate=$shaGateNow 一致=$($shaGateNow -eq $shaGate)")
  $result.Add("交付时 SHA256: session=$shaSessionNow 一致=$($shaSessionNow -eq $shaSession)")
  Write-Utf8 (Join-Path $PSScriptRoot 'mutations-result.txt') ($result -join "`n")
  Write-Output ($result -join "`n")
} finally {
  Write-Utf8 $gateFile $originalGate
  Write-Utf8 $sessionFile $originalSession
  Pop-Location
}
