# 调试专项 S1/S2：ESP32-S3 接收机在线观察与真实 USB Serial/JTAG 链路

- **日期**：2026-12-18。
- **依据**：v1.1 ESP32-S3 首验设计；owner 已确认 COM19 已枚举、接收机程序已刷好。
- **边界**：未重复刷写/擦除；未动 bootloader/分区/NVS/thermal_base/eFuse；未改驱动；未碰稳定版 Host/安装/真实数据/G030；只使用开发线工具与只读/短停操作。
- **当前状态**：S1 完成（12 分钟在线观察）；S2 在 OpenOCD `init` 前被 libusb/驱动阻塞；未写入/未擦除；接收机保持在线。结果见 §3/§5。

---

## 1. 设备与外部写入事实

| 项 | 值 |
|---|---|
| Port | COM19 |
| USB composite | `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C` |
| CDC | MI_00 `usbser`（driver 10.0.19041.3636） |
| JTAG | MI_02 `WINUSB`（driver 10.0.19041.1） |
| USB location | `Port_#0012.Hub_#0001`；child location `0001.0000.0000.012.000.000.000.000.000` |
| MAC | `CC:68:C7:8D:B4:0C`（历史 COM19 一致） |
| 外部写入 | owner 已刷接收机程序；本线未写/未擦；**未校验设备镜像哈希** |
| 设备分区（boot log） | `factory 0x10000 length 0x7f0000`（单 factory，8MB 级；非 RS/C CSV） |
| 设备 app 启动 | `Loaded app from partition at offset 0x10000`；`chip revision v0.2` |

- 首次串口打开观察到 app 已在运行（`RX ready`），随后出现 `rst:0x15 (USB_UART_CHIP_RESET)` 与 boot log；reset 归因于 open 还是 owner 前序动作未证明，已标记。
- 外部镜像与 RS `receiver` 段形状一致，但本线不声称匹配哈希；详见 `deliverables/evidence/debug-d0/s3/s2/owner-image-facts.md`。

---

## 2. S1 方法

- `scripts/debug-d0/s1-serial-observe.ps1`：COM19 115200 8N1，DTR/RTS false；连续读 720s；记录 chunk 时间、断开/打开失败、重连；不显式 reset。
- 并行 `pnp-11min.ndjson` 每 10s 记录 COM 端口与 `VID_303A&PID_1001` 设备。
- 汇总：`scripts/debug-d0/s1-summarize.py`。

---

## 3. S1 结果

- **设备确认**：esptool `chip_id` 输出 `Chip is ESP32-S3 (QFN56) (revision v0.2)`、`USB mode: USB-Serial/JTAG`、`MAC: cc:68:c7:8d:b4:0c`；与 PnP 序列号/历史 COM19 一致（`chip-id.txt`）。该命令使用 `default_reset`/`hard_reset`，造成一次重启；随后 `serial-post-chipid.txt` 看到 `Loaded app from partition at offset 0x10000` 与 `RX ready`，接收机恢复在线。
- **12 分钟观察**（`serial-11min.txt`）：`OPEN 2026-12-18T08:06:10.402Z` → `END 2026-12-18T08:18:10.349Z`，共 **719.9s**；`RX ready` **145 次**，首末跨度 **716.956s**，最大相邻间隔 **5.06s**；**0 次** `DISCONNECT`/`OPEN_FAILED`；观察窗口内 **0 行** `rst:`/`ESP-ROM:`/`boot: Loaded app`；`frames_nonzero_lines` 为空；`TEVA1`/`TEV_JSON` **0 行**。跨过两个约 298s 周期（约 08:11:08 / 08:16:06）无掉线、无重枚举、无重启。
- **PnP 稳定性**（`pnp-11min.ndjson`）：69 行（08:05:04–08:16:54），端口集合始终 `["COM19"]`，设备集合始终为 composite `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C`、CDC MI_00、JTAG MI_02；观察结束后再查仍为 COM19 且三设备 OK。
- **业务反馈**：接收机程序每 5s 输出 `RX ready EWM22M 115200 frames=0 uart_errors=0`；未观察到 LoRa 帧（`frames=0`），也没有 `TEVA1`/`TEV_JSON`，因此**不宣称无线接收通过**，只证明接收机固件在运行、串口/USB 在线。
- **外部 G030 断电/USB 睡眠**：这 12 分钟内没有掉线/重枚举/重启证据；不能据此排除更长时间或实际断电场景。首次打开串口前观察到一次 `rst:0x15 (USB_UART_CHIP_RESET)` 与 boot log（`serial-pre.txt`），归因于本次打开还是 owner 前序动作未证明；观察窗口从该重启之后开始。
- **写入**：S1 未重复刷写/擦除；设备镜像是 owner 外部写入，**未由本线校验镜像哈希**。

---

## 4. S2 方法

- Espressif OpenOCD `v0.12.0-esp32-20240318`；`board/esp32s3-builtin.cfg`（`esp_usb_jtag`，303A:1001）。
- `telnet_port 0` / `gdb_port 0` / `tcl_port 0` / `bindto 127.0.0.1`；无外部服务端口。
- `s2-openocd-probe.tcl`：`init` → `targets` → 短 `halt` → CPU0/CPU1 state/PC/PS/A1 → `resume` → 状态复核 → `shutdown`；不 reset/不 flash/不 load/不写 eFuse/不设断点。
- 串口在 OpenOCD 前关闭、后重开；记录接入前/中/后。

---

## 5. S2 结果

**结论：真实 USB Serial/JTAG 链路未建立；OpenOCD 在 `init` 前被 Windows 驱动/后端阻塞。未取得目标/核心/寄存器/PC，未做 ELF 定位。**

- 仪器/脚本：Espressif OpenOCD `v0.12.0-esp32-20240318`；`board/esp32s3-builtin.cfg` → `interface/esp_usb_jtag.cfg`（VID:PID 303A:1001）；`telnet_port 0`/`gdb_port 0`/`tcl_port 0`/`bindto 127.0.0.1`；`s2-openocd-probe.tcl`。
- 实际输出（`openocd-run.txt`）：

```text
== S2 probe begin ==
Error: libusb_open() failed with LIBUSB_ERROR_NOT_FOUND
Error: esp_usb_jtag: could not find or open device!
init failed:
shutdown command invoked
```

- 驱动/接口事实（只读 PnP）：
  - JTAG MI_02 `USB\VID_303A&PID_1001&MI_02\7&2A87C208&0&0002`，`Status=OK`，`Service=WINUSB`，`DEVPKEY_Device_DriverInfPath=winusb.inf`，`DriverProvider=Microsoft`，`DriverVersion=10.0.19041.1`，`ProblemCode=0`，`LocationInfo=0001.0000.0000.012...`。
  - CDC MI_00 `usbser` + COM19 正常；复合设备序列号 `CC:68:C7:8D:B4:0C`。
- libusb 调试（`libusb-debug.txt`，`LIBUSB_DEBUG=4`）：
  - `libusb v1.0.26.11724`；`WinUSB DLL available (with isoch support)`；`libusbK DLL is not available`；`UsbDk backend is not available`。
  - 枚举到 ESP32 复合设备 `(bus:1, addr:45) 'USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C'`，随后 `libusb_open` `open 1.45 returns -5`（`LIBUSB_ERROR_NOT_FOUND`）。
  - 降低 `adapter speed 1000` 后同样失败（`openocd-debug.txt` / `libusb-debug.txt`）。
- 影响：`init` 失败在 target 创建/连接前；未 halt/reset 目标（OpenOCD 失败后无进程），接收机仍在线（`serial-post-openocd.txt`：`RX ready` 连续；`resources-post.txt`：`openocd_processes=0`、COM19 仍 Present）。
- 未做：`targets`/`curstate`/`reg pc`/CPU1/`resume`/ELF `addr2line` 均未执行（因为 `init` 失败）；无 flash/load/eFuse/断点操作。
- **最小阻塞原因**：当前 Windows 上 JTAG MI_02 虽绑定 `winusb.inf`，但 Espressif OpenOCD 的 libusb 后端无法打开该复合设备（libusbK/UsbDk 后端不可用）。需要 owner/管理员在 JTAG 接口上提供 libusb 兼容驱动/后端（例如 WinUSB 经 Zadig 绑定、libusbK 或 UsbDk），或换用支持该复合设备的 OpenOCD/主机；本线未安装/改动任何驱动。完成后再重跑同一 S2 脚本。

---

## 6. 明窗 e2e 与 D1–D3

**本轮不执行 e2e，不能冒充 e2e。**

- D0 报告已确认仓库当前没有 `debug.*` 动作、debug 会话/适配器、OpenOCD RPC、debug MCP 工具；MCP 12 KB 余量也不支持直接加第 13 个工具（见 D0 §5）。
- 因此“开发版 MCP → Host → 适配器 → S3 → 窗口”没有可用的调试适配器链路；单独 OpenOCD 成功（本轮也未成功）也只能算链路预检，不能替代 e2e。
- 本轮只用串口输出证明接收机在线，不把串口输出或模拟数据写成真实 JTAG/e2e 证据。
- D1–D3 另派工；S3 物理设备控制权本轮结束时交回。当前状态：**可接开发版 e2e 的前置条件未满足**（debug 适配器未实现 + S2 JTAG 被驱动阻塞）。

---

## 7. 未验/阻塞

1. **S2 真实 JTAG 链路**：OpenOCD `init` 前 `LIBUSB_ERROR_NOT_FOUND`；未取到目标、CPU0/CPU1、PC、寄存器、单/双核状态、串口同步；需要 owner/管理员提供 libusb 兼容驱动/后端或换主机/工具后重跑。
2. **外部写入镜像哈希**：设备由 owner 外部写入；本线只看到 boot log 段形状与 RS receiver 一致，未读 Flash 校验完整哈希，不能声称是本线构建的 `bc89acb5…` 或 owner ELF 的精确匹配。
3. **无线接收**：`frames=0`，无 `TEVA1`/`TEV_JSON`；没有发射源时不能验证 LoRa 接收链路。
4. **外部 G030 定时断电/USB 睡眠**：12 分钟内无掉线/重枚举，不能排除更长时间或实际断电；首次打开串口前有一次 `USB_UART_CHIP_RESET`，归因未证明。
5. **S1 “常在线”**：12 分钟（跨两个约 298s 周期）稳定；未做 >12 min soak、不同 USB 口/主机、深度睡眠/断电组合。
6. **S2 连接影响**：未建立连接，无法评估 OpenOCD 初始化是否暂停/复位目标；未承诺无扰。
7. **e2e/D1–D3**：未实现 debug 适配器/动作/MCP 工具；本轮不执行、不以模拟/串口输出替代。
8. **稳定版/安装/G030**：未连接/未启动稳定版 Host，未进入安装线，未操作 G030；未改驱动/PATH/注册表。
9. **S3 断点/Flash**：未设置/清除断点，未写 Flash/eFuse/安全配置；S3 的 PC/核心控制留待 S2 打通后另行执行。
10. **资源**：OpenOCD 进程 0、COM19 仍在、接收机 `RX ready` 继续；未验证长时间资源趋势。

---

## 8. 证据索引

| 路径 | 内容 |
|---|---|
| `deliverables/evidence/debug-d0/s3/s1/serial-pre.txt` | 首次 COM19 捕获（含既有 app 输出 + reset/boot log） |
| `.../s1/serial-11min.txt` | 12 分钟在线观察原始时间戳日志 |
| `.../s1/pnp-11min.ndjson` | 12 分钟 PnP 稳定性 |
| `.../s1/pnp-pre.txt` / `pnp-properties.txt` | 端口/USB 物理路径/驱动属性 |
| `.../s1/summary.json` | S1 汇总 |
| `.../s2/openocd-run.txt` | OpenOCD 原始输出（`init` 前 libusb 失败） |
| `.../s2/openocd-debug.txt` | OpenOCD `-d3` 调试输出 |
| `.../s2/libusb-debug.txt` | `LIBUSB_DEBUG=4` 输出（枚举/open -5） |
| `.../s2/owner-receiver.elf` | owner 现有 RS receiver ELF（best-effort 符号化；未校验设备哈希） |
| `.../s2/owner-image-facts.md` | 外部镜像段形状/分区事实 |
| `.../s2/summary.json` | S2 状态/寄存器/addr2line 汇总（本轮无 target/PC） |
| `.../s2/chip-id.txt` | esptool chip_id（已执行；ESP32-S3 + MAC） |
| `.../s2/serial-post-chipid.txt` | chip_id 重启后串口复核 |
| `.../s2/serial-post-openocd.txt` | OpenOCD 失败后串口复核（接收机仍在线） |
| `.../s2/resources-post.txt` | OpenOCD 进程 0 / COM19 / PnP |
