# 定点复核：v1.3 Debug 只读观测 B1/N1 整改（item 130）

- 角色：本项独立评审员（不采信作者报告；只提交评审报告，不改产品代码）。
- 被审 HEAD：`d11a44eadbb446f9c5d36e293e70f0bdf57bc5f1`；实现提交 `ba501765265cb82954f020cd9f78dce5fc85df9f`；复审 diff：`c4908bc..d11a44e`。
- 基线：上一轮评审 `c4908bc`（结论 🔴，B1：窗口只读通道只有调试元数据，已有快照正文/源码/变量/寄存器全部显示「未采集/未提供」；N1–N7 非阻塞）。
- 结论：**🟢 B1 已关闭，未发现整改引入的回归**。B1 剩余不可得项（位域定义、DWARF 行号/上下文）是 Host 数据契约确实没有的内容，窗口如实标缺口、不伪造；N1 有界列表已落地，但仍有非阻塞残余（见 §3）。
- 本次边界：未接真机、未跑真实 OpenOCD、未打开真实串口/SSH；未合 main、未打包/安装；未改产品代码。

## 1. 结论与 B1 关闭依据

### 1.1 Host 新投影是 shell-only 只读

- 新增 `appendOperation()`（`host/debug-tool-service.js:949`）、`operationsFor()`（`:5399`）、`feedbackFor()`（`:5367`）只读 `sessions/closedSessions/snapshots/experiments` 的内存副本；`snapshotExcerpt` 由 `excerptOfSnapshot()`（`:5072`）从**已保存**的 `variables/tasks/capture.registers/capture.memory/capture.stack` 重解码，`experimentExcerpt` 由 `excerptOfExperiment()`（`:4982`）从已有实验读取。diff 中没有 `command()`/`dispatchDebug`/spawn/写文件/新计时器。
- 只经既有壳路径进入窗口：`debugOperationsOf()` 与 `recentProjectionOf()`（`host/device-actions.js:384,410`）只被 `runDevicesStateForShell()` 使用；`devices.state` 仍是 `driver-catalog.js` 中 `action: null, entries: ['shell']` 的只读入口，不在公开 41 动作/MCP 工具面。`debugExcerptOf()` 只做顶层校验/冻结，不补读。
- 窗口侧仍零 `debug.*`：`client-src/`/`client.js` 中只有 `action ===/!== 'debug.session.close'` 的只读判定与注释；无新增按钮、菜单、快捷键、context/source-line/history-retry/attach/start/retry/proxy 入口。独立 Electron S1/S3 场景窗口调用并集仍只有 `ssh.guard.get, ports.list, sessions.list, ssh.profiles.list, devices.list, devices.state, sessions.activate`，`debug.* = 0`。

### 1.2 窗口实际渲染内容（B1 核心）

我用**不同夹具值**做了独立探针：PC `0x42020010`、PS `0x00060abc`、A1 `0x3fcdb240`、符号 `sensor_loop`（ELF 0x42020000，size 0x80）、变量 `sensor_value`（0x3fcdb240）。结果：

- MCP `debug.inspect.read`：pc/ps/a1 = `0x42020010/0x00060abc/0x3fcdb240`，变量 = `0x3fcdb240`；
- 窗口投影 `snapshotExcerpt`：寄存器/变量同上，`source.pc=0x42020010`、`source.symbol.name=sensor_loop`、`symbol.containsPc=true`、`line.available=false` (`no-line-table`)；
- UI DOM（`renderPaneDebugRecords` 渲染树）：寄存器/变量/PC/符号同值，行号 `data-dsh-scene-source-line=not-captured`，变量/寄存器 gap 节点均不存在，快照状态 `available`；
- 关闭后 `refresh({force:true})`：旧 capture 记录仍可见，`snapshotExcerpt.available=true`，DOM 寄存器 PC `0x42020010`、变量 `0x3fcdb240`，无对应 gap；
- 快照 TTL 过期后：操作仍在列表，`snapshotState=expired`、摘要 `available=false/state=expired`，不继续吐旧值。

独立重跑作者证据脚本 `node test/v13-readonly-crosscheck.mjs`，输出与提交的 `operation-crosscheck.json` **逐字节相同**（`cmp` 通过）：同一 `snap-1` 的 pc/ps/a1、变量 `rx_count`、PC/符号、行号缺口、关闭后旧现场、过期后撤回均一致；UI 记录保留 `op-cross-open/op-cross-cap/op-cross-close` 三条。

### 1.3 S3 结束后仍能看到正文，且无新增请求

- 提交证据 `s3-old-scene.json` / `scenario-results.json` / `shots-report.json` 与独立 Electron 复跑一致：S3 结束后记录 2 条，旧 capture 展开可见 PC `0x42015a2b` + `app_main`、寄存器 pc/ps/a1、变量 `rx_count=0x2a`/`tx_dropped=0x00000000`、内存切片、停止原因 `captured`、完整性/一致性、恢复 `resumed`；变量/寄存器 gap 不存在，仅位域仍标「未提供」。
- 我独立跑 `V13-S3-AFTER-END` 与 `V13-S1-OLD-SCENE`：PNG 与提交证据 **SHA-256 完全相同**（S3 85138 B，`398dd529…`；S1 `a086a21b…`），均 1440×900；S3 三次 Host 调用快照均 12 条、S1 9→9，`debug.*=0`。展开/收起只改本地阅读键，不新增 Host 请求。

### 1.4 未提供项是否诚实

- 源码行号/上下文：Host 只解析 ELF 符号表，没有 DWARF/行表；`source.line.available=false`，UI 单独标「未采集」，不把行号混同为变量/寄存器缺口。
- 位域定义：Host 快照契约中没有寄存器位域定义；UI 始终单独标「未提供：Host 未提供寄存器位域定义」，不推断、不伪造；寄存器原值 pc/ps/a1 仍正常显示。**这是 Host 侧数据缺失的残余，不是窗口把已有数据藏起来**；若验收要求具名位域，需补 Host 寄存器定义来源，不能在窗口侧编造。
- 过期/淘汰/作用域不匹配/无快照/未匹配停止事件：分别返回 `expired/evicted/mismatch/missing` 与缺口文案；摘要不可用时不会显示旧十六进制值。上述路径有单测、跨查脚本和独立探针覆盖。

综上，B1 原阻塞点（已有正文全部显示「未提供」）已消除；可提供的数据已在 MCP/投影/UI 三处同值呈现，不可提供项如实标注。**B1 关闭**。

## 2. 有界性与回归

### 2.1 上限与实测

- `SHELL_OPERATION_LIMIT=16`（`host/debug-tool-service.js:158`），操作日志环形截断（`:973`）；`SNAPSHOT_EXCERPT_LIMITS`（`:159`）：寄存器 24、变量 8、任务 2、内存 2 块×64B（总 128B）、栈 8 字、缺失 16、异常/无效样本各 3、字符串 96。
- 每次响应快照摘要总预算 16 KiB（`:5414-5427`）；超预算旧条目只留元数据并 `excerptOmitted=true`。
- 独立 20 次 capture 探针：窗口只回 16 条，最新 `op-bounds-cap-20`、最旧 `op-bounds-cap-05`；16 条摘要总 `sizeBytes=14757`（≤16384），8 条带摘要、8 条被预算省略；`devices.state.recent` 响应 JSON 约 46 KB（含元数据与省略条目，仍有界）。模型侧补回 16 条记录，重开/force 后旧 capture 摘要不丢。
- 12KB 守卫未动：`node scripts/debug-five/budget.mjs` = **12286 B / 12288 B**，余 2 B，与整改前一致；`host/mcp-face.js`/工具描述/schema 未改。
- 未新增常驻扫描、第二套日志、调试进程或计时器：diff 无 `setInterval/setTimeout/appendFile/writeFile/spawn` 新增；投影只在既有 `devices.state` 读取时计算。

### 2.2 回归抽查

- 定向：10/10；T1 窗口/模型/五工具 93/93；T2 串口/SSH 82/82；T3 架构/守卫/契约 122/122；变异 6/6（全部捕获，源码 SHA 逐字节还原）；编码 5 pass/1 fail（仍是既有两个 `budget.mjs` 的 `i/none`）；全量 2024 tests / 2006 pass / 8 fail / 10 skipped，8 红与基线**同名同集合**（`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1、`encoding` 1）。
- 场景调用数逐条与整改前相同：S1-IDLE 12；S1-OLD-SCENE 9→9；S2 25；S3-AFTER-END 12→12→12；S3-NEW-EVENT 13；S4 三个各 7；8 个场景 `debug.*` 全 0，8 张截图均 1440×900，`SHA256SUMS` 20/20 OK。展开/收起仍零 Host 请求；串口发送、SSH 输入/仲裁、设备管理、烧录路径无 diff，T2/全量回归通过。
- 测试没有被削弱：`test/v13-readonly-observation.test.mjs` 仅新增断言（摘要值、gap 消失、S3 关闭后旧现场、操作列表补回），原「无伪造十六进制值/无变量名/无人工按钮」断言仍在；S3 剧本 expect 文案增强而非放宽；变异脚本仅缩进调整，6/6 仍捕获。

## 3. N1 结论（含残余）

**有界反馈列表本身已按原口径落地**：Host 保留最近 16 次操作（含 open/capture/close 与无 operationId 的稳定键），`devices.state.recent.debugOperations` 只读投影给窗口；窗口按 operationId/operationKey 合并，`#rememberRecord` 合并摘要并保留已缓存现场；`operationsFor` 也覆盖已关闭会话，所以重开面板/S3 结束后仍可回看。跨查证据中 UI 记录为 `op-cross-open/op-cross-cap/op-cross-close`，关闭后 capture 摘要仍 `available`。

**残余（非阻塞）**：

1. **发现节奏仍受 `refresh` 跳读影响**：`client-src/model/device-status-model.js:786` 仍为 `if (!force && !changed && !active) continue;`。设备从未有过调试反馈且端点/轴签名未变时，非 force 刷新不会读 `devices.state`，新操作要等 force/签名变化才出现；关闭后 `paneDebugActiveOf(close)=false`，后续会话也可能落入同样情况。独立 fake RPC 探针复现：state 读取次数 `first=1, second=1, force=2`，第二次 records `[]`，force 后出现 `op-quick`。原 N1 即为非阻塞，本整改没有把该跳读改坏，但也没有完全消除“快速操作在发现前不可见”的窗口；重开模型（签名表为空）会读一次 state，可恢复。
2. **单记录环形上限会静默丢旧操作**：`appendOperation()` 只保留 16 条（`:973`），`operationsFor()` 的 `total` 取自截断后的日志，单会话超过 16 次操作时 `truncated` 仍可能是 false；壳投影 `debugOperationsOf()` 又只返回 `operations/truncated/limit`，丢掉 `total`。不影响有界性，但窗口无法区分“恰好 16 条”和“被截到 16 条”。
3. **集合级截断标签不全**：UI 显示单变量「仅前 8 字节」、内存/栈截断，但不显示 `variables.truncated`/`registers.truncated`/`tasks.total`/`missingTotal`；有界摘要可能看起来像完整集合。
4. **预算省略的缺口文案不精确**：`excerptOmitted` 条目在 UI 走通用「Host 未返回该快照摘要（旧 Host 或非 capture 操作）」文案，未说明是 16 KiB 预算省略；不伪造值，但原因不够准确。

N1 结论：**有界列表已关闭原问题的主要部分；上述为记录在案的非阻塞残余，不构成 B1 阻塞或整改回归**。

## 4. 非阻塞/风险

- 位域定义缺失（Host 契约）与 DWARF 行号/上下文缺失：窗口只能如实标缺口；若验收要求具名位域/源码行，需要 Host 侧新增定义来源，当前不应由窗口猜测。
- 16 KiB 预算只累加 `snapshotExcerpt.sizeBytes`，不累加 `experimentExcerpt.sizeBytes`；实验摘要字段均有硬上限（固定条件字段、样本 3 条、字符串 96），仍属有界，但总响应可能超过 16 KiB（实测 16 条 capture 约 46 KB）。
- 活跃调试时每次 2s `devices.state` 会重解码最多 16 份摘要；有界但可能增加 Host CPU/延迟，本次未做性能实验，不能宣称无成本。
- `staleRun` 已在 Host 摘要中返回，但快照区未单独渲染；记录时间/旧 operationId 仍能让用户看出这是历史现场。`nearestSymbolOf` 对 size=0 符号给出 `containsPc=null`，UI 不会标「仅最近符号」；属边缘精度问题。
- `s3-old-scene.json` 没有入库生成器（原 N5 同类问题），是作者整理证据；我用真 Electron 复跑得到相同 PNG SHA 和相同 DOM 值，但其 `rx_count=0x2a` 是剧本值，跨查脚本的 `0x3fcdb1a0` 是假 OpenOCD 地址派生值，两者都不能当作真实硬件值。
- 全量 8 红为既有环境/基线问题（已装 Electron 45.7.0 vs 固定 44.12.2 等），不能据此认为本整改引入失败；但也不能把全量结果说成全绿。

## 5. 已执行核对

- `node --test --test-isolation=none test/v13-readonly-observation.test.mjs` → 10/10。
- T1 `v13-readonly-observation + device-status-ui + debug-five-rework-r2 + client` → 93/93。
- T2 串口/SSH 8 文件 → 82/82。
- T3 `architecture + architecture-guard-mutations + client-src-isolation + client-src-drift + mcp-face + driver-contract` → 122/122。
- `node scripts/v1.3-readonly-observation/mutations.mjs` → 6/6 caught，restore all byte-identical。
- `node --test --test-isolation=none test/encoding.test.mjs`（带 `GIT_DIR/GIT_WORK_TREE`）→ 5 pass / 1 fail，失败仍是两个既有 `budget.mjs` 的 `i/none`。
- `node scripts/debug-five/budget.mjs` → 12286/12288 B。
- 全量 `node --test --test-isolation=none "test/*.test.mjs"` → 2024 / 2006 pass / 8 fail / 10 skipped / exit 1；8 红与 `d11a44e` 提交的 `full-test.txt` 同名同集合。
- `node test/v13-readonly-crosscheck.mjs` → 输出与 `operation-crosscheck.json` 逐字节一致。
- **独立内容探针**（评审临时脚本，不入库）：自定义 PC/PS/A1/符号/变量，验证 MCP inspect、窗口摘要、UI DOM 三处同值；关闭后旧 capture 仍有值；行号单独 `not-captured`；TTL 过期后撤回正文。
- **独立 N1/有界探针**：20 次 capture 后窗口 16 条、摘要 14757 B、8 条省略；模型补回 16 条。
- **独立 N1 跳读探针**：state 读取 1→1→2（force），非 force 第二次 records 空，force 后出现新操作（残余证据）。
- **独立 Electron 复跑**：`V13-S3-AFTER-END`、`V13-S1-OLD-SCENE` PNG 与证据 SHA 相同（S3 `398dd529…`，S1 `a086a21b…`），1440×900；S3 hostCalls 12/12/12，S1 9/9，`debug.*=0`，DOM 值同证据。
- `sha256sum -c deliverables/evidence/v13-readonly/SHA256SUMS` → 20/20 OK；8 张截图均 1440×900。
- grep/diff 核对：client-src/client.js 无 `debug.*` 调用与新增发起入口；host 改动无命令/写文件/新计时器；场景调用数逐条与 `c4908bc` 相同；测试断言只增不减。

## 6. 未核对/无法核对

- 未接真机/真实 OpenOCD/真实串口/SSH；所有“真 Host”路径均为假 OpenOCD 子进程 + 合成 ELF，Electron 场景为剧本 Host；不能把模拟值当硬件事实。
- 未做真实生产 Host + 真实 MCP 客户端 + 真 Electron 运行期的端到端联调；跨查脚本使用真 `debugTools` + MCP 令牌，但适配器是夹具。
- 未做投影耗时的性能实验、长时间/多设备并发压测或 race 压测；“有界”不等于“零成本”。
- 位域定义、DWARF 行号/源码上下文在 Host 契约中不存在，无法验证具名位域或源码行；只能确认窗口如实标注、不伪造。
- `s3-old-scene.json` 无生成器（手工整理证据），我以独立 Electron 复跑核对 PNG/探针，但未逐字段证明作者整理过程无人工拼接。
- 窗口级 close/Host shutdown 的端到端未在本轮重做（原 N7）；全量 8 红为既有环境/基线，不是本轮整改新增。

## 7. 提交与边界

- 只写本评审报告，不改产品代码；临时探针/截图均放在未跟踪目录并在提交前删除。
- 未接设备、未跑真实 OpenOCD/串口/SSH、未合 main、未打包/安装、未 push。
- 被审 HEAD：`d11a44eadbb446f9c5d36e293e70f0bdf57bc5f1`；实现提交：`ba501765265cb82954f020cd9f78dce5fc85df9f`；评审报告提交见本轮 git 提交（仅本文件）。
