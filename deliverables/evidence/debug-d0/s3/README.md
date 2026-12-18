# S3 首验证据索引（v1.1）

- 依据：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`。
- 现场核查：`deliverables/U-调试专项-S0-S3首验现场核查.md`。
- **状态：S0 只读完成；S1 写入未执行**（当前无 ESP32-S3 COM/`303A:1001` 枚举；C 工作区无产品级 receiver，接收固件归属待确认）。

| 路径 | 内容 |
|---|---|
| `receiver/TEVAE_ESP32.bin` | C 台架接收 app（246,656 B，SHA256 `5d84f7d3…caccd`） |
| `receiver/TEVAE_ESP32.elf` | 匹配 ELF（4,611,688 B，SHA256 `6e195a51…38c1a`） |
| `receiver/partition-table.bin` | 分区表（3,072 B，SHA256 `7f00b6c0…7c820`） |
| `receiver/flasher_args.json` | app `0x10000` / partition `0x8000` / bootloader `0x0` |
| `receiver/rx_keepalive_test.c` | 接收台架源（SHA256 `e2aeb91e…78883`） |
| `receiver/main-CMakeLists.txt` | 隔离构建的 main CMake |
| `receiver/build_rx.log.txt` | 完整构建日志（UTF-8/LF） |
| `recovery/TEVAE_ESP32.bin` | 发送机恢复 app（440,640 B，SHA256 `a42e5b04…b5404`） |
| `recovery/TEVAE_PROD_full.bin` | 发送机恢复 merged（506,176 B，SHA256 `d8637452…7d4fa`） |
| `com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空） |
| `source-facts.txt` | 项目/角色/分区/历史端口/MAC |
| `receiver-build-manifest.txt` | 接收构建清单 |
| `toolchain-openocd.md` | ESP32-S3 OpenOCD 脚本/哈希/事件钩子 |

## 未执行

- 未烧录、未擦除、未读芯片 ID、未打开串口、未连接 JTAG、未复位。
- 未使用 Rust `TEVAE_ESP32_RS` 的 `receiver`（独立工作区；其 `partitions.csv` 含 `thermal_base`，不能直接套 C 分区表）。
- 未启动 Host/MCP/窗口 e2e；未碰稳定版 Host/安装/真实用户数据。
