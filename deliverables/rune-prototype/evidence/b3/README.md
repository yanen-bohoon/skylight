# B3 串口与 VT 窗口取证

在仓库根目录使用 Windows PowerShell，先在 deliverables/rune-prototype/app 下运行以下两条 Cargo 命令，再回仓库根目录跑守卫和窗口。

~~~powershell
cargo test --target-dir D:\rune-target
cargo build --target-dir D:\rune-target
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b3-window.ps1 -Round 1
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b3-window.ps1 -Round 2
~~~

- Rust 49/49，构建通过，编码和架构 37/37。日志见本目录。未跑专项性能实验。
- 每轮独立随机 home 和回环端口，实例 b3fake。原生窗口通过 B2 的隔离 discovery 接入，命令仍走正式 host_source RPC 与事件和日志 WS。未运行正式 Host 的真实传输。假 Host 只用 Node 内存 Buffer，COM7、COM11 和 SSH 是 B2 树的静态样例，没有串口库、真实设备打开、真实串口写入、SSH 或 OpenOCD。
- round1、round2 各自保留 actions.log、fake.log、progress.log、退出记录和实拍。b2 前缀沿用采集器，时间为启动后的毫秒数。断言两次写入仅到 T，解码依次为 hello 加 CRLF、41 42 0D 0A。检查 serial.open、read、snapshot、wait、raw.read 和 sessions.close。原始 RX 含 DECSET 1049，切换尺寸后可看到 ALT、hello 和 AB。
- 预跑发现假 Host 的请求体变量遮蔽 RX 缓冲，修正后重新采集。仅保留最终两轮。

## 旧 Client 行为核对

对照 client-src/ui/terminal-view.js 和 client-src/model/serial-log-model.js，保留按会话草稿、文本/HEX、UTF-8/ASCII、CRLF/LF/CR/无，HEX 忽略空白且不追加结束符。Rune 用循环按钮和 base64 字节传输，单次上限 64 KiB，入队后清草稿，失败提示且不自动重发。读取与快照为末行摘要，连续显示来自日志订阅。VT 从可用归档起点解析，受归档刷新与丢失影响。方向和控制键等映射没有逐键实拍，未验证全部 xterm 扩展。

Host 的串口写入串行化与 SSH PTY 的租约是两套契约。这里只验证 shell 显式目标、FIFO 和回显，未证明 agent 抢占、租约或撤销。B4 继续验证 SSH PTY。原始证据不随合入。
