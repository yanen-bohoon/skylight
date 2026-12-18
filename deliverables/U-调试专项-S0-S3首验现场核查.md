# 调试专项 S0：ESP32-S3 首验现场核查（v1.1）

- **日期**：2026-12-18。
- **依据**：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`（SHA256 `4277a93b…05825f`）；与 v1.0 合读，冲突处 v1.1 优先。
- **结论**：S0 的只读核查已完成；**S1 写入被两个事实阻塞**：① `D:/BHDJ/G030_TEVAE/TEVAE_ESP32` 当前工作区没有产品级“接收机”角色（只有未跟踪的 `tests/rx_keepalive_test.c` 台架接收固件，以及历史提交里已删除的接收测试）；② 当前没有任何 ESP32-S3 的 COM/USB 枚举（6 分钟、55 次采样均为空），历史记录至少出现 COM18/COM19/COM20 与两个不同 MAC，无法唯一确认“当前挂接”的那一台。**未写入、未擦除、未改 eFuse/NVS/驱动。**
- **已完成**：项目/构建/角色/分区/引脚/USB/睡眠核查；接收台架固件在隔离副本中构建成功（app 246,656 B，ELF 4,611,688 B，哈希见 §5）；发送机可恢复原件与恢复命令已登记；ESP32-S3 OpenOCD 工具链/脚本已登记（§6）。
- **未做**：烧录、串口打开、JTAG 连接、复位、读寄存器、读取芯片 ID（设备不在线）、稳定 Host/实机 e2e。

---

## 1. 正式设计与实际路径的差异

| v1.1 要求 | 实际/发现 | 处理 |
|---|---|---|
| `D:/BHDJ/G030_TEVAE/TEVAE_ESP32` 核实工作区、构建说明、发送/接收角色 | 工作区存在；`main` @ `fac91e1`，15 个已修改文件 + 多个未跟踪 build/tests/tools；**没有产品级 receiver 角色** | 已记录；见 §3 |
| 接收机固件（使其常在线） | C 项目只有未跟踪的 `tests/rx_keepalive_test.c`（LoRa receiver keepalive，永久循环）；历史 `lora_test_app.c` 的 RX role 已被 `4127ea4` 删除；另有独立 Rust 工作区 `TEVAE_ESP32_RS` 的 `firmware/src/bin/receiver.rs` / `receiver` 二进制 | **未写入**；需要确认用哪一份 |
| 当前挂接的 ESP32-S3 | 当前枚举不到任何 COM 端口 / `VID_303A` 设备；历史日志有 COM18/COM19/COM20 与两个 MAC | **停止写入**；见 §4 |
| 不猜偏移、不全片擦除、不改 eFuse/安全、不覆盖 NVS | 已确认 app-only 写入范围 0x10000 + 0x3c380；NVS 0x9000–0xEFFF、phy_init 0xF000、分区表 0x8000、bootloader 0x0 均不写；不执行全片擦除 | 只在 S1 使用 app-only；未执行 |
| 优先明窗受控烧录路径 | 明窗 `serial.flash` 支持 raw .bin + 显式 offset（`host/flash-tool.js`）；但当前还没有 Host/串口会话 | 计划：先用隔离 dev Host + 真实串口会话；若设备窗口太短，再按“外部准备”记录 esptool |
| S2 OpenOCD 项目匹配 | Espressif OpenOCD `v0.12.0-esp32-20240318` 已存在；`board/esp32s3-builtin.cfg` 使用 `esp_usb_jtag`（VID:PID 303A:1001） | 已登记；未启动 |
| 稳定版隔离 | 未启动/连接稳定版 Host；未进入 `stable-install`；未改安装 | 保持 |

---

## 2. 项目与构建事实

### 2.1 Git/工作区

| 项 | 值 |
|---|---|
| 路径 | `D:/BHDJ/G030_TEVAE/TEVAE_ESP32`（WSL `/mnt/d/BHDJ/G030_TEVAE/TEVAE_ESP32`） |
| 分支/HEAD | `main` / `fac91e1 feat: decode native 12-bit TEV and AE statistics` |
| 未提交修改 | 15 个文件（`components/bsp_lora/*`、`components/bsp_thermal/*`、`main/CMakeLists.txt`、`main/app_config.h`、`main/app_scheduler.c`、`main/camera_base.*`、`main/idf_component.yml`、`main/main.c`、`main/stm32_link.*`、`main/thermal_report.c`、`sdkconfig.defaults`） |
| 未跟踪 | `build_aec/`、`build_bias/`、`build_cb/`、`build_cb2/`、`build_cmp/`、`build_mx_nopsram/`、`build_prod/`、`build_scene/`、`build_svga/`、`build_xclk/`、`tests/`、`tools/` |
| 远端/标签/暂存 | 无 remote；无 tag；无 stash |
| 处理 | 只读；未修改、未 git add/checkout/clean；隔离副本构建（§5） |

### 2.2 构建说明

- `build.ps1`：设置 `IDF_TOOLS_PATH=C:\Espressif`，dot-source `C:\Espressif\frameworks\esp-idf-v5.2.2\export.ps1`，`idf.py build`。
- `flash.ps1`：默认 `COM7`，`idf.py -p $Port flash`；只是模板，不是当前设备端口。
- `tools/flash_watch.ps1`、`tools/flash_and_capture.ps1`、`tools/capture_boot.ps1`、`tools/reset_and_capture.ps1`：按 `VID_303A&PID_1001` 等待 USB Serial/JTAG，使用 `C:\Espressif\python_env\idf5.2_py3.11_env\Scripts\python.exe -m esptool`（4.14.0）。
- 工具链版本（只读）：ESP-IDF `v5.2.2-dirty`；esptool `4.14.0`；Python `3.11.2`；target `esp32s3`。
- `sdkconfig`：`CONFIG_IDF_TARGET="esp32s3"`、N8R2 Quad PSRAM、8MB DIO 80MHz、`CONFIG_ESP_CONSOLE_UART_DEFAULT` + `CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y`、`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED=y`、deep sleep 相关配置存在。
- `sdkconfig` SHA256 `9f41254489c57179866b1ee025727c596f8989b13fd2450ba5112eccc8fb10d0`；`app_config.h` SHA256 `cd65b2b5958bb9fae6629429cf19a44b2ad0daa65ebfde7ff3b292c4e38afcad`。

### 2.3 角色事实

- 当前 `main` 是**发送/周期节点**：`main/main.c` 初始化电源后运行 `app_scheduler_run_due_modules()`，最后 `bsp_power_enter_deep_sleep(sleep_sec, …)`；`app_config.h` 当前 `FEATURE_TEV_AE=1`、`FEATURE_BATTERY_ONLY=0`；`SCHEDULER_BASE_TICK_SEC=300`。
- **没有产品级接收机角色**：`main/` 没有被编译的 receiver；历史提交 `a26fa91`/`3232a8c` 的 `main/lora_test_app.c` 有 `lora_test_rx_run()`/raw RX，但被 `4127ea4 chore: remove bench test firmware, keep production scheduler` 删除（当前 `main` 是其后代）。
- **当前工作区有台架接收固件**：`tests/rx_keepalive_test.c`（未跟踪，`tests/README.md` 明确“LoRa receiver keepalive test”“not part of production”）。它初始化 LoRa UART2、`bsp_lora_set_mode(false)`，然后永久循环：每 5s 打印 `RX_ALIVE`，读 LoRa 并解析包；**不进入 deep sleep**，满足“常在线”用于调试。
- **独立 Rust 工作区另有一份 receiver**：`D:/BHDJ/G030_TEVAE/TEVAE_ESP32_RS`（`main` @ `c02089c`，有未提交 camera 相关修改），`firmware/src/bin/receiver.rs` + `target/xtensa-esp32s3-none-elf/release/receiver`（219,484 B）+ `target/review-receiver.bin`（8 MiB merged）。它不是 v1.1 指定的 C 工作区；未使用。

### 2.4 PCB/分区/引脚

- 同一 PCB（`G030_TEVAE`）：ESP32-S3-WROOM-1-N8R2，8MB Flash，2MB Quad PSRAM；OV2640 DVP、MI48、EWM22M、G030 UART1、TPS22919 电源域。
- 原生 USB：`IO19=USB_D-`、`IO20=USB_D+`（`main/app_config.h`）；USB Serial/JTAG 同时提供 CDC + JTAG（`CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG`）。
- LoRa：`UART2`，`IO7=TX`、`IO17=RX`、`IO5=RESET`、`IO6=MODE`，115200 8N1。
- G030：`UART1`，`IO18=TX`、`IO8=RX`；当前 `app_config.h` 为 `STM32_UART_BAUDRATE=921600`，HANDOFF 旧文写 115200；**这是一处需要接板核对的配置漂移**（接收台架固件不打开 G030 UART，不受影响）。
- 分区表（`build_prod` 与接收隔离构建一致）：

| 名称 | 类型/子类型 | 偏移 | 大小 |
|---|---|---|---|
| nvs | data/nvs | 0x9000 | 0x6000 |
| phy_init | data/phy | 0xF000 | 0x1000 |
| factory | app/factory | 0x10000 | 0x100000 |

- 没有 OTA、没有自定义 `thermal_base`；Rust 工作区的 `partitions.csv` 有 `thermal_base`，与 C 分区表不同——**不能把 Rust merged bin 当 C 分区兼容镜像直接写**。
- 睡眠/外部断电：生产固件每次唤醒后进入 deep sleep；v1.1 指出若外部 G030 定时断电，单换 S3 固件未必常在线。接收台架固件不睡，但**外部 G030 断电仍可能整板掉电**，需要在 S1 观察中区分 USB 睡眠/整板掉电。

---

## 3. 发送机可恢复原件与恢复步骤

### 3.1 可信原件（只读登记）

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `build_prod/TEVAE_ESP32.bin`（app-only） | 440,640 | `a42e5b04233be39394690de3761f2080365588c090df3d90fd44d509363b5404` |
| `build_prod/TEVAE_PROD_full.bin`（merged bootloader+partition+app） | 506,176 | `d8637452e7f78007561d1ff814e0a52a22a94c8ca89f12c5e69686b24e27d4fa` |
| `releases/esp32-node/TEVAE_ESP32.bin` | 440,640 | 同 `a42e5b…` |
| `releases/esp32-node/TEVAE_PROD_full.bin` | 506,176 | 同 `d86374…` |

- `build_prod/TEVAE_ESP32.bin` 与 `releases/esp32-node/TEVAE_ESP32.bin` 逐字节一致；`TEVAE_PROD_full.bin` 也一致。它们是**发送机恢复原件**；不是本次接收机镜像。
- 另登记：`build_prod/TEVAE_ESP32.elf`（6,611,280 B）；`releases/MANIFEST.md` 记录旧尺寸/哈希前缀（与当前 build_prod 不完全同版，恢复以当前 `build_prod`/release 的完整 SHA256 为准）。
- 证据副本：`deliverables/evidence/debug-d0/s3/recovery/TEVAE_ESP32.bin`、`TEVAE_PROD_full.bin`（哈希见 §5/清单）。

### 3.2 恢复步骤（未执行）

优先只恢复 app，保留 NVS/分区表/bootloader：

```powershell
# 需先确认设备为 ESP32-S3 且端口正确；未执行
python -m esptool --chip esp32s3 --port <PORT> --baud 460800 `
  --before default_reset --after hard_reset `
  write_flash 0x10000 D:\BHDJ\G030_TEVAE\TEVAE_ESP32\build_prod\TEVAE_ESP32.bin
```

只有在 app-only 恢复失败/分区不匹配时才考虑 merged full（写 0x0；仍不执行全片擦除）：

```powershell
python -m esptool --chip esp32s3 --port <PORT> --baud 460800 `
  write_flash 0x0 D:\BHDJ\G030_TEVAE\TEVAE_ESP32\build_prod\TEVAE_PROD_full.bin
```

- 不执行 `erase_flash`、不写 eFuse/安全配置、不改 NVS；先读回/校验再决定是否 full。
- 当前设备上实际运行的版本未确认；恢复前先记录 `esptool flash_id`/MAC/分区表读回，并与历史 MAC 对照。

---

## 4. 设备识别（当前阻塞）

### 4.1 当前枚举

- 一次性检查：`[System.IO.Ports.SerialPort]::GetPortNames()` 为空；`Get-CimInstance Win32_PnPEntity` 过滤 `VID_303A` 无命中；`Get-CimInstance Win32_SerialPort` 为空；仅有 `USB\VID_0483&PID_3748` 的 ST-Link（与本任务无关）。
- 6 分钟监控（2026-12-18T06:46:49Z–06:52:44Z，55 次采样，5s 间隔）：`ports` 恒空、`esp` 恒空。证据 `deliverables/evidence/debug-d0/s3/com-presence.ndjson`。
- 结论：**当前没有可写入的 ESP32-S3 USB Serial/JTAG 设备**；不能进行 S1。

### 4.2 历史记录（交叉核对，不作为当前身份）

| 来源 | 端口 | MAC | 备注 |
|---|---|---|---|
| `build_prod/flash_prod.log` | COM19 | `cc:68:c7:8d:b4:0c` | ESP32-S3 QFN56 rev v0.2，8MB PSRAM，USB Serial/JTAG |
| `build_prod/flash_watch.log` | COM18 | `cc:68:c7:8d:b3:e8` | ESP32-S3，8MB PSRAM，USB Serial/JTAG |
| v1.1 设计 | COM20 | 未给 | 303A:1001；约 298 秒短上线 |
| `TEVAE_ESP32_RS/docs/PORTING.md` | COM20 发送 / COM19 接收 | 未给 | Rust 工作区 |

- 至少出现过 COM18/COM19/COM20 和两个不同 MAC；当前 v1.1 说“当前挂接”的是发送机，但无法从静态记录确认是哪一台。若现在插入的是第三个设备，历史 MAC 也不适用。
- 按 v1.1“多个候选无法唯一确认时停止写入”：**未写入**。

### 4.3 需要的最小操作

1. 让当前 S3 进入 USB Serial/JTAG 可见状态（必要时人工 BOOT/RESET 或重新上电），确认出现 `303A:1001` 的 COM 端口；记录稳定标识（USB 物理路径/序列号/MAC）与端口。
2. 确认要写的接收机固件：C 工作区未跟踪的 `tests/rx_keepalive_test.c`（已构建，见 §5）还是 `TEVAE_ESP32_RS` 的 `receiver`（独立 Rust 工作区）。v1.1 指定的是 C 工作区，但 C 工作区没有产品级 receiver；这一点必须由设计/owner 明确。
3. 若需要人工 BOOT/RESET 或新工作区，请在执行前给出最小操作；当前判断：C 台架接收固件 + app-only 0x10000 + 现有 USB Serial/JTAG 不需要新工作区，但设备不在线是硬阻塞。

---

## 5. 接收台架固件（隔离构建，未写入）

### 5.1 构建方式

- 隔离副本：`C:\Users\Administrator\AppData\Local\Temp\skylight-debug-d0\TEVAE_ESP32_rx`（不是原工作区；原工作区未改）。
- 复制当前工作区的 `CMakeLists.txt`、`sdkconfig`、`sdkconfig.defaults`、`dependencies.lock`、`components/`、`main/`、`managed_components/`、`tests/`。
- 在副本中：
  - `main/rx_keepalive_test.c` = 原 `tests/rx_keepalive_test.c`（SHA256 `e2aeb91e867b319a87c3802eb94e99472d6856b73a48fa69be7ca2b5f1786883`）。
  - `main/CMakeLists.txt` 只编译 `rx_keepalive_test.c`，REQUIRES `driver esp_timer esp_system freertos nvs_flash bsp_power bsp_lora`（SHA256 `7fa6c10d9b7fe19a436f1dde942db017827e6e22b79df0e064f713077f190f73`）。
- 构建命令：`IDF_TOOLS_PATH=C:\Espressif` + `export.ps1` + `idf.py -B build_rx build`；成功，`TEVAE_ESP32.bin` 0x3c380（246,656 B），最小 app 分区 0x100000，剩余 76%。

### 5.2 产物与摘要

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `TEVAE_ESP32.bin`（app） | 246,656 | `5d84f7d33312c54aed98d251826c8cbdd9f9555ed34efb627e3a1184c11caccd` |
| `TEVAE_ESP32.elf`（匹配符号） | 4,611,688 | `6e195a51dc1eeb8726ebe52f1b7884a499e60fbac23deac31912124afbc38c1a` |
| `partition-table.bin` | 3,072 | `7f00b6c042a89b15b0cac534f82ed988caf29278ff5700b0c511eb1b5bb7c820` |
| `rx_keepalive_test.c` | 3,355 | `e2aeb91e867b319a87c3802eb94e99472d6856b73a48fa69be7ca2b5f1786883` |
| `main-CMakeLists.txt` | 183 | `7fa6c10d9b7fe19a436f1dde942db017827e6e22b79df0e064f713077f190f73` |

- App 描述：`project_name=TEVAE_ESP32`、`version=1`、`date=Dec 18 2026`、`time=14:50:56`、`idf_ver=v5.2.2-dirty`。
- 分区表与 C 工作区一致：app `0x10000` size `0x100000`；NVS 0x9000–0xEFFF、phy_init 0xF000、分区表 0x8000、bootloader 0x0 均不在 app-only 写入范围。
- **写入范围（计划）**：`0x10000` 到 `0x10000+0x3c380-1 = 0x4c37f`；不写 bootloader/partition/NVS/phy_init；不做全片擦除。
- 行为：`bsp_power_init` + `bsp_lora_init` + `bsp_lora_set_mode(false)`；每 5s `RX_ALIVE`；`bsp_lora_read` 100ms 超时；不进入 deep sleep。适合作为“常在线”调试目标。
- 证据副本：`deliverables/evidence/debug-d0/s3/receiver/`（bin/elf/partition table/flasher args/source/CMake/build log）。

### 5.3 未验证

- 未在真实 S3 上运行；未验证 LoRa 接收链路、`RX_ALIVE` 输出、USB Serial/JTAG CDC 枚举、外部 G030 断电行为、分区表读回。
- 未确认该台架接收固件是否就是 v1.1 所指“接收机固件”；见 §4.3/§8。
- 未使用 Rust `receiver`（独立工作区）；其 merged bin 与 C 分区表不兼容（Rust partitions.csv 有 `thermal_base`），不能直接写入。

---

## 6. ESP32-S3 OpenOCD 工具链（只读登记，未连接）

| 项 | 值 |
|---|---|
| OpenOCD | `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`；SHA256 `46ffe44c…d14d878`；`--version` = `v0.12.0-esp32-20240318` |
| board cfg | `share/openocd/scripts/board/esp32s3-builtin.cfg`（411 B，SHA256 `62f5bb4f81cf28455bab48d158227c3f4f280dcaab0838e0472c4249e7696611`） |
| interface cfg | `share/openocd/scripts/interface/esp_usb_jtag.cfg`（SHA256 `3e67427070e6cc2b8a66db24f9e1b4aa871de2df6f6bb6ea0471fbe922fcd645`）；`adapter driver esp_usb_jtag`、`espusbjtag vid_pid 0x303a 0x1001`、`adapter speed 40000` |
| target cfg | `share/openocd/scripts/target/esp32s3.cfg`（2,105 B，SHA256 `e0fdfb026acd3153e7a323110ec50acb9bfed420317bd58cc21418cc6757c385`）；`_CPUTAPID 0x120034e5`；默认双核（`_ONLYCPU=3`） |
| common | `target/esp_common.cfg`（SHA256 `1602a5b9…e758451`）；`examine-end` 启用 semihosting；`gdb-attach` 条件下 `reset halt`；`reset-assert-post` 调 `esp32s3_soc_reset`（`soft_reset_halt`）；`program_esp` 会 `reset init`/`reset run` |
| xtensa core | `target/xtensa-core-esp32s3.cfg`（SHA256 `dd8efa77…a6962c`） |

- 连接影响：ESP32-S3 OpenOCD 脚本的 `examine-end` 启用了 semihosting；`gdb-attach` 在需要探测 flash bank/关闭内存保护时会 `reset halt`；`reset-assert-post` 使用 `soft_reset_halt`；因此**连接/初始化可能暂停或复位目标**，不能承诺无扰。S2/S3 要按 v1.1 记录接入前/中/后状态。
- 未启动 OpenOCD、未连接 JTAG、未执行 `init`/`reset`/`halt`；只读脚本与 `--version`。
- Windows 驱动：`esp_usb_jtag` 通过 USB Serial/JTAG 的 VID:PID 303A:1001；当前设备不在线，未核对 PnP 驱动/接口。不得自动安装/改绑驱动。

---

## 7. S1/S2/S3/e2e 状态

| 阶段 | 状态 | 原因 |
|---|---|---|
| S0 项目/角色/构建/引脚 | 已完成（本报告） | — |
| S0 当前设备唯一识别 | **阻塞** | 无 COM/303A 设备；历史多端口/MAC |
| S1 写入 | **未执行** | 设备不在线 + 接收机固件归属待确认 |
| S1 11 分钟观察 | 未执行 | 同左 |
| S2 JTAG 接入 | 未执行 | 同左 |
| S3 受控暂停/寄存器/ELF 定位 | 未执行 | 同左 |
| 明窗 e2e MCP→Host→适配器→S3 | 未执行 | 同左；未启动 Host |
| 稳定版隔离 | 保持 | 未启动/连接/安装 |

---

## 8. 风险/未验清单

1. **接收机固件归属**：v1.1 指定 C 工作区，但 C 工作区没有产品级 receiver；只有 `tests/rx_keepalive_test.c`（台架、未跟踪、常在线）和独立 Rust 工作区的 `receiver`。需要设计/owner 明确用哪一份；本报告只构建了 C 台架版本，未写入。
2. **设备唯一性**：当前无 ESP32-S3 枚举；历史 COM18/COM19/COM20 + 两个 MAC；多候选，未写入。需要当前设备的稳定标识/端口/MAC。
3. **外部 G030 定时断电**：v1.1 已提示；接收台架固件不睡，但整板可能被 G030 断电；11 分钟观察要区分 USB 睡眠/整板掉电/重枚举。
4. **USB Serial/JTAG 驱动/接口**：当前设备不在线，未核对 CDC+JTAG 两个接口与 Windows 驱动；不得自动改驱动。
5. **OpenOCD 连接副作用**：ESP32-S3 脚本 `examine-end` 启 semihosting、`gdb-attach` 条件 `reset halt`、`reset-assert-post` soft reset；可能暂停/复位目标；未实测。
6. **分区兼容**：C 分区表 app `0x10000/0x100000`，Rust partitions.csv 含 `thermal_base`；Rust merged bin 不能直接当 C 兼容镜像。C 台架 app 246,656 B 可放 app-only。
7. **G030 UART 波特率漂移**：`app_config.h` 921600 vs HANDOFF 115200；接收台架不打开 G030 UART，不影响本次接收；若后续要 TEV 数据需核对。
8. **发送机恢复版本**：当前设备实际运行版本未确认；恢复原件为 `build_prod`/release 的 app/full bin（哈希已登记）。如果设备上是其他历史版本，恢复前先读回/核对。
9. **无板工具验证**：仅 `openocd --version` 和脚本检查；未运行 `init`/空配置；未验证默认端口/驱动/脚本行为。
10. **e2e 未做**：未启动开发版 Host/MCP/窗口；不能用模拟/串口输出替代真实 JTAG 证据。

---

## 9. 最小下一步（需协调方/用户）

1. 让当前 S3 进入可枚举状态，并提供/确认端口或 USB 物理路径/MAC；若需要人工 BOOT/RESET，明确允许的操作。
2. 确认接收机固件：C 台架 `tests/rx_keepalive_test.c`（已构建）还是 Rust `TEVAE_ESP32_RS` 的 `receiver`（独立工作区，未构建/未写）。若选 Rust，需要新的隔离工作区/构建；其分区表与 C 不同，必须先确认写入范围。
3. 确认后按 app-only 0x10000 写入 C 台架镜像（已备），先核对芯片 `ESP32-S3`、MAC、分区表读回，再写；写入后校验/重启/11 分钟观察；再按 v1.1 S2/S3 接 JTAG。
4. 在设备出现前，不做任何写入/擦除/驱动改动。

---

## 10. 证据索引

| 路径 | 内容 |
|---|---|
| `deliverables/evidence/debug-d0/s3/receiver/TEVAE_ESP32.bin` | C 台架接收 app（246,656 B） |
| `.../receiver/TEVAE_ESP32.elf` | 匹配 ELF（4,611,688 B） |
| `.../receiver/partition-table.bin` | 隔离构建分区表 |
| `.../receiver/flasher_args.json` | app 0x10000 / partition 0x8000 / bootloader 0x0 |
| `.../receiver/rx_keepalive_test.c` / `main-CMakeLists.txt` | 构建源与 CMake |
| `.../receiver/build_rx.log.txt` | 完整构建日志（UTF-8/LF） |
| `.../recovery/TEVAE_ESP32.bin` / `TEVAE_PROD_full.bin` | 发送机恢复原件 |
| `.../com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空） |
| `deliverables/evidence/debug-d0/s3/toolchain-openocd.md` | OpenOCD 脚本/哈希/事件钩子 |
| `deliverables/evidence/debug-d0/s3/source-facts.txt` | 项目 git/哈希/角色/分区事实 |
| `deliverables/evidence/debug-d0/s3/receiver-build-manifest.txt` | 接收构建清单 |
