# 冻结 main 的独立明窗基线

本目录只新增外部测试工具。旧版 `scripts/runtime-baseline` 和 `deliverables/runtime-baseline` 保持原样。

在 Windows PowerShell 的 tigerfish 根目录执行，使用现有 Node、Electron 与依赖，不运行安装器或 postinstall：

```powershell
$snapshotPath = node scripts/runtime-main-baseline/prepare.mjs
node scripts/runtime-main-baseline/inventory.mjs $snapshotPath
node scripts/runtime-main-baseline/run.mjs $snapshotPath deliverables/runtime-main-baseline/raw http 3 electron
node scripts/runtime-main-baseline/summarize.mjs deliverables/runtime-main-baseline/raw
```

`prepare` 从固定 Git 对象 `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40` 导出生产文件、测试与架构文档至独立临时源码目录，复用现有 node_modules（junction，仅作读取）。不会 checkout、merge 或改动其他 worktree。`.baseline-source.json` 保存源码 SHA、archive SHA256 和 147 个源码/锁文件哈希；运行前后重新核对。排除了不参与运行的历史 deliverables，避免 Windows tar 无法解包其中部分旧文件名。源码快照保留，便于检查，运行配置则每轮单独创建并清理。

`inventory` 只读 `%LOCALAPPDATA%/Programs/Skylight` 内的软件 ASAR/解包文件、exe 元数据与运行时资源；不执行安装程序、不读用户数据。输出逐文件原始哈希、缺失/变化项、package 打包差异、9 项依赖版本和 5 个 Electron 资源对照。ASAR 内容一致不等于证明安装 exe 的所有启动性能相同。

`run` 参数依次是快照目录、输出目录、Agent 传输 `http|stdio`、轮数（默认 3）、Host 引擎 `electron|node`（默认 electron）。正式基线采用 `http 3 electron`：Host 用现有 Electron 的 `ELECTRON_RUN_AS_NODE=1`，MCP 走安装版实际打包的 Host `/mcp`。每次工具调用明确携带 `project:'baseline-main'`，不使用被 main 拒绝的 `uncategorized`。默认保留 `serial_read.include=both` 与原始字节采集，不关闭产品功能以换取性能。

真实前端从未改动的快照 `shell/main.mjs` 启动；`shell-launch.mjs` 只在导入入口前把 Electron appData/userData 指向临时目录，避免 Windows Known Folder 的真实用户目录迁移检查。没有增加 Chromium 性能开关。Host 使用真实 `createMainHost`/服务装配/HTTP/WS/管道/发现文件，测试注入空端口目录及模拟传输；启动迁移和 acquireInstance 的拉起决策关闭。不能把这个时长当作已安装 exe 的完整冷启动时间。

同等输入为每轮 8300 条 × 80 字节：1000 条 delay=2ms、1000 条突发、3000 条 Agent 停读 1.2 秒、3000 条观察 socket 停读 1.2 秒、200 条 Agent 重连、100 条模拟进度恢复。内容为 B+8 位序号+空格+68 个 x+CRLF；Windows 实际调度不保证 2ms。模拟刷写只走 `withFlashSuspended` 输出 0–100% 并恢复，绝不调用真实 serial.flash/esptool。模拟 Device 不调用 serialport，不要把测试名称改成真实端口。

补充组命令（与正式组串行运行）：

```powershell
node scripts/runtime-main-baseline/run.mjs $snapshotPath deliverables/runtime-main-baseline/stdio-reference stdio 3 electron
node scripts/runtime-main-baseline/summarize.mjs deliverables/runtime-main-baseline/stdio-reference
node scripts/runtime-main-baseline/run.mjs $snapshotPath deliverables/runtime-main-baseline/node-reference http 3 node
node scripts/runtime-main-baseline/summarize.mjs deliverables/runtime-main-baseline/node-reference
node scripts/runtime-main-baseline/verify.mjs $snapshotPath
node scripts/runtime-main-baseline/report.mjs
```

交付的 node-reference 是适配阶段的系统 Node 组，早于正式组采集，元数据没有后续添加的 Host 引擎/路径观测字段；不能冒充正式组。若重新采集，它会由当前脚本补全字段。stdio 代理的两个源码文件没有打入已装 ASAR，所以它只作为源码路径与进程重启补充，完整树会多一个代理进程。HTTP 重连是换发项目令牌后以原游标续读；stdio 重连是结束并重新启动代理进程。

原始数据含逐行输入/WS 收到时间戳、WS/MCP 序列、布局 DOM 观察、逐 PID 私有内存与累计 CPU、文本持久化和 raw 计数，以及正式组各轮前后整机噪声。没有令牌、真实串口日志或凭据。`summarize` 对 3 轮完整性、每场景严格顺序/无丢失重复、末行布局节点出现、归档 8300 条精确序列、8313 条（含模拟输出）已写计数、raw 664000 字节无损做断言；durable 只按真实检查点保留，不强行 flush 或假设已追平。错误会写入 `round-N.json.errors`；必须以汇总断言退出码判断成功。

测点：WS 延迟是额外观察连接收到，MCP RTT 是工具调用往返，DOM 延迟是 MutationObserver 检出有非零布局高度的叶节点（可能含 overscan），不证明前端收到时间、viewport 裁剪后的可见性、合成或实际屏幕像素。吞吐从最后一行 WS 时间减第一行注入时间计算；raw 的旧 `throughputBytesPerSecond` 字段是 feed 完成观测值，报告和汇总使用 `receiverThroughputBytesPerSecond`/逐行时间重算。P50/P95 用 nearest rank；n=1 的 MCP 突发窗口没有可靠尾延迟意义。CPU 为阶段均值、100% 代表一个逻辑核，未计已退出短命子进程的累计 CPU；内存为阶段末 private bytes，非 RSS/峰值。候选比较须冻结同一前端、原始采集、持久化、引擎和 MCP 传输，并保留 Runtime/完整树两列。
