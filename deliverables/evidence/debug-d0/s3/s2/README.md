# S2 OpenOCD probe (read-only / short halt)

- Tool: `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe` (SHA256 `46ffe44c…d14d878`).
- Config: `share/openocd/scripts/board/esp32s3-builtin.cfg` → `interface/esp_usb_jtag.cfg` (VID:PID 303A:1001) → `target/esp32s3.cfg` → `target/esp_common.cfg` → `target/xtensa-core-esp32s3.cfg`.
- Servers: `telnet_port 0`, `gdb_port 0`, `tcl_port 0`, `bindto 127.0.0.1` (no externally reachable server).
- Probe script: `scripts/debug-d0/s2-openocd-probe.tcl` — `init`, list targets, short `halt`, read CPU0/CPU1 state/PC/PS/A1, `resume`, verify state, `shutdown`.
- Safety: no `reset`, no flash/load, no eFuse/security, no breakpoints/watchpoints; serial COM19 is closed before this runs and reopened after; receiver left running.
- Owner ELF for best-effort symbolization: `owner-receiver.elf` (RS workspace existing `target/.../release/receiver`, SHA256 `36528f71…eccce3`). The device image was written externally; exact hash is not verified (see `../s2/owner-image-facts.md`).
- Run wrapper: `scripts/debug-d0/s2-openocd-run.ps1` (writes `openocd-run.txt`).

## Result (2026-12-18)

### After owner installed oem37/libwdi WinUSB (current)

- `resources-pre-retry.txt`: MI_02 `InfPath=oem37.inf`, `Provider=libwdi`, `Version=6.1.7600.16386`, `Service=WinUSB`, `ProblemCode=0`; COM19 OK.
- `openocd-run.txt`: device found serial `CC:68:C7:8D:B4:0C`; JTAG taps CPU0/CPU1 `0x120034e5`; **CPU0 Examination succeed**; **CPU1 `Unexpected OCD_ID=00000000` / Examination failed**.
- CPU0 halted: PC `0x42015a2b`, PS `0x00060920`, A1 `0x3fcdb1a0`; `resume ok`; `serial-post-retry.txt` shows `RX ready` ×5; `resources-post-retry.txt` openocd processes 0, COM19 OK, listener 55347 count 0.
- Connection impact: OpenOCD `targets`/examine reported debug controller + core reset, CPU0 halted at `0x42015AA2`, reset cause 21 (USB UART reset); attribution unproven, marked as connection-time reset/halt.
- GDB finding: despite `gdb_port 0`, OpenOCD opened temporary GDB server port 55347; it was closed at shutdown; bind address not proven. Do not treat port 0 as reliable disable.
- `curstate` is not a command in this OpenOCD build; state taken from `Target halted` log + serial. Script semantics unchanged.
- `addr2line.txt`: both owner and isolated ELF map PC to `<esp_hal::delay::Delay>::delay` (no source line); device image hash unverified.

### Before driver install (historical, preserved)

- `openocd-run-pre-driver.txt`: `libusb_open() failed with LIBUSB_ERROR_NOT_FOUND`; `esp_usb_jtag: could not find or open device!`.
- `libusb-debug-pre-driver.txt`: libusb v1.0.26 saw composite device but `libusb_open` returned -5; libusbK/UsbDk unavailable.
- No target/core/PC; receiver stayed online (`serial-post-openocd.txt`); no flash/breakpoints/eFuse.

Details in `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`.
