param(
    [string]$Out = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\deliverables\evidence\debug-d0\s3\s2\openocd-run.txt'
)
$ErrorActionPreference = 'Continue'
$ocd = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe'
$scripts = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\share\openocd\scripts'
$probe = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\scripts\debug-d0\s2-openocd-probe.tcl'
& $ocd -s $scripts -c 'telnet_port 0' -c 'gdb_port 0' -c 'tcl_port 0' -c 'bindto 127.0.0.1' -f 'board/esp32s3-builtin.cfg' -f $probe 2>&1 | Out-File -FilePath $Out -Encoding utf8
exit $LASTEXITCODE
