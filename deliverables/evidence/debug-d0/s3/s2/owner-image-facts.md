# S2 pre-state: external receiver image identification (read-only)

- Date: 2026-12-18.
- Device: COM19 / `USB\VID_303A&PID_1001` serial `CC:68:C7:8D:B4:0C`; CDC MI_00 `usbser`, JTAG MI_02 `WINUSB`; USB physical path `7&2A87C208&0&0000` / `...0002`.
- Current receiver output (`s1/serial-pre.txt`) shows:
  - `ESP-ROM:esp32s3-20210327`, `rst:0x15 (USB_UART_CHIP_RESET)`, `boot:0x8 (SPI_FAST_FLASH_BOOT)`.
  - `boot: ESP-IDF v6.1-829-g9a97f6c54ec 2nd stage bootloader`; `chip revision: v0.2`; 8MB DIO.
  - Partition table on device: `factory 0x10000 length 0x7f0000` (single factory, 8MB-class). **Not** the RS `partitions.csv` (factory 0x3e0000 + thermal_base) and **not** the C `partitions.csv` (factory 0x100000).
  - App segments: `0x1d44 / 0x780 / 0x1a10 / 0xc10c / 0x64d4`; `Loaded app from partition at offset 0x10000`.
  - `RX ready EWM22M 115200 frames=0 uart_errors=0` every 5s; no TEVA1/TEV_JSON in the 25s pre-capture (no radio traffic observed).

## External image hypothesis (not verified by this line)

- RS workspace existing merged image `target/review-receiver.bin` (8,388,608 B, SHA256 `e5b3dea4…6665ec2`) has RS partition table (`factory 0x10000/0x3e0000`, `thermal_base 0x3f0000/0x6000`) but its app at 0x10000 has segments `0x1d44 / 0x780 / 0x1a10 / 0xc10c / 0x64d0`, matching the device boot log except the last segment (+4 bytes in boot log).
- RS workspace existing `target/xtensa-esp32s3-none-elf/release/receiver` ELF (219,484 B, SHA256 `36528f71…eccce3`) produces an app image with the same segment shape (`0x1d44 / 0x780 / 0x400+0x1610 / 0xc104 / 0x64d0`; checksum `fc`).
- The isolated build from the same RS source but current uncommitted content/toolchain (SHA256 `6a38d55c…a423d9e`, app `bc89acb5…77f98e`) also has the same overall shape but 6 segments (`0x1d44 / 0x780 / 0x400 / 0x1610 / 0xc104 / 0x64d0`; checksum `c0`).
- **Conclusion**: the externally written app is consistent with the owner's RS `receiver` image family (segments match `review-receiver.bin` / existing ELF); the device partition table is a single 8MB factory, different from RS CSV. **This line did not write or hash the device image; the exact flashed hash is unverified.** Symbol mapping will use the RS workspace existing ELF as best effort and will be labeled unverified if the device image cannot be matched.

## Owner ELF copy

- `owner-receiver.elf` (copied from RS `target/xtensa-esp32s3-none-elf/release/receiver`): 219,484 B; SHA256 `36528f719970e49c03982f8916f7f693c03964b8e7d3ea627a90a83058eccce3`.
- `review-receiver.bin` (not copied; 8MB) SHA256 `e5b3dea44841b83518c720a04bfcdb6c59e526e713bbfea152802c3196665ec2`.
