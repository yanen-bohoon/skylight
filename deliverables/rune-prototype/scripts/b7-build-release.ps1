param(
  [string]$OutRoot = 'D:\rune-b7-release',
  [string]$PackageName = '',
  [string]$TargetDir = 'D:\rune-target',
  [string]$NodeRuntime = '',
  [string]$RuneSource = 'D:\rune-vendor',
  [string]$Cargo = '',
  [string]$Npm = 'npm.cmd',
  [switch]$SkipBuild,
  [switch]$RequireCleanSource
)
if ($RequireCleanSource -and $SkipBuild) {
  throw '-RequireCleanSource cannot be combined with -SkipBuild; a clean source package requires a fresh build'
}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# B7 formal build: cargo release + bundled Node LTS + app/host/mcp/CLI + production node_modules.
# ASCII-only source; Chinese product names are built from code points for PS 5.1 compatibility.
if ([string]::IsNullOrWhiteSpace($PackageName)) {
  $PackageName = [string][char]0x660E + [char]0x7A97 + ' 0.5.0 ' + [char]0x6B63 + [char]0x5F0F + [char]0x5305
}
if ([string]::IsNullOrWhiteSpace($NodeRuntime)) {
  $NodeRuntime = 'D:\rune-b1-release\' + [string][char]0x660E + [char]0x7A97 + ' ' + [char]0x53D1 + [char]0x5E03 + [char]0x9A8C + [char]0x8BC1 + '\runtime'
}
$exeName = [string][char]0x660E + [char]0x7A97 + '.exe'
$appName = [string][char]0x660E + [char]0x7A97
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = [IO.Path]::GetFullPath((Join-Path $scriptDir '..\..\..'))
$appDir = Join-Path $repo 'deliverables\rune-prototype\app'
$expectedNodeSha = '3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5'
$expectedLicenseSha = '8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c'

function Get-GitSourceState {
  param([string]$RepoRoot)
  $savedErrorAction = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $headErrPath = [IO.Path]::GetTempFileName()
    try {
      $headRaw = @(& git -C $RepoRoot rev-parse HEAD 2>$headErrPath)
      $headExit = $LASTEXITCODE
      $headErrText = [string](Get-Content -Raw -LiteralPath $headErrPath -ErrorAction SilentlyContinue)
    } finally {
      Remove-Item -LiteralPath $headErrPath -Force -ErrorAction SilentlyContinue
    }
    if ($headExit -ne 0) {
      $detail = ($headErrText -replace '\s+', ' ').Trim()
      throw "git rev-parse HEAD failed with exit code $($headExit): $detail"
    }
    $head = (($headRaw | ForEach-Object { [string]$_ }) -join "`n").Trim()
    if ($head -notmatch '^[0-9a-f]{40}$') {
      throw "git rev-parse HEAD returned invalid revision: $head"
    }

    $statusErrPath = [IO.Path]::GetTempFileName()
    try {
      $statusRaw = @(& git -C $RepoRoot --no-optional-locks status --porcelain --untracked-files=all 2>$statusErrPath)
      $statusExit = $LASTEXITCODE
      $statusErrText = [string](Get-Content -Raw -LiteralPath $statusErrPath -ErrorAction SilentlyContinue)
    } finally {
      Remove-Item -LiteralPath $statusErrPath -Force -ErrorAction SilentlyContinue
    }
    if ($statusExit -ne 0) {
      $detail = ($statusErrText -replace '\s+', ' ').Trim()
      throw "git status failed with exit code $($statusExit): $detail"
    }
    $status = @($statusRaw | ForEach-Object { [string]$_ })
    return @{ Head = $head; Status = $status; Dirty = ($status.Count -gt 0) }
  } finally {
    $ErrorActionPreference = $savedErrorAction
  }
}

if ($RequireCleanSource) {
  $preflight = Get-GitSourceState -RepoRoot $repo
  if ($preflight.Dirty) {
    $preview = ($preflight.Status | Select-Object -First 10) -join '; '
    throw "source tree is dirty and -RequireCleanSource is set: $($preflight.Status.Count) path(s): $preview"
  }
}

if ([string]::IsNullOrWhiteSpace($Cargo)) {
  $command = Get-Command cargo.exe -ErrorAction SilentlyContinue
  if ($null -ne $command) { $Cargo = $command.Source }
  elseif (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe')) {
    $Cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
  } else {
    throw 'cargo.exe not found; pass -Cargo <path>'
  }
}
if (-not (Test-Path -LiteralPath (Join-Path $NodeRuntime 'node.exe') -PathType Leaf)) {
  throw "bundled Node runtime not found: $NodeRuntime\node.exe"
}

$buildStarted = Get-Date
if (-not $SkipBuild) {
  & (Join-Path $PSScriptRoot 'dx12/prepare.ps1') -Source $RuneSource
  Push-Location $appDir
  try {
    & $Cargo build --release --target-dir $TargetDir
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
}
$exeSource = Join-Path $TargetDir 'release\rune-skylight-prototype.exe'
if (-not (Test-Path -LiteralPath $exeSource -PathType Leaf)) { throw "release executable missing: $exeSource" }

$packageRoot = Join-Path $OutRoot $PackageName
if (Test-Path -LiteralPath $packageRoot) {
  $resolved = [IO.Path]::GetFullPath($packageRoot)
  $outFull = [IO.Path]::GetFullPath($OutRoot).TrimEnd([char[]]@('\', '/'))
  if (-not $resolved.StartsWith($outFull + '\')) { throw "refusing to clean outside OutRoot: $resolved" }
  Remove-Item -LiteralPath $packageRoot -Recurse -Force
}
$payload = Join-Path $packageRoot 'payload'
New-Item -ItemType Directory -Path $payload -Force | Out-Null

Copy-Item -LiteralPath $exeSource -Destination (Join-Path $payload $exeName)
$exeSha = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $payload $exeName)).Hash.ToLower()
foreach ($dir in @('app', 'host', 'mcp')) {
  Copy-Item -LiteralPath (Join-Path $repo $dir) -Destination (Join-Path $payload $dir) -Recurse -Force
}

# Built-in update config is read-only for the client. With no build-time injection the
# copied repo placeholder must stay byte-identical (validate-release-package compares
# payload/app against the repo). Build-time env injection requires both HTTPS feed and
# trusted public key together.
$builtinConfigPath = Join-Path $payload 'app\update\builtin-config.json'
$buildUpdateFeed = [string]$env:SKYLIGHT_BUILD_UPDATE_FEED_URL
$buildUpdateKey = [string]$env:SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY
if (-not [string]::IsNullOrWhiteSpace($buildUpdateFeed) -or -not [string]::IsNullOrWhiteSpace($buildUpdateKey)) {
  if ([string]::IsNullOrWhiteSpace($buildUpdateFeed) -or [string]::IsNullOrWhiteSpace($buildUpdateKey)) {
    throw 'SKYLIGHT_BUILD_UPDATE_FEED_URL and SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY must be set together'
  }
  $buildUpdateFeed = $buildUpdateFeed.Trim()
  if (-not $buildUpdateFeed.StartsWith('https://', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'SKYLIGHT_BUILD_UPDATE_FEED_URL must use https://'
  }
  $builtinUpdate = [ordered]@{
    schemaVersion = 1
    feedUrl = $buildUpdateFeed
    publicKey = $buildUpdateKey.Trim()
  }
  [IO.File]::WriteAllText($builtinConfigPath, ($builtinUpdate | ConvertTo-Json -Depth 3), $utf8)
}
if (-not (Test-Path -LiteralPath $builtinConfigPath -PathType Leaf)) {
  throw 'built-in update config placeholder missing from payload'
}
$cliDir = Join-Path $payload 'scripts'
New-Item -ItemType Directory -Path $cliDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repo 'scripts\serial-cli.mjs') -Destination (Join-Path $cliDir 'serial-cli.mjs')
$iconDir = Join-Path $payload 'icon'
New-Item -ItemType Directory -Path $iconDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repo 'build\icon.ico') -Destination (Join-Path $iconDir 'icon.ico')
Copy-Item -LiteralPath (Join-Path $repo 'icon.svg') -Destination (Join-Path $iconDir 'icon.svg')

$runtimeDir = Join-Path $payload 'runtime'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
$nodeSource = Join-Path $NodeRuntime 'node.exe'
$licenseSource = Join-Path $NodeRuntime 'LICENSE'
if (-not (Test-Path -LiteralPath $licenseSource -PathType Leaf)) { throw "Node LICENSE missing: $licenseSource" }
$nodeSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeSource).Hash.ToLower()
$licenseSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $licenseSource).Hash.ToLower()
if ($nodeSha -ne $expectedNodeSha) { throw "bundled node.exe SHA-256 mismatch: $nodeSha" }
if ($licenseSha -ne $expectedLicenseSha) { throw "bundled LICENSE SHA-256 mismatch: $licenseSha" }
Copy-Item -LiteralPath $nodeSource -Destination (Join-Path $runtimeDir 'node.exe')
Copy-Item -LiteralPath $licenseSource -Destination (Join-Path $runtimeDir 'LICENSE')
$nodeVersion = (& (Join-Path $runtimeDir 'node.exe') --version).Trim()

# Production node_modules: install exactly the lockfile without devDependencies.
# `npm ls --omit=dev` varies by npm build on this machine, so stage a clean install instead.
$staging = Join-Path $OutRoot '_node-prod'
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repo 'package-lock.json') -Destination $staging
$stagingPkg = Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
# The repo's postinstall ensures Electron for the (now retired) shell and its tests.
# It must not run in the production staging tree; dependency install scripts still run
# so cpu-features/sshcrypto are built for the bundled Node ABI.
if ($null -ne $stagingPkg.scripts -and $null -ne $stagingPkg.scripts.PSObject.Properties['postinstall']) {
  $stagingPkg.scripts.PSObject.Properties.Remove('postinstall')
}
[IO.File]::WriteAllText((Join-Path $staging 'package.json'), ($stagingPkg | ConvertTo-Json -Depth 6), $utf8)
Push-Location $staging
try {
  & $Npm ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed with exit code $LASTEXITCODE" }
} finally { Pop-Location }
$stagedModules = Join-Path $staging 'node_modules'
if (-not (Test-Path -LiteralPath $stagedModules -PathType Container)) { throw "npm ci produced no node_modules in $staging" }
if (Test-Path -LiteralPath (Join-Path $stagedModules 'electron')) { throw 'production node_modules still contains electron' }
if (Test-Path -LiteralPath (Join-Path $stagedModules 'electron-builder')) { throw 'production node_modules still contains electron-builder' }
foreach ($native in @('cpu-features\build\Release\cpufeatures.node', 'ssh2\lib\protocol\crypto\build\Release\sshcrypto.node')) {
  if (-not (Test-Path -LiteralPath (Join-Path $stagedModules $native) -PathType Leaf)) { throw "native module was not built: $native" }
}
Copy-Item -LiteralPath $stagedModules -Destination (Join-Path $payload 'node_modules') -Recurse -Force
$productionModules = @(Get-ChildItem -LiteralPath (Join-Path $payload 'node_modules') -Directory -Force).Count
if ($productionModules -lt 10) { throw "production node_modules is too small ($productionModules top-level packages)" }
Remove-Item -LiteralPath $staging -Recurse -Force

$repoPkg = Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$payloadPkg = [ordered]@{
  name = $repoPkg.name
  version = $repoPkg.version
  private = $true
  productName = $repoPkg.productName
  description = $repoPkg.description
  type = 'module'
  main = 'app/main.mjs'
  dependencies = $repoPkg.dependencies
}
$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
[IO.File]::WriteAllText((Join-Path $payload 'package.json'), ($payloadPkg | ConvertTo-Json -Depth 4), $utf8)

$sourceState = Get-GitSourceState -RepoRoot $repo
$head = $sourceState.Head
$status = @($sourceState.Status)
if ($RequireCleanSource -and $sourceState.Dirty) {
  $preview = ($status | Select-Object -First 10) -join '; '
  throw "source tree is dirty and -RequireCleanSource is set: $($status.Count) path(s): $preview"
}
$versionText = @(
  "product=Skylight",
  "version=$($repoPkg.version)",
  "sourceHead=$head",
  "sourceDirty=$($status.Count -gt 0)",
  "builtAt=$((Get-Date).ToString('o'))",
  "nodeVersion=$nodeVersion",
  "nodeExeSha256=$nodeSha",
  "nodeLicenseSha256=$licenseSha"
) -join "`n"
[IO.File]::WriteAllText((Join-Path $payload 'VERSION'), $versionText + "`n", $utf8)

# Installer / uninstaller / rollback are package-level scripts, not part of the payload.
Copy-Item -LiteralPath (Join-Path $scriptDir 'b7-package\install.ps1') -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $scriptDir 'b7-package\uninstall.ps1') -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $scriptDir 'b7-package\rollback.ps1') -Destination $packageRoot
Get-ChildItem -LiteralPath (Join-Path $scriptDir 'b7-package') -Filter 'README-*' -File | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $packageRoot
}

$manifestPath = Join-Path $packageRoot 'package-manifest.json'
$entries = [System.Collections.Generic.List[object]]::new()
$totalBytes = 0L
Get-ChildItem -LiteralPath $packageRoot -Recurse -File -Force | Sort-Object FullName | ForEach-Object {
  if ($_.FullName -eq $manifestPath) { return }
  $relative = $_.FullName.Substring($packageRoot.Length).TrimStart([char[]]@('\', '/')).Replace('\', '/')
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLower()
  $totalBytes += $_.Length
  $entries.Add([ordered]@{ path = $relative; bytes = $_.Length; sha256 = $hash })
}
$manifest = [ordered]@{
  product = 'Skylight'
  version = $repoPkg.version
  packageName = $PackageName
  builtAt = (Get-Date).ToString('o')
  sourceHead = $head
  sourceDirty = ($status.Count -gt 0)
  nodeVersion = $nodeVersion
  nodeExeSha256 = $nodeSha
  nodeLicenseSha256 = $licenseSha
  exeName = $exeName
  exeSha256 = $exeSha
  files = $entries.ToArray()
  fileCount = $entries.Count
  totalBytes = $totalBytes
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 6), $utf8)

$elapsed = [Math]::Round(((Get-Date) - $buildStarted).TotalSeconds, 3)
$result = [ordered]@{
  ok = $true
  packageRoot = $packageRoot
  payload = $payload
  manifest = $manifestPath
  fileCount = $entries.Count
  totalBytes = $totalBytes
  exe = (Join-Path $payload $exeName)
  exeSha256 = $exeSha
  nodeVersion = $nodeVersion
  nodeExeSha256 = $nodeSha
  productionModules = $productionModules
  sourceHead = $head
  sourceDirty = ($status.Count -gt 0)
  seconds = $elapsed
}
$resultPath = Join-Path $OutRoot 'b7-build.json'
[IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Depth 6), $utf8)
$result | ConvertTo-Json -Depth 6
