# U-log-persist-retention · 查看器双闸门：三条变异必红（亲跑，逐条还原并核 SHA256）
# 复跑：powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/evidence/log-viewer-byte-gate/mutations.ps1
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$model = Join-Path $root 'client-src\model\archive-viewer-model.js'
$client = Join-Path $root 'client.js'
$script = Join-Path $root 'scripts\build-client.mjs'

function Hash([string]$path) { (Get-FileHash -Algorithm SHA256 -Path $path).Hash }

$modelBefore = Hash $model
$clientBefore = Hash $client
Write-Output "BEFORE model  = $modelBefore"
Write-Output "BEFORE client = $clientBefore"

$mutations = @(
  @{
    id     = 'M1'
    label  = '把字节闸门去掉（只留行数闸门）'
    find   = 'while (dropCount < lines.length && bytes > this.#maxBytes) {'
    revert = 'while (dropCount < lines.length && bytes > Number.MAX_SAFE_INTEGER) {'
  },
  @{
    id     = 'M2'
    label  = '把行数闸门去掉（只留字节闸门）'
    find   = 'let dropCount = Math.max(0, lines.length - this.#maxLines);'
    revert = 'let dropCount = 0;'
  },
  @{
    id     = 'M3'
    label  = '把「从最旧释放」改成「从最新释放」'
    find   = 'this.#lines = lines.slice(dropCount);'
    revert = 'this.#lines = lines.slice(0, lines.length - dropCount);'
  }
)

$results = @()
foreach ($mutation in $mutations) {
  $before = [System.IO.File]::ReadAllText($model)
  $count = ([regex]::Matches($before, [regex]::Escape($mutation.find))).Count
  if ($count -ne 1) { throw "$($mutation.id): 注入点出现 $count 次，脚本拒绝继续" }
  $after = $before.Replace($mutation.find, $mutation.revert)
  [System.IO.File]::WriteAllText($model, $after, (New-Object System.Text.UTF8Encoding($false)))
  & node $script | Out-Null

  Write-Output ''
  Write-Output "== $($mutation.id) · $($mutation.label) =="
  $output = & node --test --test-isolation=none 'test/log-viewer.test.mjs' 'test/log-viewer-ui.test.mjs' 2>&1 | Out-String
  $fail = [regex]::Match($output, 'fail (\d+)').Groups[1].Value
  $pass = [regex]::Match($output, 'pass (\d+)').Groups[1].Value
  $tests = [regex]::Match($output, 'tests (\d+)').Groups[1].Value
  $names = [regex]::Matches($output, '(?m)^✖ (item27[^\r\n]*)') | ForEach-Object { $_.Groups[1].Value.Trim() } | Sort-Object -Unique
  if (-not $fail) { $fail = '?' }
  Write-Output "  tests=$tests pass=$pass fail=$fail"
  foreach ($name in $names) { Write-Output "  RED: $name" }
  $results += [pscustomobject]@{ Id = $mutation.id; Tests = $tests; Pass = $pass; Fail = $fail; Red = ($names -join ' | ') }

  [System.IO.File]::WriteAllText($model, $before, (New-Object System.Text.UTF8Encoding($false)))
  & node $script | Out-Null
}

$modelAfter = Hash $model
$clientAfter = Hash $client
Write-Output ''
Write-Output "AFTER model  = $modelAfter  SAME=$($modelAfter -eq $modelBefore)"
Write-Output "AFTER client = $clientAfter  SAME=$($clientAfter -eq $clientBefore)"
Write-Output "ALL_RESTORED=$($modelAfter -eq $modelBefore -and $clientAfter -eq $clientBefore)"
$results | Format-Table -AutoSize | Out-String -Width 240 | Write-Output
if (-not ($modelAfter -eq $modelBefore -and $clientAfter -eq $clientBefore)) { exit 1 }
