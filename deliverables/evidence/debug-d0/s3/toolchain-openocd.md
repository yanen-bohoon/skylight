# ESP32-S3 OpenOCD 工具链与脚本（只读登记）

- 日期：2026-12-18。
- 工具：`C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`
  - 4,131,328 B；SHA256 `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878`
  - `--version`：`Open On-Chip Debugger v0.12.0-esp32-20240318 (2024-03-18-18:26)`，GPL v2
- 未启动 OpenOCD、未连接 JTAG、未执行 `init`/`reset`/`halt`；只读脚本与 `--version`。

## 脚本链

```text
board/esp32s3-builtin.cfg
  -> interface/esp_usb_jtag.cfg      (adapter driver esp_usb_jtag; espusbjtag vid_pid 0x303a 0x1001; speed 40000)
  -> target/esp32s3.cfg
       -> target/esp_common.cfg      (_CPUTAPID 0x120034e5; default dual core _ONLYCPU=3; flash banks; events)
       -> target/xtensa-core-esp32s3.cfg
```

## 哈希

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `board/esp32s3-builtin.cfg` | 411 | `62f5bb4f81cf28455bab48d158227c3f4f280dcaab0838e0472c4249e7696611` |
| `interface/esp_usb_jtag.cfg` | 213 | `3e67427070e6cc2b8a66db24f9e1b4aa871de2df6f6bb6ea0471fbe922fcd645` |
| `target/esp32s3.cfg` | 2105 | `e0fdfb026acd3153e7a323110ec50acb9bfed420317bd58cc21418cc6757c385` |
| `target/esp_common.cfg` | 16880 | `1602a5b9dc1c32bf155b6fd356e93b104dbf19ad58c07a226131cf191e758451` |
| `target/xtensa-core-esp32s3.cfg` | 8143 | `dd8efa7799d0523073acc4b7ee8ad65624627912e3b26cf942a2e912f9a6962c` |

## 可能影响目标的脚本点（未执行）

| 位置 | 行为 | 影响 |
|---|---|---|
| `target/esp_common.cfg` `configure_event_examine_end` | `examine-end` 每个核心启用 `arm semihosting` / `semihosting_resexit`；可设置 `_SEMIHOST_BASEDIR` | 连接/检查时的调试配置；不写 Flash |
| `target/esp_common.cfg` `configure_event_gdb_attach` | 特定条件下 `reset halt`（探测 flash bank / 关内存保护） | **可能复位并暂停目标**；不能承诺无扰 |
| `target/esp_common.cfg` `configure_event_reset_assert_post` | 调 `${CHIPNAME}_soc_reset` → `soft_reset_halt` | 复位/暂停语义 |
| `target/esp32s3.cfg` `esp32s3_soc_reset` | `soft_reset_halt` | 复位后停住 |
| `target/esp_common.cfg` `program_esp` / `program_esp_bins` | flash 编程时 `reset init`、`reset run`、`flash write_image erase` | 仅 Flash 编程路径；S2/S3 不执行 |
| `interface/esp_usb_jtag.cfg` | `espusbjtag vid_pid 0x303a 0x1001` | 匹配 ESP32-S3 原生 USB Serial/JTAG；当前设备不在线，未验证驱动 |

## 连接前必须记录（S2）
- 接入前串口输出、接收机在线证据、USB 接口/驱动、端口/MAC。
- 连接中是否暂停/复位/重枚举；工具初始化是否改变目标状态。
- 断开后工具进程/监听/占用/订阅回收；串口恢复；接收机在线。
