# S3 首验证据索引（v1.1）

- 依据：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`。
- 现场核查：`deliverables/U-调试专项-S0-S3首验现场核查.md`。
- **状态：S0 只读完成；S1 写入未执行**（当前无 ESP32-S3 COM/`303A:1001` 枚举）。接收机已确认为 **RS `TEVAE_ESP32_RS` 的 `receiver`**；C `tests/rx_keepalive_test.c` 仅台架备份，不写入。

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
| `com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空） |
| `source-facts.txt` | C 工作区/角色/分区/历史端口/MAC |
| `toolchain-openocd.md` | ESP32-S3 OpenOCD 脚本/哈希/事件钩子 |

## 写入计划（未执行）

- RS receiver app-only：`0x10000..0x2651F`（91,424 B）。
- 不写：bootloader `0x0`、分区表 `0x8000`、NVS `0x9000–0xEFFF`、phy_init `0xF000`、thermal_base `0x3F0000–0x3F5FFF`；不全片擦除。
- 当前 C 分区表（factory 0x10000/0x100000）也能容纳 RS app；receiver 不使用 `flash_store`/`thermal_base`，app-only 兼容。若要写 RS 完整分区表，需单独评审并保留 NVS。

## 未执行

- 未烧录、未擦除、未读芯片 ID、未打开串口、未连接 JTAG、未复位。
- 未启动 Host/MCP/窗口 e2e；未碰稳定版 Host/安装/真实用户数据；未操作 G030。
