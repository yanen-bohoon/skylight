# Formal release built-in update config policy (ASCII-only, PS 5.1 compatible).
#
# Formal release candidates forbid build-time update config injection: payload/app must
# stay byte-identical to the reviewed repository tree so validate-release-package can
# verify every file. The copied repo placeholder must remain untouched; any injection
# environment variable fails fast before packaging.
param(
  [string]$PayloadRoot = ''
)
$ErrorActionPreference = 'Stop'

$feedVar = $env:SKYLIGHT_BUILD_UPDATE_FEED_URL
$keyVar = $env:SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY
if ($null -ne $feedVar -or $null -ne $keyVar) {
  throw 'build-time update config injection is forbidden in formal release builds: SKYLIGHT_BUILD_UPDATE_FEED_URL and SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY must not be set'
}

if (-not [string]::IsNullOrWhiteSpace($PayloadRoot)) {
  $placeholder = Join-Path $PayloadRoot 'app\update\builtin-config.json'
  if (-not (Test-Path -LiteralPath $placeholder -PathType Leaf)) {
    throw 'built-in update config placeholder missing from payload'
  }
}
