# S2 OpenOCD probe (read-only / short halt)

- Tool: `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe` (SHA256 `46ffe44c…d14d878`).
- Config: `share/openocd/scripts/board/esp32s3-builtin.cfg` → `interface/esp_usb_jtag.cfg` (VID:PID 303A:1001) → `target/esp32s3.cfg` → `target/esp_common.cfg` → `target/xtensa-core-esp32s3.cfg`.
- Servers: `telnet_port 0`, `gdb_port 0`, `tcl_port 0`, `bindto 127.0.0.1` (no externally reachable server).
- Probe script: `scripts/debug-d0/s2-openocd-probe.tcl` — `init`, list targets, short `halt`, read CPU0/CPU1 state/PC/PS/A1, `resume`, verify state, `shutdown`.
- Safety: no `reset`, no flash/load, no eFuse/security, no breakpoints/watchpoints; serial COM19 is closed before this runs and reopened after; receiver left running.
- Owner ELF for best-effort symbolization: `owner-receiver.elf` (RS workspace existing `target/.../release/receiver`, SHA256 `36528f71…eccce3`). The device image was written externally; exact hash is not verified (see `../s2/owner-image-facts.md`).
- Run wrapper: `scripts/debug-d0/s2-openocd-run.ps1` (writes `openocd-run.txt`).

## Result (2026-12-18)

- `init` failed before target: `libusb_open() failed with LIBUSB_ERROR_NOT_FOUND`; `esp_usb_jtag: could not find or open device!`.
- `LIBUSB_DEBUG=4`: libusb v1.0.26 sees the ESP32 composite device at bus 1 addr 45, but `libusb_open` returns -5; `libusbK`/`UsbDk` not available. JTAG MI_02 is `winusb.inf`/WINUSB, ProblemCode 0.
- No target/core/PC/register access; no flash/breakpoints/eFuse. Receiver stayed online (`serial-post-openocd.txt`), `openocd_processes=0`.
- Blocked on Windows USB driver/backend; owner/admin action needed. Details in `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`.
