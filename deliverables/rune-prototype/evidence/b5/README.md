# B5 烧录（serial.flash）

## 复跑

从仓库根目录开 PowerShell。测试和构建都使用 D 盘指定目录。每轮脚本使用独立随机 home、仅监听 127.0.0.1 的临时端口、b5fake 实例及隔离发现标记。窗口为真实 Rune debug 二进制，复用 B2 驱动和采集器（文件名前缀仍为 b2，数字为采集器启动后毫秒数）。假 Host 新增 `--flash-fixture`，只做内存模拟烧录传输。

~~~powershell
Push-Location deliverables/rune-prototype/app
cargo test --target-dir D:\rune-target
cargo build --target-dir D:\rune-target
Pop-Location
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b5-window.ps1 -Round 1
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b5-window.ps1 -Round 2
~~~

Rust 62/62、构建成功、编码与架构 37/37。详见 cargo-test.txt、cargo-build.txt、guards.txt、boundary.txt。两轮均通过脚本断言，正常关闭；`rune-out.log` 均有 `rune-script-done`，证明窗口脚本完整回放。每轮保留 actions.log、fake.log、stderr.log、progress.log、rune-out.log/rune-err.log、窗口记录与截图。

## 证据定位

| 检查 | 可复核结果 |
|---|---|
| 计划/校验/确认入口 | 第一轮（严格会话 A，带 expectedChip=esp32s3）：`round1/b2-10200ms.png` 计划就绪（4096 B、SHA-256、端口/芯片/偏移/波特率/校验、命令预览），`round1/b2-11800ms.png` 确认后成功。第二轮（间歇会话 B，无 expectedChip）：`round2/b2-11000ms.png` 计划、`round2/b2-12800ms.png` 直接写入成功（无探针）。`round2/b2-7600ms.png` 为 missing.bin 计划失败 `flash/firmware-missing`。 |
| 进度与日志来源标记 | Host 事件面没有结构化进度事件或百分比；进度真实数据是日志流里 `source:"flash"`（esptool 输出）与 `source:"agent"`（plan/start/probe/success/failure/offline/resume 工作流行）以及会话 `presence:"suspended"`。`round1/b2-23500ms.png`：横幅“烧录中 · 串口已挂起（Host 未提供百分比进度，esptool 输出实时写入日志）”，状态行 presence=suspended 与真实烧录行计数，日志逐行显示“烧录”/“AI”来源标记，发送栏只读。`round2/b2-12800ms.png` 为直接写入路径。窗口不合成任何百分比行。 |
| 取消（安全点） | `serial.flash` 无取消动作：窗口断开 `/rpc` 连接并用同一 `x-skylight-operation-id` 重放取回终态。第一轮 `cancel-pre.bin`：`round1/actions.log` 记录 `flash.cancel.requested`、`session/aborted`+`cancelled:true` 及同 operationId 的重放；`round1/b2-33000ms.png` 显示“已取消：Host 在安全点确认，未写入”。 |
| 取消（写入开始后不中断） | 第二轮 `cancel-write.bin` 在写入阶段取消：`round2/actions.log` 的 `flash.settled` 为 `outcome:ok, cancelRequested:true`；`round2/b2-19300ms.png` 显示“取消请求未生效：写入已开始，Host 按 finish 策略完成本次烧录”。 |
| 失败 | 第一轮 `fail.bin`：`round1/actions.log` `flash/write-failed`（HTTP 400、exit 2）；`round1/b2-18300ms.png` 显示失败码、原因与 stderr 尾部 `Failed to write to target Flash`，随后会话恢复 online。 |
| 设备丢失（严格会话） | 第一轮 `lost.bin` 在会话 A：`round1/actions.log` 记录 `flash/device-lost` 后 `sessionState:error, sessionPresence:offline`；`round1/b2-24600ms.png` 横幅“设备丢失 · 严格会话已置错误（device/offline），请重试会话”，侧栏与标签红点、重试按钮；`round1/b2-27000ms.png` 为 `sessions.retry` 后恢复 online。 |
| 设备丢失（间歇会话） | 第二轮 `lost.bin` 在会话 B：`round2/actions.log` 记录 `flash/device-lost` 后 `sessionState:open, sessionPresence:offline`（waiting-device 公开投影）；`round2/b2-32500ms.png` 横幅“设备丢失 · 会话保留并等待设备（open / offline）”，无重试按钮，发送栏不可发送。 |
| 有界输出与背压 | 第一轮 `huge.bin`（2100 行 esptool 输出）：`round1/b2-37800ms.png` 烧录中出现“队列溢出 1308 事件/654 行”；`round1/b2-39500ms.png` 结果显示“输出已截断（Host 仅保留 8 KiB 尾部，省略 58797 字符）”、stdout 尾部 4 行，日志缓冲 805 行并保留“队列溢出 2714 事件/1357 行”。第二轮 `round2/b2-25300ms.png` 同样有省略 58797 字符与队列溢出。复用 B2/B3 的 2000 行缓冲、256 事件有界队列与日志流状态条。 |
| 单测 | `flash.rs`：参数只发契约字段、plan/outcome 解析、8 KiB 尾部、失败/取消标签、取消未生效呈现；`host_source.rs`：原始工具信封（不包 value）、operationId 头、取消断开后重放、白名单与调用点守卫；`main.rs`：`flashing` 场景由带来源的真实行模型驱动且无合成进度行。 |
| `flashing` 场景 | `flashing-scene.png`（`--scene flashing --snap` headless 实拍）：日志由带来源的夹具行（AI/烧录）驱动，无 SIMULATED 进度行；`main.rs` 单测断言来源与无合成行。 |
| 动作边界 | 两轮 `actions.log` 仅出现 `host.status`、`sessions.list`、`sessions.activate`、`sessions.retry`、`serial.flash`（见 boundary.txt）；无 `serial.open/write`、无 SSH、无写策略。 |

## 测试边界

原生窗口走 `host_source` 白名单（B5 只新增 `serial.flash`，唯一调用点 `flash_rpc` 带 `x-skylight-operation-id`）和 `/serialLog/stream` 日志流。`b5-flash-fixture.mjs` 只构造内存烧录传输：参数校验、计划、探针/写入输出、取消安全点、finish 策略、设备丢失后的会话投影、8 KiB 回包尾部与日志来源标记；不导入 `child_process`/`serialport`，不启动 esptool/OpenOCD/SSH，不打开串口或访问硬件（boundary.txt 可复核）。fixture 中的 `esptool`/`python -m esptool` 只是返回文本与命令预览，不执行。

Host 契约缺口与未验项（只记录，不改 Node Host 生产行为）：

1. **无结构化进度事件/百分比**：15 个事件面只有 `session.presence`/`session.state` 与日志行；窗口展示真实来源行、presence 与回包结果，不计算或伪造百分比。
2. **取消不是动作**：只能断开 `/rpc` 并靠 operationId 重放；`serial.flash` 属 finish 策略，写入开始后取消不会中断，窗口如实标注“取消未生效”。请求发送前的取消由客户端本地判定（`client/cancelled-before-send`）。
3. **回包形状**：`serial.flash` 返回工具级 `{ok:true, action, ...}` / `{ok:false, error}`，不包 `value`；域失败为 HTTP 400。窗口按原样解析。
4. **presencePolicy 不可见**：会话投影不含该字段；窗口只按结果状态（`error/offline` 对 `open/offline`）呈现严格与间歇差异，不推断或模拟 Host 权限。
5. **设备重新出现/重连等待未模拟**：间歇会话停在 `open/offline`（waiting-device），未验证设备回归后自动恢复；`serial.wait` 与 `waitForDeviceMs` 未在窗口暴露。
6. **未验真实烧录**：无真实 esptool/OpenOCD/设备/串口，未验证真实擦写、校验、超时（`flash/timeout`）、芯片不匹配（`flash/chip-mismatch`，仅单测标签）、端口占用、驱动缺失与真实 Host 鉴权/超时；未做专项性能实验。
7. 按报告 §6.6，整个 `evidence/b5` 仅留分支原件，不随合入。
