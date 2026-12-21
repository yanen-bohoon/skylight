param(
    [string]$Port = 'COM19',
    [int]$Seconds = 720,
    [string]$Out = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s1\serial-11min.txt'
)

# Read-only serial observation for the ESP32-S3 USB Serial/JTAG CDC port.
# Does not flash, erase, reset explicitly, or change DTR/RTS.
$ErrorActionPreference = 'Continue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter($Out, $false, $utf8)
$start = Get-Date
$end = $start.AddSeconds($Seconds)
$attempt = 0
$opened = $false
$serial = $null
$total = 0
$disconnects = 0

try {
    while ((Get-Date) -lt $end) {
        if (-not $opened) {
            $attempt++
            try {
                $serial = New-Object System.IO.Ports.SerialPort $Port,115200,'None',8,'One'
                $serial.DtrEnable = $false
                $serial.RtsEnable = $false
                $serial.ReadTimeout = 500
                $serial.Open()
                $opened = $true
                $writer.WriteLine("# OPEN at=$([DateTime]::UtcNow.ToString('o')) attempt=$attempt")
                $writer.Flush()
            } catch {
                $writer.WriteLine("# OPEN_FAILED at=$([DateTime]::UtcNow.ToString('o')) attempt=$attempt error=$($_.Exception.Message)")
                $writer.Flush()
                Start-Sleep -Seconds 2
                continue
            }
        }
        try {
            $chunk = $serial.ReadExisting()
            if ($chunk.Length -gt 0) {
                $total += $chunk.Length
                $writer.Write("# CHUNK at=$([DateTime]::UtcNow.ToString('o')) chars=$($chunk.Length)`n")
                $writer.Write($chunk)
                if (-not $chunk.EndsWith("`n")) { $writer.Write("`n") }
                $writer.Flush()
            }
        } catch {
            $disconnects++
            $writer.WriteLine("# DISCONNECT at=$([DateTime]::UtcNow.ToString('o')) error=$($_.Exception.Message)")
            $writer.Flush()
            try { $serial.Close() } catch {}
            $opened = $false
        }
        Start-Sleep -Milliseconds 50
    }
} finally {
    $writer.WriteLine("# END at=$([DateTime]::UtcNow.ToString('o')) totalChars=$total disconnects=$disconnects")
    $writer.Flush()
    $writer.Close()
    if ($opened -and $null -ne $serial) {
        try { $serial.Close() } catch {}
    }
}
