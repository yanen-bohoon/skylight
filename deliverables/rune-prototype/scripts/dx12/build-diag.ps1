# Build a separate instrumented executable. Never instrument the production copy.
param(
    [Parameter(Mandatory=$true)][string]$Work,
    [string]$Source = 'D:\rune-vendor'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..\..\..\..").Path
New-Item -ItemType Directory -Path $Work | Out-Null
$Work = (Resolve-Path $Work).Path
$revision = '7fca48d6336c57deee185f34d11bdedbe36d8d48'
git -C $Source archive --format=tar --output="$Work\r.tar" $revision crates Cargo.toml Cargo.lock
if ($LASTEXITCODE) { throw 'Cannot export Rune' }
New-Item -ItemType Directory "$Work\rune" | Out-Null
tar -xf "$Work\r.tar" -C "$Work\rune"
if ($LASTEXITCODE) { throw 'Cannot unpack Rune' }
python "$PSScriptRoot\instrument.py" "$Work\rune"
if ($LASTEXITCODE) { throw 'Cannot instrument Rune' }
$app = "$Work\deliverables\rune-prototype\app"
New-Item -ItemType Directory "$Work\deliverables\rune-prototype","$Work\shell","$Work\build" | Out-Null
Copy-Item "$root\shell\icon.png" "$Work\shell"
Copy-Item "$root\build\icon.ico" "$Work\build"
Copy-Item "$root\deliverables\rune-prototype\app" $app -Recurse
$manifest = "$app\Cargo.toml"
[IO.File]::WriteAllText($manifest, [IO.File]::ReadAllText($manifest).Replace('../.rune/', '../../../rune/'))
Push-Location $app
try {
    cargo build --release --locked --offline --target-dir "$Work\target"
    if ($LASTEXITCODE) { throw 'Diagnostic build failed' }
} finally { Pop-Location }
