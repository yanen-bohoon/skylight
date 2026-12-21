# 调试专项 S0：ESP32-S3 首验现场核查（v1.1）

- **日期**：2026-12-18。
- **依据**：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`（SHA256 `4277a93b…05825f`）；与 v1.0 合读，冲突处 v1.1 优先。
- **最新协调决定（2026-12-18）**：接收机固件用 **`D:/BHDJ/G030_TEVAE/TEVAE_ESP32_RS` 的 `firmware`/`receiver`**（产品接收机；`receiver` 是 COM19 接收机）。C 工作区 `tests/rx_keepalive_test.c` 的 README 写明是 bring-up 台架测试、非生产固件，**只作备用，未经 owner/专家明确同意不写入**。
- **结论**：S0 只读核查完成；接收机已按 RS 工作区隔离构建（`receiver` ELF 219,484 B / app 91,424 B，哈希见 §5）。S0 当时（06:46–06:52）6 分钟 55 次采样没有任何 ESP32-S3 COM/`303A:1001`；后续 owner 让 COM19 枚举，S1/S2 实测记录见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`。**未烧录、未擦除、未改 eFuse/NVS；本线未改驱动（owner 已安装 oem37/libwdi）。**
- **未做**：串口打开、芯片 ID 读取、烧录、11 分钟观察、JTAG 连接、复位/读寄存器、明窗 e2e。

---

## 1. 正式设计与实际路径

| v1.1 要求 | 实际/发现 | 结论 |
|---|---|---|
| 当前接入的 G030 TEV 发送机 ESP32-S3；刷接收机固件使其常在线 | C 工作区 `main` @ `fac91e1` 是发送/深睡节点，没有产品级 receiver；RS 工作区 `TEVAE_ESP32_RS` 有 `firmware/src/bin/receiver.rs` + `receiver` bin，文档明确 `receiver` 是 COM19 接收机 | **已确认用 RS `receiver`**；C 台架仅备用 |
| S0 核实实际工作区/构建说明/发送接收角色；尊重未提交内容；隔离构建；不默认分支/历史 bin 猜测 | C/RS 两工作区均已核实；RS `main` @ `c02089c` + 12 个未提交文件；隔离副本构建；未改原工作区；未使用历史 bin | 完成 |
| 核对同一 PCB 引脚/供电/外设/分区/睡眠/USB 引脚/USB Serial/JTAG | USB IO19/20；LoRa UART2；G030 UART1；RS 分区 `nvs 0x9000`/`phy 0xF000`/`factory 0x10000+0x3E0000`/`thermal_base 0x3F0000+0x6000`；8MB Flash；生产发送固件 deep sleep；receiver 常在线 | 完成；见 §2 |
| 稳定标识/物理路径/历史记录交叉确认；运行时核对 ESP32-S3；多候选停止写入 | S0 当时 6 分钟无 COM/303A 枚举；后续 owner 让 COM19 枚举（MAC `CC:68:C7:8D:B4:0C`，与历史一致） | S0 停止写入；S1 在线观察完成；S2 驱动修复后 CPU0 通、CPU1 失败 |
| 记录发送机可恢复构建/可信原件/恢复步骤 | C `build_prod`/`releases` app+full 哈希已登记；app-only 0x10000 恢复命令已写 | 完成（未执行） |
| S1 预置镜像+匹配 ELF/版本/摘要/活动分区/写入范围；优先 app-only；不猜偏移/不全擦/不改 eFuse/NVS | RS receiver ELF/app/分区表/SHA256 已备；app-only 范围 `0x10000..0x2651F`；不写 NVS/分区表/bootloader/thermal_base | 已备；未写入 |
| 11 分钟观察跨两个 ~298s 周期；记录掉线/重枚举/重启/串口/只读反馈 | 未执行（设备不在线/未写入） | 未验 |
| S2/S3 核对 USB Serial/JTAG CDC+JTAG、Espressif OpenOCD、`board/esp32s3-builtin.cfg`、工具链/脚本 | OpenOCD v0.12.0-esp32-20240318；`esp_usb_jtag` VID:PID 303A:1001；脚本哈希/事件钩子已登记；S2 CPU0 连接、CPU1 examine 失败 | S2 部分成功（见 S1/S2 报告） |
| 明窗 e2e：MCP→Host→适配器→S3，窗口同源证据；断开回收；串口继续；接收机在线 | 未启动 Host；未连接 | 未验 |
| 保留接收机在线；留存发送机恢复办法；报告外部 G030 断电/USB 睡眠/驱动/工具链/多候选/无法无扰 | 恢复原件已登记；其余未验 | 见 §8 |

---

## 2. 项目、构建与分区事实

### 2.1 C 发送机工作区（恢复原件来源）

| 项 | 值 |
|---|---|
| 路径 | `D:/BHDJ/G030_TEVAE/TEVAE_ESP32` |
| 分支/HEAD | `main` / `fac91e1 feat: decode native 12-bit TEV and AE statistics` |
| 未提交修改 | 15 个文件（bsp_lora/bsp_thermal/main 等）；未跟踪 `build_*/`、`tests/`、`tools/` |
| 角色 | 发送/周期深睡节点：`main/main.c` → `app_scheduler_run_due_modules()` → `bsp_power_enter_deep_sleep` |
| 接收角色 | 当前树无产品级 receiver；`tests/rx_keepalive_test.c` 是未跟踪的 bring-up 台架固件（README 明确非生产） |
| 构建 | `build.ps1` / `flash.ps1`；ESP-IDF v5.2.2-dirty；target esp32s3；8MB DIO 80MHz；N8R2 |
| 分区 | `nvs 0x9000/0x6000`、`phy_init 0xF000/0x1000`、`factory 0x10000/0x100000`；无 OTA/thermal_base |
| 恢复原件 | `build_prod/TEVAE_ESP32.bin` 440,640 B SHA256 `a42e5b04…b5404`；`build_prod/TEVAE_PROD_full.bin` 506,176 B SHA256 `d8637452…7d4fa`；与 `releases/esp32-node/` 同哈希 |

### 2.2 RS 接收机工作区

| 项 | 值 |
|---|---|
| 路径 | `D:/BHDJ/G030_TEVAE/TEVAE_ESP32_RS` |
| 分支/HEAD | `main` / `c02089ca1209a25bf5a93d6e50aa6b4fe9deccba` |
| 未提交修改 | 12 个文件（docs/camera/ov2640 相关；`receiver.rs` 未修改）；无 remote |
| 目标/角色 | `firmware`（发送）、`receiver`（USB-connected EWM22M 接收机，文档明确 COM19） |
| 构建 | `cargo +esp build --release --locked -p firmware --bin receiver`；Rust esp 1.100.0-nightly；espflash 4.7.0；esp-hal 1.2.3 |
| 分区 | `nvs 0x9000/0x6000`、`phy_init 0xF000/0x1000`、`factory 0x10000/0x3E0000`、`thermal_base 0x3F0000/0x6000`；8MB |
| Receiver 行为 | UART2 (IO7/IO17) 115200 + LoRa reset/mode；USB Serial/JTAG 输出 `TEVA1`/`TEV_JSON`/`RX ready`；永久循环，不进入 deep sleep |
| 是否用 Flash | `receiver.rs` 不使用 `flash_store`/`thermal_base`（只 LoRa UART + USB 输出）；`firmware/src/lib.rs` 仍声明 `flash_store` 模块，但 receiver 不调用 |

### 2.3 PCB/引脚/USB/睡眠

- ESP32-S3-WROOM-1-N8R2，8MB Flash，2MB Quad PSRAM；同一 `G030_TEVAE` 板。
- 原生 USB：`IO19=USB_D-`、`IO20=USB_D+`；USB Serial/JTAG 同时提供 CDC + JTAG；`CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y`、`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED=y`。
- LoRa：UART2，IO7 TX / IO17 RX / IO5 RESET / IO6 MODE，115200。
- G030：UART1，IO18 TX / IO8 RX；C `app_config.h` 当前 921600，HANDOFF 旧文 115200（**配置漂移，接收机不打开 G030 UART，不影响本次接收**）。
- 生产发送固件每次唤醒后 deep sleep；receiver 常在线；若外部 G030 定时断电，整板仍可能掉电，不能用端口存在证明固件运行（v1.1 要求）。

---

## 3. 发送机恢复原件与步骤（未执行）

- 优先恢复 app（保留 NVS/分区表/bootloader）：

```powershell
python -m esptool --chip esp32s3 --port <PORT> --baud 460800 `
  --before default_reset --after hard_reset `
  write_flash 0x10000 D:\BHDJ\G030_TEVAE\TEVAE_ESP32\build_prod\TEVAE_ESP32.bin
```

- 仅当 app-only 不兼容/失败才考虑 merged full（`TEVAE_PROD_full.bin` 写 0x0）；不执行 `erase_flash`、不改 eFuse/NVS。
- 当前设备实际运行版本未确认；恢复前先读回 MAC/分区表，与历史记录对照。
- 证据副本：`deliverables/evidence/debug-d0/s3/recovery/`。

---

## 4. 设备识别（S0 当时的阻塞；后续已解除）

### 4.1 S0 当时枚举（06:46–06:52）

- `[System.IO.Ports.SerialPort]::GetPortNames()` 为空；`VID_303A` PnP 无命中；`Win32_SerialPort` 为空；仅 ST-Link `0483:3748`（与本任务无关）。
- 6 分钟监控（2026-12-18T06:46:49Z–06:52:44Z，55 次采样，5s 间隔）：`ports`/`esp` 全部为空。证据 `deliverables/evidence/debug-d0/s3/com-presence.ndjson`。
- **后续**：owner 于 08:0x 让 COM19 枚举（`USB\VID_303A&PID_1001&MI_00\7&2A87C208&0&0000`，MAC `CC:68:C7:8D:B4:0C`），S1 12 分钟观察完成；S2 驱动修复后 OpenOCD CPU0 链路成功、CPU1 examination 失败（未定）、gdb/telnet/tcl 已 disabled 并验证无 listener；详见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`。

### 4.2 历史记录（不作为当前身份）

| 来源 | 端口 | MAC | 备注 |
|---|---|---|---|
| `TEVAE_ESP32/build_prod/flash_prod.log` | COM19 | `cc:68:c7:8d:b4:0c` | ESP32-S3 QFN56 rev v0.2，8MB PSRAM，USB Serial/JTAG |
| `TEVAE_ESP32/build_prod/flash_watch.log` | COM18 | `cc:68:c7:8d:b3:e8` | ESP32-S3，8MB PSRAM，USB Serial/JTAG |
| v1.1 设计 | COM20 | 未给 | 303A:1001；约 298 秒短上线 |
| `TEVAE_ESP32_RS/docs/PORTING.md` | COM20 发送 / COM19 接收 | 未给 | Rust 工作区 |

- 至少 COM18/COM19/COM20 + 两个 MAC；当前 v1.1 说“当前挂接”的是发送机，但无法静态确认是哪一台。多候选，**未写入**。

### 4.3 需要的最小操作

1. 让当前 S3 进入 USB Serial/JTAG 可见状态（必要时人工 BOOT/RESET 或重新上电），确认出现 `303A:1001` 的 COM 端口；记录稳定标识（USB 物理路径/序列号/MAC）与端口。
2. 收到 owner 确认后，按 RS receiver app-only `0x10000..0x2651F` 写入；先核对芯片为 ESP32-S3、MAC、分区表读回；多候选仍停止。

---

## 5. RS receiver 隔离构建（已确认用作产品接收镜像；未写入）

### 5.1 构建方式

- 隔离副本：`D:/skylight-debug-d0/TEVAE_ESP32_RS_rx`（只复制源码/Cargo/partitions/.cargo，不含原 `target/`、`.git`；原 RS 工作区未改）。
- 来源：`D:/BHDJ/G030_TEVAE/TEVAE_ESP32_RS` @ `c02089c` + 现有 12 个未提交文件（复制时保留）。
- 命令：`cargo +esp build --release --locked --offline -p firmware --bin receiver`；2m32s 成功。
- 镜像：`esptool --chip esp32s3 elf2image --flash_mode dio --flash_size 8MB --flash_freq 80m`；6 段，checksum/validation hash 有效。

### 5.2 产物与摘要

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `receiver.elf`（匹配符号） | 219,484 | `6a38d55c4ce6dba2465361fab407655ddd903d7388186285108e5af85a423d9e` |
| `receiver-app.bin`（app-only） | 91,424 | `bc89acb53e2629285359918952878ef980b36073781236971ea5f0e73077f98e` |
| `partition-table-rs.bin`（RS CSV 转换） | 3,072 | `9bcb569a4afb502887e48e4e11c4282735b34b7575538a2005d4e188c5b903bf` |
| `partitions.csv` | 187 | `17b731e3cebefcc00c113ca28ab1092f85ee2417946af1c36b6a8360641a4f12` |
| `receiver.rs` | 2,714 | `8dd923f41aa49a1702587b769ecaed0f48d057c3818d4eca133f9207c7a63e89` |
| `firmware-Cargo.toml` | 1,839 | `4e279bff77aef88391bdbd39c15d5a7f84b5cf13baeb8851271708112451780e` |
| `Cargo.lock` | 54,959 | `6226fb1949a44b491f2c1813e8a8fec816fbee3fc47baa216e8ad969ed9ccc92` |

- App 描述：`version=0.1.0`、`project_name=firmware`、`date=2026-12-18`、`time=07:11:02`、`idf_ver=0.0.0`。
- `image_info`：Image version 1；entry `0x40378684`；6 segments；validation hash `b95cd37b…b9db5`（valid）。
- 工具链：cargo/rustc `1.100.0-nightly`（esp toolchain）、espflash `4.7.0`、esp-hal `1.2.3`、esp-rtos `0.4.0`、esp-bootloader-esp-idf `0.6.0`、esp-println `0.18.0`、esp-backtrace `0.20.0`。

### 5.3 分区与写入范围

RS `partitions.csv`（8MB）：

| 名称 | 类型/子类型 | 偏移 | 大小 | 结束 |
|---|---|---:|---:|---:|
| nvs | data/nvs | 0x9000 | 0x6000 | 0xF000 |
| phy_init | data/phy | 0xF000 | 0x1000 | 0x10000 |
| factory | app/factory | 0x10000 | 0x3E0000 | 0x3F0000 |
| thermal_base | data/undefined | 0x3F0000 | 0x6000 | 0x3F6000 |

- **计划 app-only**：`0x10000..0x2651F`（91,424 B）。不写 `0x8000` 分区表、`0x0` bootloader、`0x9000–0xEFFF` NVS、`0xF000` phy_init、`0x3F0000–0x3F5FFF` thermal_base；不做全片擦除。
- 当前 C 发送机分区表（factory 0x10000 size 0x100000，无 thermal_base）也能容纳 91,424 B receiver app；`receiver.rs` 不引用 `flash_store`/`thermal_base`，app-only 与现有 C 分区表兼容。若未来要求 RS 完整分区布局，再单独评审是否写 RS 分区表；不得覆盖 NVS/eFuse。
- 证据副本：`deliverables/evidence/debug-d0/s3/rs-receiver/`。

### 5.4 C 台架固件仅备份（不写入）

- 之前隔离构建的 `tests/rx_keepalive_test.c` app（246,656 B，SHA256 `5d84f7d3…caccd`）保留在 `deliverables/evidence/debug-d0/s3/c-bench-backup/`，**仅作备用**；README 明确是 bring-up 台架测试、非生产固件，未经 owner/专家明确同意不写入。

---

## 6. ESP32-S3 OpenOCD 工具链（只读登记，未连接）

| 项 | 值 |
|---|---|
| OpenOCD | `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`；4,131,328 B；SHA256 `46ffe44c…d14d878`；`--version` = `v0.12.0-esp32-20240318` |
| board cfg | `board/esp32s3-builtin.cfg`（411 B，SHA256 `62f5bb4f…9e7696611`） |
| interface cfg | `interface/esp_usb_jtag.cfg`（213 B，SHA256 `3e674270…22fcd645`）；`adapter driver esp_usb_jtag`、`espusbjtag vid_pid 0x303a 0x1001`、`adapter speed 40000` |
| target cfg | `target/esp32s3.cfg`（2,105 B，SHA256 `e0fdfb02…757c385`）；`_CPUTAPID 0x120034e5`；默认双核 |
| common | `target/esp_common.cfg`（16,880 B，SHA256 `1602a5b9…e758451`）；`examine-end` 启用 semihosting；`gdb-attach` 条件 `reset halt`；`reset-assert-post` soft reset |
| xtensa core | `target/xtensa-core-esp32s3.cfg`（8,143 B，SHA256 `dd8efa77…a6962c`） |

- 连接可能暂停/复位目标（semihosting、条件 `reset halt`、`soft_reset_halt`），不能承诺无扰；S2/S3 按 v1.1 记录接入前/中/后。
- 未启动 OpenOCD、未连接 JTAG、未执行 `init`/`reset`/`halt`；只读脚本与 `--version`。

---

## 7. S1/S2/S3/e2e 状态

| 阶段 | 状态 | 原因 |
|---|---|---|
| S0 项目/角色/构建/引脚 | 完成 | — |
| S0 当前设备唯一识别 | 已解除 | owner 后续让 COM19 枚举；MAC 与历史一致 |
| S1 写入 | **未执行（按 owner 要求不重复刷写）** | 设备已由 owner 外部写入 |
| S1 11 分钟观察 | **完成** | 12 分钟、145 次 RX ready、0 掉线/重枚举；见 S1/S2 报告 |
| S2 JTAG 接入 | **部分成功** | CPU0 examine/halt/PC/PS/A1/resume；CPU1 examine 失败（未定）；端口 disabled 验证无 listener |
| S3 受控暂停/寄存器/ELF 定位 | 未执行 | 依赖 S2 |
| 明窗 e2e | 未执行 | 无 debug 适配器/MCP 工具；不用模拟替代 |
| 稳定版隔离 | 保持 | 未启动/连接/安装 |

---

## 8. 风险/未验清单

1. **设备唯一性**：S0 当时无 ESP32-S3 枚举；后续 owner 让 COM19 枚举，MAC `CC:68:C7:8D:B4:0C` 与历史一致；S1 已完成；owner 安装 oem37/libwdi 后 S2 CPU0 通、CPU1 失败。
2. **外部 G030 定时断电**：receiver 不睡，但整板可能被 G030 断电；12 分钟观察无掉线/重枚举，不能排除更长时间。
3. **USB Serial/JTAG 驱动/接口**：CDC MI_00 `usbser` 与 JTAG MI_02 `WINUSB` 均 Present/OK；owner 安装 oem37/libwdi WinUSB 后 OpenOCD 可打开；CPU0 通、CPU1 `Unexpected OCD_ID=0` examination 失败；本线未改驱动。
4. **OpenOCD 连接副作用**：`examine-end` 启 semihosting、`gdb-attach` 条件 `reset halt`、`reset-assert-post` soft reset；可能暂停/复位目标；未实测。
5. **分区兼容**：RS 分区表含 `thermal_base`；receiver 不使用 Flash 分区，app-only 与现有 C 分区表兼容。不得写 RS 分区表/thermal_base/NVS/eFuse，除非单独评审。
6. **C 台架固件**：`tests/rx_keepalive_test.c` 仅为 bring-up 台架，非生产；仅备份，不写入（除非 owner/专家明确同意）。
7. **G030 UART 波特率漂移**：C `app_config.h` 921600 vs HANDOFF 115200；接收机不打开 G030 UART，不影响本次接收。
8. **发送机恢复版本**：当前设备实际运行版本未确认；恢复原件为 C `build_prod`/release 的 app/full bin（哈希已登记）。恢复前先读回/核对。
9. **无板工具验证**：仅 `openocd --version` 和脚本检查；未运行 `init`/空配置；未验证默认端口/驱动/脚本行为。
10. **e2e 未做**：未启动开发版 Host/MCP/窗口；不能用模拟/串口输出替代真实 JTAG 证据。

---

## 9. 最小下一步

1. **不重复刷写**：owner 已外部写入接收机；S1 只做在线观察，未写/未擦。
2. **S2 后续**：CPU1 examination 失败需单独确认（应用未启动/保持复位是候选解释，最终未定）；端口已 `disabled` 验证无 listener，绑定地址日志未证明；CPU0 连接时有 reset/halt，需评估无扰边界。
3. S3 需在 CPU0 链路与 CPU1 状态澄清后继续。
4. 明窗 dev Host/MCP/窗口 e2e 需要 D1–D3 debug 适配器；不能用模拟/串口输出替代。
5. 全程不碰稳定版 Host/安装/真实用户数据；不操作 G030；不写 eFuse/安全配置；只交独立开发线。

---

## 10. 证据索引

| 路径 | 内容 |
|---|---|
| `deliverables/evidence/debug-d0/s3/rs-receiver/receiver.elf` | RS receiver 匹配 ELF（219,484 B） |
| `.../rs-receiver/receiver-app.bin` | RS receiver app-only（91,424 B） |
| `.../rs-receiver/partition-table-rs.bin` / `partitions.csv` | RS 分区表二进制/CSV |
| `.../rs-receiver/receiver.rs` / `firmware-Cargo.toml` / `Cargo.lock` / `cargo-*.toml` | 构建源/依赖 |
| `.../rs-receiver/receiver-build.log.txt` | 完整构建日志（UTF-8/LF） |
| `.../rs-receiver/build-manifest.txt` / `source-facts.txt` | 构建清单/RS 工作区状态与哈希 |
| `.../c-bench-backup/` | C `tests/rx_keepalive_test.c` 台架 app/ELF/源（仅备用，不写入） |
| `.../recovery/` | C 发送机恢复 app/full bin + README |
| `.../com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空） |
| `.../source-facts.txt` | C 工作区/角色/分区/历史端口 MAC |
| `.../toolchain-openocd.md` | ESP32-S3 OpenOCD 脚本/哈希/事件钩子 |
| `.../s1/` | 12 分钟 COM19 在线观察、PnP 稳定性、预状态 |
| `.../s2/` | chip_id、OpenOCD libusb 失败、OpenOCD 后串口/PnP 复核 |
| `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md` | S1/S2 结果报告 |
