# S2 OpenOCD probe (read-only / short halt)

- Tool: `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe` (SHA256 `46ffe44c…d14d878`).
- Config: `share/openocd/scripts/board/esp32s3-builtin.cfg` → `interface/esp_usb_jtag.cfg` (VID:PID 303A:1001) → `target/esp32s3.cfg` → `target/esp_common.cfg` → `target/xtensa-core-esp32s3.cfg`.
- Servers: current runner uses `gdb_port disabled`, `telnet_port disabled`, `tcl_port disabled`, `bindto 127.0.0.1`. Old `*_port 0` run is preserved as `openocd-run-gdbport0.txt` (it opened GDB 55347).
- Probe script: `scripts/debug-d0/s2-openocd-probe.tcl` — `init`, list targets, short `halt`, read CPU0/CPU1 state/PC/PS/A1, `resume`, verify state, `shutdown`.
- Safety: no `reset`, no flash/load, no eFuse/security, no breakpoints/watchpoints; serial COM19 is closed before this runs and reopened after; receiver left running.
- Owner ELF for best-effort symbolization: `owner-receiver.elf` (RS workspace existing `target/.../release/receiver`, SHA256 `36528f71…eccce3`). The device image was written externally; exact hash is not verified (see `../s2/owner-image-facts.md`).
- Run wrapper: `scripts/debug-d0/s2-openocd-run.ps1` (writes `openocd-run.txt` stdout, `openocd-run.err.txt` stderr, `openocd-command.txt`, `port-sampling.ndjson`).

## Result (2026-12-18)

### After owner installed oem37/libwdi WinUSB; runner ports disabled (current)

- `resources-pre-retry.txt`: MI_02 `InfPath=oem37.inf`, `Provider=libwdi`, `Version=6.1.7600.16386`, `Service=WinUSB`, `ProblemCode=0`; COM19 OK.
- `openocd-run.err.txt`: device found serial `CC:68:C7:8D:B4:0C`; JTAG taps CPU0/CPU1 `0x120034e5`; **CPU0 Examination succeed**; **CPU1 `Unexpected OCD_ID=00000000` / Examination failed**.
- `openocd-command.txt` records `gdb_port disabled`/`telnet_port disabled`/`tcl_port disabled` + `bindto 127.0.0.1`; log has `gdb port disabled` and **no** `starting gdb server`/`Listening on port`.
- `port-sampling.ndjson`: PID 26444 running sample `listenCount=0`; post-exit `listenCount=0`, `processPresent=false`; no stale 55347 listener.
- CPU0 halted: PC `0x42015a2b`, PS `0x00060920`, A1 `0x3fcdb1a0`; `resume ok`; `serial-post-disabled-ports.txt` shows boot + `RX ready` ×4; `resources-post-disabled-ports.txt` openocd 0, COM19 OK, stale listener 0.
- Connection impact: OpenOCD `targets`/examine reported debug controller + core reset, CPU0 halted at `0x42015A50`, reset cause 21 (USB UART reset); attribution unproven, marked as connection-time reset/halt.
- Old `gdb_port 0` run (`openocd-run-gdbport0.txt`) opened GDB 55347; it is closed. `0` is auto-assign, not disable; current runner uses `disabled`.
- `curstate` is not a command in this OpenOCD build; state taken from `Target halted` log + serial. Script semantics unchanged.
- `addr2line.txt`: both owner and isolated ELF map PC to `<esp_hal::delay::Delay>::delay` (no source line); device image hash unverified.
- CPU1 analysis: OpenOCD config defaults to two taps (`_ONLYCPU=3`, `_ESP_SMP_TARGET=1`), so not single-CPU. C sdkconfig is dual-core (`CONFIG_FREERTOS_UNICORE is not set`) and is not the owner image; RS receiver has no sdkconfig and never calls `CpuControl::start_app_core`/`start_core1`. “CPU1 unstarted/held in reset” is consistent but **undetermined**; no forced examine/reset.

### Before driver install (historical, preserved)

- `openocd-run-pre-driver.txt`: `libusb_open() failed with LIBUSB_ERROR_NOT_FOUND`; `esp_usb_jtag: could not find or open device!`.
- `libusb-debug-pre-driver.txt`: libusb v1.0.26 saw composite device but `libusb_open` returned -5; libusbK/UsbDk unavailable.
- No target/core/PC; receiver stayed online (`serial-post-openocd.txt`); no flash/breakpoints/eFuse.

Details in `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`.
