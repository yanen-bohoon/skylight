# S3 首验证据索引（v1.1）

- 依据：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`。
- 现场核查：`deliverables/U-调试专项-S0-S3首验现场核查.md`。
- 实测记录：`deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`。
- **状态：S1 12 分钟在线观察完成；S2 驱动修复后 CPU0 链路成功、CPU1 examination 失败（未定）；端口 disabled 复测无 listener；未重复刷写/擦除。** 接收机为 **RS `TEVAE_ESP32_RS` 的 `receiver`**（owner 外部写入；本线未校验镜像哈希）；C `tests/rx_keepalive_test.c` 仅台架备份，不写入。
- 设备：COM19 / `USB\VID_303A&PID_1001` / MAC `CC:68:C7:8D:B4:0C`；CDC MI_00 `usbser`，JTAG MI_02 `WINUSB`。

| 路径 | 内容 |
|---|---|
| `rs-receiver/receiver.elf` | RS receiver 匹配 ELF（219,484 B，SHA256 `6a38d55c…a423d9e`） |
| `rs-receiver/receiver-app.bin` | RS receiver app-only（91,424 B，SHA256 `bc89acb5…77f98e`） |
| `rs-receiver/partition-table-rs.bin` | RS 分区表（3,072 B，SHA256 `9bcb569a…5b903bf`） |
| `rs-receiver/partitions.csv` | RS `nvs/phy/factory/thermal_base` |
| `rs-receiver/receiver.rs` | receiver 源（SHA256 `8dd923f4…7a63e89`） |
| `rs-receiver/firmware-Cargo.toml` / `Cargo.lock` / `cargo-*.toml` | 构建依赖/配置 |
| `rs-receiver/receiver-build.log.txt` | 完整构建日志（UTF-8/LF） |
| `rs-receiver/build-manifest.txt` / `source-facts.txt` | 构建清单/RS 工作区状态与哈希 |
| `c-bench-backup/TEVAE_ESP32.bin` | C 台架接收 app（246,656 B，仅备份，不写入） |
| `c-bench-backup/TEVAE_ESP32.elf` | C 台架匹配 ELF（仅备份） |
| `recovery/TEVAE_ESP32.bin` | C 发送机恢复 app（440,640 B） |
| `recovery/TEVAE_PROD_full.bin` | C 发送机恢复 merged（506,176 B） |
| `recovery/README.md` | 发送机恢复步骤 |
| `com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空；S0 当时） |
| `s1/serial-11min.txt` / `pnp-11min.ndjson` / `summary.json` | S1 12 分钟在线观察与 PnP 稳定性 |
| `s1/serial-pre.txt` | 首次打开时的既有输出 + reset/boot log |
| `s1/pnp-pre.txt` / `pnp-properties.txt` | COM19/USB 物理路径/驱动属性 |
| `s2/openocd-run.err.txt` / `openocd-run.txt` / `openocd-command.txt` | 新 runner（端口 disabled）S2 日志/参数：CPU0 成功、CPU1 失败 |
| `s2/port-sampling.ndjson` / `resources-post-disabled-ports.txt` | PID 采样无 TCP listener、退出后无 stale listener |
| `s2/openocd-run-gdbport0.txt` / `openocd-debug.txt` / `libusb-debug.txt` | 旧 `gdb_port 0` 临时端口/失败证据（保留） |
| `s2/openocd-run-pre-driver.txt` / `openocd-debug-pre-driver.txt` / `libusb-debug-pre-driver.txt` | 驱动前 libusb open -5 失败证据（保留） |
| `s2/summary-disabled-ports.json` / `addr2line.txt` / `cpu1-analysis.txt` | 新 runner 汇总、ELF 映射、CPU1 只读核对 |
| `s2/summary-retry.json` | 旧 `gdb_port 0` 运行汇总（保留） |
| `s2/serial-pre-retry.txt` / `serial-post-retry.txt` / `resources-pre-retry.txt` / `resources-post-retry.txt` | S2 前/后串口与资源 |
| `s2/chip-id.txt` | esptool chip_id（ESP32-S3, MAC） |
| `s2/serial-post-chipid.txt` / `serial-post-openocd.txt` | 重启/失败后接收机仍在线 |
| `s2/resources-post.txt` | openocd 进程 0、COM19/PnP |
| `s2/owner-receiver.elf` / `owner-image-facts.md` | owner 现有 ELF 与外部镜像段形状（未校验哈希） |
| `source-facts.txt` | C 工作区/角色/分区/历史端口/MAC |
| `toolchain-openocd.md` | ESP32-S3 OpenOCD 脚本/哈希/事件钩子 |

## 写入计划（未执行）

- RS receiver app-only：`0x10000..0x2651F`（91,424 B）。
- 不写：bootloader `0x0`、分区表 `0x8000`、NVS `0x9000–0xEFFF`、phy_init `0xF000`、thermal_base `0x3F0000–0x3F5FFF`；不全片擦除。
- 当前 C 分区表（factory 0x10000/0x100000）也能容纳 RS app；receiver 不使用 `flash_store`/`thermal_base`，app-only 兼容。若要写 RS 完整分区表，需单独评审并保留 NVS。

## 未执行/阻塞

- 未烧录、未擦除、未改 bootloader/分区/NVS/thermal_base/eFuse。
- S1 已打开 COM19 观察 12 分钟；S2 驱动修复后 CPU0 examine/halt/PC/PS/A1/resume 成功，CPU1 examination 失败（未定）；端口 disabled 复测无 listener。
- 未启动 Host/MCP/窗口 e2e；未碰稳定版 Host/安装/真实用户数据；未操作 G030；未改驱动/PATH/注册表。
