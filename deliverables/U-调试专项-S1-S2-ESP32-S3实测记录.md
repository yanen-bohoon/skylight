# 调试专项 S1/S2：ESP32-S3 接收机在线观察与真实 USB Serial/JTAG 链路

- **日期**：2026-12-18。
- **依据**：v1.1 ESP32-S3 首验设计；owner 已确认 COM19 已枚举、接收机程序已刷好。
- **边界**：未重复刷写/擦除；未动 bootloader/分区/NVS/thermal_base/eFuse；未改驱动；未碰稳定版 Host/安装/真实数据/G030；只使用开发线工具与只读/短停操作。
- **当前状态**：S1 完成（12 分钟在线观察）；S2 驱动修复后 **CPU0 链路成功**（CPU1 examination 失败），连接造成一次 reset/halt 后已 resume，接收机保持在线；未写入/未擦除。结果见 §3/§5。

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

**结论：驱动修复后真实 USB Serial/JTAG 链路已建立到 CPU0；CPU1 examination 失败；连接造成一次 reset/halt，随后 resume 且接收机恢复在线。未做 Flash/断点/eFuse。另发现 `gdb_port 0` 实际开了临时 GDB 端口，需记录。**

- 驱动事实（安装后，`resources-pre-retry.txt`）：JTAG MI_02 `USB\VID_303A&PID_1001&MI_02\7&2A87C208&0&0002`，`Status=OK`，`Service=WinUSB`，`InfPath=oem37.inf`，`Provider=libwdi`，`DriverVersion=6.1.7600.16386`，`ProblemCode=0`；COM19 仍 `Status=OK`。本线未改驱动。
- OpenOCD `v0.12.0-esp32-20240318`；`board/esp32s3-builtin.cfg`；`telnet_port 0`/`gdb_port 0`/`tcl_port 0`/`bindto 127.0.0.1`（wrapper 未改）。
- **识别**：`esp_usb_jtag: serial (CC:68:C7:8D:B4:0C)`；`Device found`；JTAG tap **CPU0 与 CPU1** 都读回 `0x120034e5`（Tensilica，part 0x2003）。
- **核心可达性**：`[esp32s3.cpu0] Examination succeed`；`[esp32s3.cpu1] Unexpected OCD_ID = 00000000` → `Examination failed`。因此 **CPU0 可达；CPU1 未确认，不能声称双核运行**。
- **连接影响**：OpenOCD `targets`/examine 期间报告 `[esp32s3.cpu0] Debug controller was reset.`、`Core was reset.`、`Target halted, PC=0x42015AA2`，并读 `Reset cause (21) - (USB UART reset)`。这是一次 **connection-time reset/halt**；归因于 OpenOCD 还是前序 USB reset 未证明，已标记；随后脚本显式 `halt` 得 PC=0x42015A2B，再 `resume`。
- **CPU0 寄存器**（halted）：
  - `pc (/32): 0x42015a2b`
  - `ps (/32): 0x00060920`
  - `a1 (/32): 0x3fcdb1a0`
- **ELF 定位**：owner 现有 `receiver.elf` 与隔离构建 `receiver.elf` 都把 `0x42015a2b`/`0x42015aa2` 解析为 `<esp_hal::delay::Delay>::delay`（`receiver.8226ca29f71cbf15-cgu.0`，无源码行）；因设备镜像 hash 未校验，符号映射是 best-effort。证据 `addr2line.txt`。
- **恢复/串口同步**：`resume ok`；OpenOCD 后 COM19 捕获到 5 次 `RX ready EWM22M 115200 frames=0 uart_errors=0`（`serial-post-retry.txt`），接收机恢复在线。
- **资源**：`openocd_processes=0`；COM19/PnP 三设备仍 OK；临时 GDB 端口 55347 在 shutdown 后 `listener_55347_count=0`（`resources-post-retry.txt`）。
- **脚本限制**：该 OpenOCD 构建没有 `curstate` 命令（`invalid command name "curstate"`）；状态从 `Target halted` 日志与串口反馈判定；`s2-openocd-probe.tcl` 语义未改。
- **GDB 端口发现**：尽管传了 `gdb_port 0`，OpenOCD 仍输出 `starting gdb server for esp32s3.cpu0 on 0` 与 `Listening on port 55347`。这与正式设计“不能把端口 0 当可靠禁用”一致；本次未改脚本，会话 shutdown 后端口已关闭；绑定地址是否严格为 127.0.0.1 未在日志中证明。后续应使用明确的禁用设置/防火墙验证。
- 未执行：`reset`/flash/load/eFuse/断点/内存写；CPU1 未 examine，故无 CPU1 寄存器；S3 的暂停/ELF 深入留待后续。

---

## 6. 明窗 e2e 与 D1–D3

**本轮不执行 e2e，不能冒充 e2e。**

- D0 报告已确认仓库当前没有 `debug.*` 动作、debug 会话/适配器、OpenOCD RPC、debug MCP 工具；MCP 12 KB 余量也不支持直接加第 13 个工具（见 D0 §5）。
- 本轮 S2 只到“OpenOCD CPU0 真实链路”这一层，且 CPU1 examination 失败、GDB 临时端口问题待处理；这只能算链路预检，不能替代“MCP→Host→适配器→S3→窗口”的 e2e。
- 本轮只用串口输出证明接收机在线，不把串口输出或模拟数据写成真实 JTAG/e2e 证据。
- D1–D3 另派工；S3 物理设备控制权本轮结束时交回。当前状态：**可接开发版 e2e 的前置条件仍未满足**（debug 适配器未实现 + S2 只有 CPU0 且连接副作用未定）。

---

## 7. 未验/阻塞

1. **S2 CPU0 链路已通、CPU1 未通**：CPU0 examination succeed，PC/PS/A1 已读；CPU1 两个 tap 都在，但 `Unexpected OCD_ID=00000000`、`Examination failed`，没有 CPU1 状态/PC。不能声称双核运行，也不能推断 CPU1 是否被应用关闭。
2. **连接影响**：OpenOCD `targets`/examine 报告 debug controller + core reset、CPU0 halted PC=0x42015AA2、Reset cause 21 (USB UART reset)；归因于 OpenOCD 还是前序 USB reset 未证明。当前只能写“连接期间发生一次 reset/halt，随后 resume”；不能承诺无扰。
3. **GDB 临时端口**：`gdb_port 0` 仍打开 55347 临时 GDB server；shutdown 后无监听。绑定地址是否严格 127.0.0.1 未证明；后续应显式禁用/防火墙验证，不能把端口 0 当可靠禁用。
4. **外部写入镜像哈希**：设备由 owner 外部写入；本线未读 Flash 校验完整哈希；boot 段形状与 RS receiver 一致，但不能声称是本线 `bc89acb5…` 或 owner ELF 的精确匹配。ELF 符号映射是 best-effort。
5. **无线接收**：`frames=0`，无 `TEVA1`/`TEV_JSON`；没有发射源时不能验证 LoRa 接收链路。
6. **外部 G030 定时断电/USB 睡眠**：S1 12 分钟内无掉线/重枚举，不能排除更长时间或实际断电；首次打开串口前有一次 `USB_UART_CHIP_RESET`，归因未证明。
7. **S1 “常在线”**：12 分钟（跨两个约 298s 周期）稳定；未做 >12 min soak、不同 USB 口/主机、深度睡眠/断电组合。
8. **e2e/D1–D3**：未实现 debug 适配器/动作/MCP 工具；本轮不执行、不以模拟/串口输出替代。
9. **稳定版/安装/G030**：未连接/未启动稳定版 Host，未进入安装线，未操作 G030；未改驱动/PATH/注册表（owner 已安装 oem37/libwdi 驱动，本线未改）。
10. **S3 断点/Flash/寄存器写**：未设置/清除断点，未写 Flash/eFuse/安全配置，未写内存；S3 的进一步暂停/ELF 源码行定位留待后续。
11. **资源**：OpenOCD 进程 0、COM19 仍在、接收机 `RX ready` 继续；临时 GDB 端口 55347 已无监听；未验证长时间资源趋势。

---

## 8. 证据索引

| 路径 | 内容 |
|---|---|
| `deliverables/evidence/debug-d0/s3/s1/serial-pre.txt` | 首次 COM19 捕获（含既有 app 输出 + reset/boot log） |
| `.../s1/serial-11min.txt` | 12 分钟在线观察原始时间戳日志 |
| `.../s1/pnp-11min.ndjson` | 12 分钟 PnP 稳定性 |
| `.../s1/pnp-pre.txt` / `pnp-properties.txt` | 端口/USB 物理路径/驱动属性 |
| `.../s1/summary.json` | S1 汇总 |
| `.../s2/resources-pre-retry.txt` | 驱动安装后、S2 前：oem37/libwdi/WinUSB + COM19 |
| `.../s2/serial-pre-retry.txt` | S2 前接收机在线输出 |
| `.../s2/openocd-run.txt` | 驱动修复后 OpenOCD 原始输出（CPU0 成功、CPU1 失败、临时 GDB 端口） |
| `.../s2/openocd-run-pre-driver.txt` | 驱动修复前的 libusb 失败原始输出（保留） |
| `.../s2/openocd-debug.txt` / `libusb-debug.txt` | 驱动修复前的调试输出（原文件，保留） |
| `.../s2/openocd-debug-pre-driver.txt` / `libusb-debug-pre-driver.txt` | 驱动修复前的调试输出（保留） |
| `.../s2/summary-retry.json` | S2 重跑汇总：CPU0 PC/addr2line、CPU1 错误 |
| `.../s2/summary.json` | S2 驱动前失败汇总（保留） |
| `.../s2/addr2line.txt` | 0x42015a2b/0x42015aa2 → `<esp_hal::delay::Delay>::delay` |
| `.../s2/owner-receiver.elf` | owner 现有 RS receiver ELF（best-effort；未校验设备哈希） |
| `.../s2/owner-image-facts.md` | 外部镜像段形状/分区事实 |
| `.../s2/chip-id.txt` | esptool chip_id（ESP32-S3 + MAC） |
| `.../s2/serial-post-chipid.txt` | chip_id 重启后串口复核 |
| `.../s2/serial-post-retry.txt` | S2 resume 后接收机 `RX ready`（5 次） |
| `.../s2/resources-post-retry.txt` | openocd 进程 0、COM19、临时 GDB 端口无监听 |
| `.../s2/serial-post-openocd.txt` / `resources-post.txt` | 驱动修复前失败后的串口/资源复核（保留） |
