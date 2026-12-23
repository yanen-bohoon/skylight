param([string]$Source = 'D:\rune-vendor')
$ErrorActionPreference = 'Stop'
$revision = '7fca48d6336c57deee185f34d11bdedbe36d8d48'
$dest = Join-Path $PSScriptRoot '..\..\.rune'
$heap = 'crates\rune-gpu\src\dx12\descriptor_heap.rs'
$stamp = Join-Path $dest '.skylight'
$recipe = (Get-FileHash $PSCommandPath).Hash
if (Test-Path $dest) {
    $expected = "$recipe $((Get-FileHash (Join-Path $dest $heap)).Hash)"
    if ((Get-Content $stamp -Raw).Trim() -ne $expected) {
        throw "Rune recipe or heap changed. Move $dest aside and retry."
    }
    return
}

# Extract committed files only. Publish the complete tree in one rename.
$temp = "$dest-$([guid]::NewGuid().ToString('N'))"
try {
    git -C $Source archive --format=zip --output="$temp.zip" $revision Cargo.toml Cargo.lock crates
    if ($LASTEXITCODE) { throw "Cannot export Rune $revision" }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory("$temp.zip", $temp)
    $file = Join-Path $temp $heap
    $text = [IO.File]::ReadAllText($file)
    $old = 'pub const GENERAL_HEAP_CAPACITY: u32 = 1_000_000;'
    if (-not $text.Contains($old)) { throw 'Unexpected Rune descriptor heap' }
    $text = $text.Replace($old, 'pub const GENERAL_HEAP_CAPACITY: u32 = 65_536;').Replace('1,000,000', '65,536')
    [IO.File]::WriteAllText($file, $text)
    Set-Content (Join-Path $temp '.skylight') "$recipe $((Get-FileHash $file).Hash)" -Encoding ASCII
    [IO.Directory]::Move($temp, $dest)
} finally {
    if (Test-Path "$temp.zip") { Remove-Item -LiteralPath "$temp.zip" }
}
