# U-长期架构 v1.0 现状映射与差异表（批次 0）

- **文档性质**：批次 0「架构落位」交付物。只整理文档与映射，不改业务代码/测试。
- **上位设计**：[`docs/architecture/明窗长期架构设计-v1.0.md`](../docs/architecture/明窗长期架构设计-v1.0.md)（v1.0，2026-12-17，嵌入式专家）。
- **执行基线**：main `f73887b747e5aae62cb8498524949414d7081fb9`（`f73887b`，merge: 真实环境验证记录 item 88）。
- **历史输入**：[`deliverables/调试场景-MVP设计.md`](调试场景-MVP设计.md)（item 90，2026-12-17 owner 决定暂停评审、暂不执行；本批次不修改、不整篇覆盖、不删除）。
- **本批次分支**：`arch-v1-batch0`（从 main `f73887b` 切出）。
- **返工说明**：本文件为批次 0 返工版（同分支追加提交），按独立评审 `review-arch-v1-batch0` @ `038764c` 的 B1/N1–N10 修订；B1 落点见 §3 #20、§5 C13、§6 R16、§8 U16、§9.2 批次 1–5 与 §10 检查单。

---

## 0. 结论摘要

1. **原件已按字节入仓**：`docs/architecture/明窗长期架构设计-v1.0.md` 为 146 行、SHA256 `5b86a38e6e7a717c53545221871a01e760e8d56c923653652a7125862706f1ff`，与上游附件逐字节一致（`sha256sum` + `cmp` 核对）；同目录 `README.md` 只记录来源、版本、SHA 与执行负责人，原件一字未改。
2. **现状可以直接支撑的**：串口/SSH 会话、日志落盘、事件面、动作面、MCP 工具面、项目作用域、审计、烧录窗口、终端输入仲裁都已有可复核实现与测试；41 个动作 / 15 个事件 / 12 个工具是冻结契约，守卫在 `test/architecture.test.mjs`、`test/mcp-face.test.mjs`。
3. **现状与上位约束差距最大的**：Host 侧没有 Device / Endpoint / Run / Action 对象；没有独立状态轴；没有资源仲裁与租约（除 SSH 终端输入与烧录窗口）；没有计划/一次性 token 的通用控制路径；凭据边界仍允许 MCP 传 `keyPath`，且 `serial_raw_read` 的 `mode:"file"` 会向 MCP 返回宿主绝对路径；MCP 12 KB 预算与调试草案的 16 KB 提议存在明确冲突。
4. **批次 0 的处置口径**：按上位设计 §6/§7.6，**MCP 预算默认不放宽**（12 KB 守卫保留，16 KB 提议不采纳为默认）；调试草案保留为历史专项输入，逐条给出沿用/修改/延后结论；任何实机结论一律标「未验证」，不写成已通过。
5. **进入批次 1 的条件**：本文件与原件入仓、旧接口和测试基线已记录、关键矛盾已处置、独立评审无阻断。截至本文件落盘，独立评审尚未进行；批次 0 的退出结论以评审结果为准。
6. **前端观测定位（B1 返工）**：一板一页摘要卡、动作级进度/等待原因、验证/异常、未接入/未验证显示规则已落到 §3 #20、§5 C13、§6 R16、§8 U16、§9.2 批次 1–5 与 §10 检查单；该定位是产品核心验收项，不是可选项。

---

## 1. 版本登记

| 项 | 值 |
|---|---|
| 上位设计版本 | v1.0 |
| 上位设计日期 | 2026-12-17 |
| 来源 | 嵌入式专家（架构负责人）出具，执行负责人刘照鑫 |
| 适用项目 | dsh-io-workbench（Skylight / 明窗） |
| 原件入仓路径 | `docs/architecture/明窗长期架构设计-v1.0.md` |
| 原件 SHA256 | `5b86a38e6e7a717c53545221871a01e760e8d56c923653652a7125862706f1ff` |
| 原件行数 | 146 |
| 核对方式 | 复制后 `sha256sum` 与 `cmp` 均与上游附件一致；README 记录同值 |
| 行尾说明 | 上游附件含 UTF-8 BOM 与 2 处 CRLF（其余 144 处 LF）；工作副本逐字节一致（SHA 如上）。仓库 `.gitattributes` 的 `*.md text eol=lf` 会把 Git 索引中的副本规范为纯 LF（索引 blob SHA256 `f487bee9...168ad5`），这是 `test/encoding.test.mjs` 的守卫要求；核验原件以工作副本/上游附件为准 |
| 当前 main | `f73887b747e5aae62cb8498524949414d7081fb9` |
| 本批次分支 | `arch-v1-batch0`（merge-base 应为 `f73887b`） |
| 本批次执行负责人 | 架构执行工程师（Orca 派工 `task_9a5e2666448c`；批次 0 返工 `task_f5958c61ee45`） |
| 本批次范围 | 只新增/修改文档：原件、README、本差异表（含 §9 执行任务拆分草案） |
| 逐字节验收口径（N10） | 接受“工作副本逐字节一致 + Git 索引按仓库 `*.md text eol=lf` 规范化”；不改 `.gitattributes`（会与 `test/encoding.test.mjs` 冲突）；核验原件以工作副本/上游附件为准，索引 blob SHA 见行尾说明 |
| 历史草案状态 | `deliverables/调试场景-MVP设计.md` 保持暂停（item 90），本批次未改动 |

**版本登记结论**：上位设计 v1.0 是本项目后续执行的最高约束；与草案冲突时以 v1.0 为准，草案中被上位设计覆盖的内容按 §4 的专项差异表处理。原件不可改，修订须另存新版本并重新登记。

---

## 2. 现状基线与旧接口记录

### 2.1 契约计数（main `f73887b`，可复核）

| 契约 | 现状 | 唯一来源 | 守卫/测试 |
|---|---|---|---|
| 协议版本 | `PROTOCOL_VERSION = 2` | `host/protocol.js:21` | `test/host-contract.test.mjs` |
| 动作面 | **41** 个动作 = A3 + B6 + C7 + D8 + E6 + F11 | `host/protocol.js:74` `ACTION_NAMES`；`:120` `ACTION_LIST`；`host/actions.js:705` `BOUND`、`:719` `ACTION_PARAMS` | `test/architecture.test.mjs:824`「41 个动作 / 15 个事件」、G4 守卫 |
| 事件面 | **15** 个事件 + 全局 `seq`；重放环 4096 条 / 15 分钟；单帧 ≤256 KiB；首帧 `sessions.reset` | `host/protocol.js:127` `EVENT_NAMES`、`:63-67`；`host/host-events.js` | `test/host-events.test.mjs`（`seq`、reset、replay、ring、boundary） |
| MCP 工具面 | **12** 个工具；`MCP_SERVER_VERSION = 0.3.0` | `host/mcp-face.js:52` `TOOL_NAMES`、`:104` `TOOLS`、`:327` `TOOL_ACTIONS` | `test/mcp-face.test.mjs:84`「exactly 12 names in v3 order」 |
| MCP 描述预算 | 每条描述 ≤1200 字符；`JSON.stringify(TOOLS)` ≤ **12 KB** | `test/mcp-face.test.mjs:423-437` | 同一测试；实测基线见草案 §2.4（11,791 字节、最长 887 字符） |
| HTTP 端点 | `/health`、`/rpc`、`/events`、`/mcp`、`/client/register`；只监听 `127.0.0.1` 临时端口 | `host/protocol.js:35` `ENDPOINTS`、`:44-45`；`host/host-server.js:627-630` | `test/host-rpc.test.mjs`、`test/host-contract.test.mjs` |
| 会话种类 | `serial`、`ssh-terminal` 两种 | `host/session-registry.js:16` `SESSION_KINDS` | `test/session-registry-unit.test.mjs` |
| 公开状态 | 5 个：`opening/open/closing/closed/error`；presence 4 个：`online/offline/ambiguous/suspended` | `host/session-state.js:5`、`:7` | `test/session-state.test.mjs` |

### 2.2 测试基线（main 全量）

| 项 | 值 |
|---|---|
| main 全量基线 | **1742 总 / 1725 过 / 7 红 / 10 跳过** |
| 已知 7 红 | `ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1；记录为与当次改动无关 |
| 基线记录出处 | `deliverables/U-Skylight安装包四次重打与替换-自测记录.md:184`（对 main 的测试记录）；任务卡同时以 1742/1725/7/10 作为批次 0 基线 |
| 基线 commit | 记录在 `ffcb238`（skylight-release-4）；`ffcb238..f73887b` 只含 docs 变更，已核对无代码/测试差异，故 1742/1725/7/10 对 `f73887b` 成立 |
| 本批次影响 | 只新增/修改文档，不改变测试数量与结果；不应出现基线漂移 |
| 本环境全量复跑（2026-12-17） | **1742 总 / 1722 过 / 10 红 / 10 跳过**（`npm test`，耗时约 292 s） |
| 复跑差异说明 | 10 红中 7 条与记录一致（`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1）；另 3 条为 `test/encoding.test.mjs` 的 `.gitattributes`/LF 检查失败，原因是本工作区 `.git` 文件指向 Windows 路径、WSL 下子进程 `git check-attr`/`git ls-files` 退出 128，属**环境差异**，与本次文档改动无关 |
| 复跑结论 | 测试总数与跳过数不变（1742 / 10），冻结契约计数无漂移；本项目只改文档，不把环境差异算作回归 |

测试文件共 153 个（`test/*.test.mjs`），结构/契约子集已在本批次复核：`node --test test/architecture.test.mjs test/mcp-face.test.mjs test/host-contract.test.mjs test/manifest.test.mjs` 为 **108 通过 / 0 失败**（2026-12-17，本工作区）。该子集不替代全量基线。

### 2.3 旧接口与数据格式（必须保留）

| 类别 | 旧接口/格式 | 位置 | 保留要求 |
|---|---|---|---|
| 串口动作 | `serial.open/write/read/snapshot/flash/wait/raw.read` | `host/protocol.js:74` `SERIAL` | 名称、参数、返回不变；新语义在 Host 内部映射 |
| SSH 动作 | `ssh.open/write/exec/snapshot/read/wait/interrupt/resize` | `host/protocol.js:74` `SSH` | 同上；`keyPath` 兼容迁移另见 §5/§7 |
| 会话/日志动作 | `sessions.*`、`logs.*`、`ssh.archive.*` | `host/protocol.js:74` | 名称与作用域查询不变 |
| 历史动作族 | `ports.list`、`ssh.profiles.*`、`ssh.guard.*`、`ssh.hostkey.changes`（`RETIRED` 族，**仍在动作表并已接线**） | `host/actions.js:686-697`、`:705` | 不删除、不改名；避免"退役"字样被误读为不可用 |
| MCP 工具 | 12 个工具与 `project` 必填、项目级令牌 | `host/mcp-face.js:52/104/327`；`mcp/proxy.mjs` | 只增不改；任何新增工具必须先过预算守卫 |
| CLI | `status/open/close/read/write/ssh-open/ssh-write/ssh-exec/tail/flash` + `host status/open/remember` | `scripts/serial-cli.mjs:46` | 命令与退出码保持不变 |
| 桌面壳 | Electron 发现/拉起主机、会话列表、终端/日志/历史/设备管理/设置 | `shell/main.mjs`；`client-src/ui/*`；`docs/DETAIL.md` | 不因新增设备页/调试页破坏现有会话视图 |
| 文本日志 | `lines.ndjson` 每行 `{"t":ms,"s":"<kind>","x":"...\n"}`，`s` 只取 `rx` / `tx` / `flash` / `sys`；`meta.json`；`.writing` 租约；gzip 索引 | `host/log-archive.js:52-53`、`:1406` | 冻结格式；不得新增 `s` 枚举值 |
| 原始字节 | `raw.bin`、`raw.index.ndjson`（`{t,o,f,l}`）、`raw.meta.json`；会话上限 256 MiB | `host/raw-log.js:30`、`:1-30` | 冻结格式；分页按文件偏移 |
| 保留/容量 | 保留 3 天、每项目 2 GiB；raw 每会话 256 MiB；fsync 1 s；写队列 256 KiB 高水位 | `host/log-archive.js:56/69/126`（fsync 在 `:69`；队列水位另见 `:94-99`）；`host/raw-log.js:30` | 不改默认值；如需调整须按容量治理评审 |
| 审计 | `host-audit.json` 环形 2000 条；字段 12 个；`details` 白名单 | `host/host-audit.js:31/53/101` | 新增字段只能加白名单，不得记内容/路径/令牌 |
| 项目作用域 | `projectKey` 逐字比较；`uncategorized` 仅非 MCP 默认；MCP 必须显式项目 + 项目级令牌 | `host/project-scope.js`；`host/actions.js:1953`（dispatch；⑤b 在 `:1991`）；`mcp/proxy.mjs` | 新 Device/Run/Debug 面必须走同一作用域漏斗 |
| 烧录 | `serial.flash`（ESP32/esptool，单飞 + `withFlashSuspended`；无审批） | `host/flash-tool.js`；`host/serial-service.js:1534` | 保留；STM32 Flash 另立受控路径（批次 4） |
| 主机生命周期 | 发现文件 `{v,pid,url,token}`，`startedAt`/`protocol`/`lock` 可选（`app/announce.mjs:215` 的读取形状）；管道互斥、S3/S4 关停预算 | `app/main.mjs`；`app/announce.mjs`；`app/lock.mjs` | 不改发现/锁协议；新增服务纳入关停顺序 |

### 2.4 现有守卫（防止"第二套真相"）

- 依赖方向/层：`test/architecture.test.mjs` 的 `LAYERS` 与 `SHARED_KERNEL`（`docs/ARCHITECTURE.md:99-112`）。
- G1 壳隔离、G2 代理隔离、G3 单一组合根、G4 名字唯一来源：`test/architecture-guards.mjs`；G4 要求动作名只来自 `host/protocol.js`。
- MCP 预算：`test/mcp-face.test.mjs:423`（单条 ≤1200 字符、JSON ≤12 KB）。
- 共享块漂移：`test/esp-log-drift.test.mjs`；生成区隔离：`test/client-src-isolation.test.mjs`。
- 作用域：`test/project-isolation.test.mjs`、`test/session-rpc-scope.test.mjs`、`test/scope-level.test.mjs`。
- 审计脱敏：`test/host-audit.test.mjs:223/309/390`。

---

## 3. 现状映射表（按上位设计 §9）

> 列定义来自上位 §9：「现有模块 → 上位约束（章节）→ 现状差异 → 执行任务（批次/前置）→ 验收证据」。
> 批次编号采用上位 §8 的 0–6；「前置」指进入该任务前必须满足的能力或评审。凡未执行/未实现的验收证据，一律写「未验证/待建」，不写成已通过。

| # | 现有模块 | 上位约束（章节） | 现状差异 | 执行任务（批次/前置） | 验收证据 |
|---|---|---|---|---|---|
| 1 | **设备目录/身份**：`host/port-catalog.js`（`stableId = pnpId ?? serialNumber ?? path`，`:78`）；`client-src/model/serial-log-device-store.js`（设备记录）；`host/ssh-profile-store.js`（SSH 档案） | §2 责任模块「设备目录」（身份证据/绑定版本/能力/在线状态，禁止用 COM 号代替身份）；§3 Device/Endpoint；§7.4；§8 批次 1 | 无 Host 侧 Device 对象、无 `deviceId`/`identityEvidence`/绑定状态；`stableId` 是端口级身份，不是板卡身份；设备记录在客户端，Host 不拥有"板卡真相"；无 `generation` | 批次 1：建立最小 Device/Endpoint 模型（Host 内部），把 `stableId` 降级为 endpoint 证据；批次 2：重连再识别、绑定复核（前置：批次 1 设备模型 + 批次 0 评审通过） | 现有：`test/port-catalog.test.mjs:85`「uses pnpId, then serialNumber, then path as the stable identity」、`test/serial-log-device-dedupe.test.mjs`；新模型与绑定状态测试**待建/未验证** |
| 2 | **Session**：`host/session-registry.js:16`（`serial`/`ssh-terminal`）；`host/serial-session.js`；`host/ssh-terminal-session.js`；`host/session-state.js` 5 个公开状态；`host/serial-service.js:181-182/537-538`（id 工厂、`agent`/`openedBy` 投影） | §2「会话与仲裁」（物理句柄、占用者、租约、冲突集合；禁止因客户端超时宣布空闲）；§3 Session（sessionId/endpointId/generation/owner/state） | Session 是连接生命周期，支持多观察者；但无 `endpointId`/`generation`；无当前租约 owner/占用者，仅有静态 `openedBy`/`agent` 归属；会话 id 计数随进程重启从 1 重新开始；写入仲裁只有 SSH 输入与烧录窗口 | 批次 1：Session 增加 endpoint 引用与 generation、openedBy/owner 投影；批次 2：占用者/租约/冲突集合（前置：Device/Endpoint 模型） | `test/session-registry-unit.test.mjs`（kind 不匹配读作 absent、scope 必填）；`test/session-state.test.mjs`；`test/host-events.test.mjs`；新字段**待建** |
| 3 | **Endpoint**：串口 `path` + `stableId`；SSH `host:port` + `profileId` | §3 Endpoint（endpointId/kind/locator/generation/binding；重新枚举递增 generation，旧绑定复核） | 无 Endpoint 对象、无 generation；间歇设备换 COM 时更新 `session.path`，但没有"旧绑定失效/旧令牌作废"的显式代次；SSH profile 是配置而非 endpoint | 批次 1：最小 Endpoint（locator/kind/generation/binding）；批次 2：重连递增 generation、旧计划/旧控制令牌失效（前置：批次 1） | `test/intermittent-session.test.mjs`、`test/intermittent-device.test.mjs` 覆盖换口/等待；generation 语义**未实现/未验证** |
| 4 | **Firmware**：`host/flash-tool.js`（plan 计算 `sha256`，`:344-355`、`:378-390`）；`host/flash-parameters.js` | §3 Firmware（artifactId/digest/buildId/verification；候选/最近部署/当前实测三态）；§3 固件归属 | 只有一次性的 flash plan（路径/大小/SHA-256/offset/chip/命令），无 artifactId/buildId/verification 状态；无"候选 vs 最近部署 vs 当前实测"；仅 ESP32 raw `.bin`，无 STM32 ELF/读回校验 | 批次 1：固件可信度作为状态轴先留空/unknown；批次 4：受控 STM32 烧录 + 版本校验（前置：批次 2 身份/计划、批次 3 证据）；调试草案的 `symbols.sha256` 仅作钩子 | `test/flash-tool.test.mjs:102`「plan: hashes firmware, returns preview, and does not run a process」；`test/flash-tool.test.mjs:229`「flash: executes directly without approval…」；三态与 STM32 **未验证** |
| 5 | **Run**：无独立对象；`host/serial-service.js` 的会话生命周期 + `host/log-persister.js` 的会话归档 | §3 Run（runId/deviceRefs/firmwareRefs/startedAt/outcome；可跨会话；bootEpoch）；§8 批次 1/3/4 | 会话即连接，日志按 sessionId 归档；无 runId、无跨会话运行、无 bootEpoch、无 outcome 汇总；一次"诊断/测试"只能靠人工把多个 session 拼起来 | 批次 1：最小运行记录（runId 绑定 device/endpoint/串口采集）；批次 3：故障复盘 run；批次 4：回归 run（前置：批次 1 身份/证据） | 现有无对应测试；`test/log-persist.test.mjs` 只覆盖会话归档。Run **待建/未验证** |
| 6 | **Action**：`host/actions.js`（41 动作登记表、`:1921` 分派器、`:1953` 顺序：令牌→client→动作→参数→authorize→mcp 收紧→handler）；`host/operation-result.js` | §3 Action（actionId/requestId/actor/impact/resources/deadline/result）；§4 控制路径（计划→校验→取资源→锁内重验→记录开始→受限驱动→观察→释放→终态） | 动作是同步请求-响应；无 actionId/requestId、影响范围、资源集合、deadline、进度与终态记录；除 `serial.flash` 外无计划；无通用幂等/终态机制 | 批次 2：Action 信封（actionId/requestId/actor/impact/resources/deadline/idempotency/phase/progress/waitingReason）先在 Host 内部；批次 4：烧录接入计划/token（前置：批次 1 身份、批次 2 仲裁） | `test/host-rpc.test.mjs`、`test/host-contract.test.mjs`；Action 对象**未实现/未验证** |
| 7 | **Event / Artifact**：`host/host-events.js`（15 事件、`seq`、4096/15 min、256 KiB）；`host/log-archive.js`（`lines.ndjson`/`meta.json`/gzip 索引）；`host/raw-log.js`（`raw.bin`/索引/meta、gaps） | §3 Event/Artifact（source/sequence/clock/runId/ref/integrity；事件引用日志区间、快照或波形；索引可重建）；§5 | 事件有 type/seq/at/data，但没有 runId/artifact ref/integrity；日志/raw 有文件偏移与 gaps，但没有"事件→证据片段"的引用、没有每段摘要；`serial_read.events` 有 `hostTime`/`clock:"host"`，但没有源端计数/时钟域/启动代次 | 批次 3：Event→Artifact 引用、摘要/完整性、索引重建；批次 5：波形/5 MSps 分段仅作证据后端与外部时序验收，不交付波形工作台/复杂图表/动态仪表盘（前置：批次 1 证据、批次 2 调试会话） | `test/host-events.test.mjs`（seq/reset/replay/ring/boundary）、`test/log-persist.test.mjs:247`（冻结格式/fsync）、`test/raw-bytes.test.mjs:451/582`（raw 格式/分页）；runId/ref/integrity **待建/未验证** |
| 8 | **资源仲裁与租约**：`host/terminal-input-arbiter.js:23-26`（人类优先、agent 租约 15 min、队列 30 s、上限 32）；`host/serial-service.js:1534` `withFlashSuspended`；`host/flash-tool.js:742` 单飞 | §2「会话与仲裁」；§4 操作表（探针/目标/Flash/供电独占）；§7.4 探针独占 | SSH 输入仲裁与烧录挂起已存在；但没有 project 级"设备操作锁"、没有探针占用表、没有目标/端点租约；同一 COM 的第二次打开依赖操作系统报错；`serial.flash` 与调试 R2/R3 的冲突尚无共享锁 | 批次 2：project 级设备操作锁 + 探针占用表 + 会话/端点占用者；批次 4：`serial.flash` 接入同一把锁（前置：批次 1 Device/Endpoint） | `test/terminal-input-arbiter.test.mjs`；`test/flash-tool.test.mjs:229`（单飞/挂起）；跨设备锁**待建/未验证** |
| 9 | **控制路径与计划/token**：`host/actions.js:1953` 的入口顺序；`host/flash-tool.js` 的 `plan`；无通用 token | §4 控制路径与操作表；计划绑定项目/操作者/deviceId/generation/参数摘要/镜像摘要/区域/过期/一次性；§7.5 reset/load 授权 | 入口已有鉴权/参数/作用域顺序；`serial.flash` 有计划（含 SHA-256/offset/chip/命令）但 `flash` **直接执行、无审批**（`test/flash-tool.test.mjs:229`）；无一次性 confirm token、无锁内重验、无 `outcome_unknown` 终态 | 批次 2：调试 plan/token（reset/load/halt 分级）与锁内重验；批次 4：受控 STM32 烧录计划（前置：批次 2 仲裁/身份）；旧 `serial.flash` 语义保留到批次 4 再迁移 | `test/flash-tool.test.mjs:102/229`；计划/token 目前只在草案 §4.3.8/§7.2（未实现） |
| 10 | **证据与时间线/容量**：`host/log-archive.js:56/126`（3 天、2 GiB/项目）；`host/raw-log.js:30`（256 MiB/会话）；fsync/回压/`.writing`/`DroppedLineLedger`；`host/serial-event.js` | §5 证据路径与实时性预算（原始分段、事件引用、容量/告警/保留、审计不可持久化时拒绝高影响操作）；时间线保留主机单调/墙钟/源端计数/时钟域/启动代次/序号/误差 | 已有逐会话行日志、raw、保留期、容量上限、丢失计数、回压与 fsync；缺跨设备时间线、时钟域/漂移/误差区间、事件到证据的索引、导出包；5 MSps/10 MB/s/600 MB/min/200 ns 未做真实测量 | 批次 3：多源时间线、缺口/误差、索引/导出；批次 5：真实采样与外部时序（前置：批次 1 证据、批次 2 调试） | `test/log-persist.test.mjs`（格式/崩溃/fsync）、`test/source-backpressure.test.mjs`、`test/dropped-ledger.test.mjs`、`test/raw-bytes.test.mjs`；时序/5 MSps **未验证** |
| 11 | **状态投影与独立状态轴**：`host/session-state.js`（5 公开状态 + presence）；`host/device-wait.js`（online/offline/ambiguous/suspended/unknown）；`host/serial-event.js` presence | §3 独立状态轴（接口在线/探针可用/目标可达/CPU 执行态/固件可信度/操作占用分别报告；每个值带 source/observedAt/有效期/不可用原因；目标未接时 CPU 必须 unknown，禁止报 halted）；§2 状态投影 | 只有"会话状态 + presence"两个轴；没有探针/目标/CPU/固件可信度/占用轴；没有 source/observedAt/有效期/不可用原因字段；设备离线时才通过 presence 表达 | 批次 1：最小独立轴（接口在线、探针存在、目标 absent/unknown、操作占用）+ `source/observedAt/validity`；批次 2：CPU 执行态、固件可信度（前置：批次 1 设备/探针目录） | `test/session-state.test.mjs`、`test/device-wait.test.mjs`、`test/serial-wait.test.mjs`；独立轴**待建/未验证** |
| 12 | **MCP/CLI/桌面契约**：`host/mcp-face.js:104/327/505`；`mcp/proxy.mjs`（项目级令牌、LRU 32、显式 project）；`scripts/serial-cli.mjs`；`shell/main.mjs`；`client-src/ui/*` | §6 对外契约与人机协作（保持串口/SSH/烧录；新增先映射 Host 内部；语义族；错误码；工具预算按仓库守卫；桌面首页/四视图）；§7.6（12 KB 默认不放宽） | MCP 12 工具、显式 project、项目令牌、12 KB 预算已实现；CLI 仍直连 `/rpc`（root token，非 MCP）；桌面有会话/终端/历史/设备管理/日志查看，但无"设备一页 + 日志/调试/时间线/历史四视图"；调试工具不存在 | 批次 0：不改 MCP；批次 1：桌面设备页/四视图设计与无设备夹具；批次 2：仅当预算实测通过才加调试工具（前置：批次 1 设备页、MCP 预算测量） | `test/mcp-face.test.mjs:84/423`；`test/mcp-proxy.test.mjs`；`test/serial-cli-*`；`test/shell-*`、`test/log-viewer*`；设备页/调试视图**未实现/未验证** |
| 13 | **凭据边界**：`host/ssh-key-store.js`（AES-256-GCM 托管密钥，公开接口不返回私钥）；`host/ssh-profile-service.js`；`host/actions.js:481` `identityFile`；`host/mcp-face.js:207/215/535-537` `keyPath → identityFile`；`serial_raw_read` 的 `mode:"file"`（`host/mcp-face.js:295-315`） | §4 凭据边界（桌面注册连接配置，Agent 仅引用 profileId；MCP 不传私钥内容/路径/解密口令；现有 keyPath 需兼容迁移与禁用路径；项目隔离/脱敏/审计覆盖 CLI/日志/导出/子进程；同账户文件读取权下隐藏参数不等于隔离，须独立账户或不可导出凭据并验证）；§6 禁止返回可任意访问主机文件的路径 | MCP `ssh_open` 仍接受 `keyPath` 并映射为 `identityFile`（宿主路径）；`ssh.open` 也接受 `identityFile`；`serial_raw_read` 的 `mode:"file"` 向调用方返回 `raw.bin`/`raw.index.ndjson`/`raw.meta.json` 的宿主绝对路径；托管密钥已加密且审计排除 `identityFile`，但"同账户可读文件"这一系统级边界未验证 | 批次 2：MCP 改为 profileId/托管密钥（`keyPath` 兼容迁移 + 禁用路径）；`mode:"file"` 对 MCP 关闭或改为 shell/CLI 显式授权；批次 2/3：独立账户/不可导出凭据验证（前置：批次 1 身份模型） | `test/ssh-key-store.test.mjs:85`（公开 API 不暴露私钥）、`test/host-audit.test.mjs:309`（passphrase/identityFile 不入审计）；`keyPath`/`mode:"file"` 的迁移**未实现**；独立账户**未验证** |
| 14 | **错误码族与兼容**：`host/operation-result.js:25` `SERVICE_ERROR_PREFIXES`（9 个前缀）、`:50` `ERROR_CODE_FAMILIES`（6 族）；`client-src/lib/error-copy.js` | §6 显式区分 `unsupported`、`target_absent`、`ambiguous`、`stale`、`busy`、`denied`、`unsafe_read`、`outcome_unknown`、`evidence_gap`；适配既有错误码并提供迁移表 | 现有 9 个前缀（`session/`、`port/`、`device/`、`ssh/`、`terminal/`、`flash/`、`tool/`、`host/`、`logs/`）、6 个族；没有上述语义族的统一映射；`device/ambiguous` 等只是局部码；无迁移表 | 批次 0：本表记录现状与映射原则；批次 1/2：在 Host 内部建立"上位语义 → 现有码"映射并加测试；不重命名旧码（前置：批次 0 评审） | `host/operation-result.js:25/50`；`test/error-copy.test.mjs`、`test/operation-result.test.mjs`；映射表**待建/未验证** |
| 15 | **批量/阶段划分**：当前无设备批次；本批次为 0 | §8 批次 0–6 与退出条件；§9 先批次 0 再批次 1；并行可做接口契约、无设备夹具、人视图设计 | 现有工程按 U 卡/专题推进，没有按"单板观察→受控调试→故障复盘→部署回归→外部验证→多设备"编排的批次；批次 0 交付物即本文件 | 批次 0：本文件 + 原件入仓；批次 1–6：见 §9 拆分草案（前置逐批标注） | 本文件 §9；批次 0 退出条件见 §10；后续批次**未开始** |
| 16 | **人视图**：`client-src/ui/cards.js`、`tree.js`、`log-view.js`、`panel.js`；`client-src/model/serial-log-history-store.js`、`serial-log-device-store.js`；`docs/DETAIL.md`「界面/当前状态」 | §6 桌面端首页以设备为单位显示在线证据/占用/最近操作/进度；详情四视图（日志/调试/时间线/历史）；控制显示影响与实际结果；可定位 Agent 依据的原始片段；调试详情展示目标状态/停止原因/源码置信度/寄存器与故障快照；源码跳转交给外部编辑器 | 现有：串口/SSH 会话卡片、终端分栏、历史、设备管理、设置、日志查看器/归档查看器；无设备主页、无运行/时间线视图、无调试面板、无源码位置/外部编辑器跳转；现有视图以 session 为中心而非 device/run；前端观测窗口的字段与验收另见 #20 | 批次 1：设备页与四视图信息架构（可与无设备夹具并行）；批次 2：只读调试面板；批次 3：时间线/导出；批次 4：控制 UI（前置：批次 1 设计评审） | `docs/DETAIL.md`；`test/shell-*.test.mjs`、`test/log-viewer*.test.mjs`、`test/client*.test.mjs`；新视图**未实现/未验证** |
| 17 | **项目隔离/作用域**：`host/project-scope.js`；`host/client-registry.js`；`host/actions.js:1953`（dispatch；⑤b 在 `:1991`）；`mcp/proxy.mjs`（显式 project、项目级令牌、LRU 32） | §4 项目隔离/输出脱敏/审计覆盖 CLI、日志、导出、子进程；§6 禁止返回任意主机路径 | 现有串口/SSH/日志/档案已按 project 作用域；MCP 强制显式 project + 项目级令牌；但 Device/Run/Debug 等新对象尚无 scope 字段；`serial_raw_read mode:"file"` 与 `keyPath` 是两条越出"仅引用"的边界 | 批次 1：Device/Endpoint/Run 全部带 projectKey/scope，查询必须带 `{scope}`；批次 2：调试会话与计划/token 绑定项目与操作者（前置：批次 1 模型） | `test/project-isolation.test.mjs`、`test/session-rpc-scope.test.mjs`、`test/scope-level.test.mjs`；新对象 scope **待建/未验证** |
| 18 | **审计**：`host/host-audit.js:31/53/101`（12 字段、2000 条、白名单）；`host/ssh-guard-audit.js` | §5 审计不可持久化时拒绝高影响操作；§6 操作审计覆盖 CLI/日志/导出/子进程；草案 §6.4 要求记录"谁、什么探针、什么目标、什么动作" | 已覆盖会话打开/关闭/改名、agent 写入、烧录、退出主机、守卫命中；`details` 白名单只有 `rule/usage/command/bytesWritten/port/reason`；无 probe/target/address/bytes/mode，无 deviceId/runId/actionId；SSH 域审计另存 `ssh-audit.json` | 批次 1：Device/Run 字段进入审计白名单；批次 2：debug 动作审计（probe/target/address/bytes/mode）；批次 4：STM32 烧录审计（前置：批次 1/2） | `test/host-audit.test.mjs`（字段/环形/脱敏/白名单）；新字段**待建/未验证** |
| 19 | **工具链（OpenOCD/探针）**：当前仓库无内置 OpenOCD、无探针目录；只有草案 §8 的本机事实记录 | §7.1（核实适配器版本、板卡配置、随包许可、路径、进程回收；保留可复现版本清单）；§8 批次 2 | 仓库无 `vendor/openocd/`、无 `resources/openocd/`；无 `probe-catalog`/`openocd-rpc` 实现；本机事实（独立 ST-Link 无目标、NUCLEO 未接、WinUSB 2.2.0.0、xpack 0.12.0-7 未随包）来自草案 §2.3/§8.1，本批次**未复核** | 批次 2：内置/校验/GPLv2 材料/路径/进程回收（前置：owner 接板授权、批次 1 设备模型）；批次 5：外部时序与供电（前置：批次 4） | 草案 §8.7/§9.4；仓库无实现，**未验证** |
| 20 | **前端观测窗口（Agent Loop）**：`client-src/ui/*`、`client-src/model/*`、`docs/DETAIL.md`；会话投影的 `agent`/`openedBy`（`host/serial-service.js:537-538`）、状态/presence（`host/session-state.js`）、日志/raw（`host/log-archive.js`/`host/raw-log.js`）、审计（`host/host-audit.js`） | §1 体验（选中一块板看见连接状态、当前操作者、固件可信度、操作进度、最近故障；Agent 观察/操作同一块板；接手者能回答四个问题）；§4（UI 与 Agent 同一 `actionId`、当前阶段、失败原因）；§6（首页以设备为单位、四视图、控制显示影响与实际结果、定位原始片段）；§9 首条纵向验收；owner/嵌入式专家补充定位（前端是产品核心、Agent Loop 人类观测窗口） | 现有 session 卡片/终端/历史/设备管理/日志查看器；已有 `agent`/`openedBy`、会话状态、presence、日志/raw、审计；缺设备/运行维度摘要、动作级 `actor`/进度/等待原因、验证结果（含未验证）、异常汇总、摘要优先/按需展开、未接入/未知标签；存在 UI 自算第二套状态的风险 | 批次 1：一板一页摘要卡 + 四视图信息架构（摘要优先/按需展开）；批次 2：动作级 `actor`/`phase`/`progress`/`waitingReason` 投影与只读调试面板；批次 3：运行历史/复盘中的验证结果与未知项摘要；批次 4：修复前后“验证通过/失败/未验证”展示（前置：批次 1 设备页、批次 2 动作投影） | 批次 1 一板一页截图/记录 + UI 与 Agent 同一 `actionId`/字段/状态逐项对照 + 无设备/实板分支；当前**未实现/未验证**；测试见 `test/shell-*.test.mjs`、`test/log-viewer*.test.mjs`、`test/serial-wait.test.mjs` |

---

## 4. 调试草案专项差异表（上位设计 §7 第 1–6 条）

**总原则**：`deliverables/调试场景-MVP设计.md`（item 90）保留为历史专项输入，状态仍为“暂停评审、暂不执行”；本批次不修改该文件。以下逐条给出**沿用 / 修改 / 延后**结论、对应草案章节、理由与测试/验收依据。草案与上位设计冲突时以上位设计为准。

| # | 上位 §7 条目 | 草案对应章节 | 结论 | 理由与落地口径 | 测试/验收依据 |
|---|---|---|---|---|---|
| 1 | 沿用板载 ST-Link、Windows 随包 OpenOCD 方向、现有 Host 分发与审计、人和 Agent 共享状态；核实适配器版本、板卡配置、随包许可材料、路径和进程回收；保留可复现工具版本清单 | §1.1、§3.1、§6.4、§8.2、§8.7、§9.1、§11.2 决策 2/3 | **沿用（方向）**；**随包与许可未验证** | 方向一致：OpenOCD 作为 Host 受管子进程、探针独占、审计进 `host-audit.json`、人类与 Agent 看同一会话。但仓库当前没有内置 OpenOCD/探针目录（映射表 #19），xpack 0.12.0-7 的校验、`extraResources`/`asarUnpack`、GPLv2 `LICENSE`/`NOTICE`/`SOURCE-OFFER`、进程回收都尚未实现或复核；版本清单需在批次 2 形成可复现文件 | 草案 P1-U1/U2、P1-L1/L2（枚举与 `debug/no-target`）；§9.4 spike 1/3/11；这些均为**实现后验收**，当前**未验证**。现有 `test/host-audit.test.mjs` 只证明审计脱敏，不证明调试审计 |
| 2 | 把 debug session 挂到设备、接口代次和运行记录上；首期只交付必要字段；探针枚举、目标连接、读取已有状态、主动读内存分别标记影响；运行中读取需单独列支持矩阵；禁用未经验证的初始化脚本及自动 GDB 接入 | §2.1、§3.1、§4.1、§4.3.2、§6.1、§6.2、§9.2、§13.6 | **修改** | 草案 §6.1 把调试会话作为 `SessionRegistry` 的独立 `debug` 种类，投影只有 `probeId/probeType/target/targetState/control`，没有 `deviceId`、`endpointId`、`generation`、`runId`；这违反上位 §7.2。保留 `debug` 种类作为承载可以，但必须：① 引用最小 Device/Endpoint/Run 对象；② open 时记录 probe 枚举/目标连接/读状态/主动读内存的 impact 分级；③ 运行中读取列支持矩阵；④ 未验证的 init/自动 GDB 一律禁用（草案已默认 `gdb_port 0`，但 `init` 副作用仍未验证） | 草案 P1-L2b/L3/L9、P2-9；`test/session-registry-unit.test.mjs` 证明 kind 隔离机制可扩展，但 debug 种类与 device/run 引用**未实现**；批次 2 新建测试 |
| 3 | 检查连接全过程是否短暂停机、复位或改变外设；连接前后均 running 不能单独证明无扰；用外部心跳连续性或等效独立证据，记录分辨率和最长可漏检间隔；缺乏证据标未验证；禁止为读寄存器暗中 halt 后再恢复 | §3.1、§3.2、§4.3.2、§7.3、§9.2、§9.4 第 2 条 | **沿用**；**未验证** | 草案已把“attach 前后状态不变”作为硬判据，并要求 `attachHalted` 如实报告、禁止隐式 halt；这与上位 §7.3 一致。但“running→running”不是充分证据，必须补外部心跳/独立观测；当前没有实机数据，因此批次 2 不得宣称"无扰 attach"，只能按未验证处理 | 草案 P1-L2b（要求 `target.state` 仍 running、LED 不中断）；§9.4 spike 2；本批次**未执行**，**未验证** |
| 4 | CPU 已停不能推断全部外设静止；故障寄存器/堆栈/反汇编按可读范围与有效标志解析；多次读取快照注明采集跨度；IDE 直连可推迟，后续必须纳入同一独占控制和审计规则 | §4.3.4、§4.3.5、§13.4、§13.6、§13.7 | **沿用 + 补充**；IDE 接入 **延后** | 草案的故障解码（CFSR/HFSR/MMFAR/BFAR/DFSR）与“地址无效就不猜”符合上位；需补：`MMARVALID/BFARVALID` 决定地址可信、快照注明多次读取跨度、CPU halted 不等于外设静止的文案。IDE loopback（§13.6）在批次 2 不交付，延后到 Phase 2.5；若做，必须复用同一独占/审计/单控制者，默认关闭 | 草案 §13.4 表、§13.7 Agent 字段；P1-L11/P1-L12、P2-11/P2-12；IDE 与故障解码真机均**未验证** |
| 5 | 对 halt/resume/reset/RAM load 逐项补充授权、失败恢复和测试；装载前核验全部可装载段、实际写入范围与入口；可能涉及 Flash/选项字节/外部存储/未知区域则拒绝 RAM 路径；STM32 Flash 独立验收；禁止任意工具命令文本直接开放给 Agent | §1.2、§4.3.8–§4.3.11、§7.1–§7.3、§9.3、§13.9 | **沿用 + 修改** | 沿用：RAM-only 校验、plan + 一次性 token、halt/resume 需 `confirm:true`+`reason`、Agent 与人类同路径、禁止任意工具命令。修改：① 计划/token 的绑定字段要按上位 §4 增加 `deviceId`/`generation`/`runId`/区域/过期/一次性，而不是只绑 `sessionId`；② 中途失联必须标 `outcome_unknown`，禁止自动重放；③ STM32 Flash 不在调试面，也不复用 ESP32 `serial.flash` 的“无审批直执行”语义，批次 4 独立验收（当前 `test/flash-tool.test.mjs:229` 证明的是旧语义）；④ CPU halted 不代表外设静止（见 #4） | 草案 P2-1/P2-2/P2-4/P2-5/P2-7/P2-8/P2-9；`test/flash-tool.test.mjs:102/229`；RAM load、STM32 Flash 真机均**未验证** |
| 6 | 对照旧草案动作表、MCP、桌面视图逐字段追踪；复核 12 KB 守卫和 16 KB 提议，默认不放宽；先按需发现、压缩重复描述，再提交有测量依据的例外 | §2.4、§4.2、§5.1、§5.3、§12.1、§13.3 | **修改（预算维持 12 KB）**；逐字段复核 **延后到批次 2 实现前** | 草案 §5.3 明确建议把 `test/mcp-face.test.mjs` 总预算从 12 KB 调到 16 KB；上位 §6 要求保持当前工具描述预算并按仓库守卫测量，§7.6 明确"默认不放宽"。因此：12 KB 守卫保留，16 KB 提议不采纳为默认；调试工具新增前必须先按需发现、压缩重复描述并给出实测（总字节/增量/典型调用/返回体积），例外须单独评审。草案的 12 动作 / 13 工具 / 41→53 也是提案，未落地；任何动作计数变更必须同步 G4 守卫与文档 | `test/mcp-face.test.mjs:423-437`（12 KB/1200 字符）；`test/architecture.test.mjs:824`（41 动作/15 事件）；草案 §5.3 的 16 KB 建议与上位 §6/§7.6 冲突，**已按上位处置** |

**补充结论（草案其他部分）**：

- **草案 §13 人视图**：字段来源全部来自 `debug.*` 动作、不新增 UI-only 数据面，这与上位 §6 一致，**沿用**。但设备页/四视图必须以 Device/Run 为入口，而不是仅以 debug session 为入口（配合 §7.2 的挂载要求）。
- **草案 R3 允许 Agent**：上位 §4 允许“授权来自人或已配置的委托策略，Agent 可在授权范围内执行”，与草案的 plan→token→执行方向兼容，**沿用**；但 token 必须由 Host 生成并绑定上位 §4 的字段，不能只由客户端自填确认值。
- **草案“debug 会话独立”与上位“挂载”**：见关键矛盾 C2；这是本批次最重要的专项修改项。

---

## 5. 关键矛盾清单

> 每条给出：矛盾双方、上位口径、现状/草案、处置、责任批次、状态。处置结论以本批次为准；未实现的实现项标注「待实现」，不标成已完成。

| ID | 矛盾 | 上位口径 | 现状/草案 | 处置 | 责任批次 | 状态 |
|---|---|---|---|---|---|---|
| **C1** | **MCP 预算：12 KB 守卫 vs 16 KB 提议** | §6「保持当前工具描述预算，按仓库守卫实际口径测量」；§7.6「复核 12 KB 守卫和 16 KB 提议，默认不放宽；先按需发现、压缩重复描述，再提交有测量依据的例外」 | `test/mcp-face.test.mjs:423` 硬性要求 `JSON.stringify(TOOLS) ≤ 12 KB`、单条 ≤1200 字符；草案 §2.4/§5.3 建议调到 16 KB（其估算 14.3–14.8 KB，并称 12 KB 不现实） | **维持 12 KB。** 批次 0 不新增 MCP 工具、不改预算；调试工具提案不落地。批次 2 若要做 `debug` 工具，先压缩现有描述/按需发现，给出总字节、增量、典型调用次数、返回体积的实测；仍超则提交单独的有测量依据的例外评审，不默认放宽 | 批次 0（记录/裁决）、批次 2（测量/实现） | 已裁决：**不放宽**；实现待批次 2 |
| **C2** | **debug 会话挂载：草案独立 debug session vs 上位 Device/Endpoint/Run** | §7.2 明确要求“把 debug session 挂到设备、接口代次和运行记录上”；§3 定义 Device/Endpoint/Run | 草案 §6.1 复用 `SessionRegistry` 新增独立 `debug` 种类，投影只有 `probeId/probeType/target/targetState/control`；没有 `deviceId`/`endpointId`/`generation`/`runId` | **修改。** 允许 `debug` 种类作为会话承载，但必须引用最小 Device/Endpoint/Run；首期只交付必要字段（deviceId、endpointId、generation、runId、binding 状态）；debug 会话不再拥有独立于设备目录的"第二套目标真相" | 批次 1（Device/Endpoint/Run）、批次 2（debug 挂载） | 待实现 |
| **C3** | **连接副作用未验证** | §7.3：连接全过程是否短暂停机/复位/改外设必须检查；running→running 不能单独证明无扰；无证据标未验证；禁止为读寄存器暗中 halt 再恢复 | 草案 §4.3.2/§9.2/§9.4 已提出 `attachHalted`、硬判据与 spike，但无实机数据；仓库无实现；本批次无板 | **按未验证处理。** 批次 2 在 owner 授权接板后先做 spike + 外部心跳连续性/等效独立证据，记录分辨率与最长可漏检间隔；未证明前不宣称“无扰 attach”，不提供隐式 halt 读取 | 批次 2（实机前置：owner 授权、NUCLEO 可接） | **未验证** |
| **C4** | **RAM load 与 Flash 边界** | §4 操作表：RAM 装载、Flash 写入、供电均需对整个目标及关联路径独占、绑定经授权的精确计划；§7.5：装载前核验全部可装载段/实际写入范围/入口，Flash/选项字节/外部存储/未知区域拒绝 RAM 路径；STM32 Flash 独立验收 | 草案 §1.2/§4.3.8/§4.3.11/§7.3 明确 RAM-only、拒绝 Flash；现有 `serial.flash` 是 ESP32/esptool，直接执行无审批（`test/flash-tool.test.mjs:229`），不是 STM32 Flash，也没有选项字节/外部存储概念 | **保持两条路径分离。** 调试面只做 RAM-only load + plan/token；`serial.flash` 旧语义保留到批次 4；STM32 Flash 批次 4 独立设计/验收，不复用调试 load，也不把 esptool job 模型扩展成调试模型；任何 Flash/外部/未知区域在执行前拒绝 | 批次 2（RAM load）、批次 4（STM32 Flash） | 待实现/未验证 |
| **C5** | **凭据边界：MCP `keyPath` 与 `mode:"file"` 宿主路径** | §4：Agent 仅引用 profileId；MCP 不传私钥内容、路径或解密口令；现有 keyPath 需兼容迁移与禁用路径；同账户文件读取权下仅隐藏 MCP 参数不能实现系统级隔离，须独立账户/不可导出凭据并验证；§6：禁止返回可任意访问主机文件的路径 | MCP `ssh_open` 的 `keyPath` 仍映射为 `identityFile`（`host/mcp-face.js:207/215/535-537`；`host/actions.js:481`）；`serial_raw_read` 的 `mode:"file"` 返回宿主绝对路径（`host/mcp-face.js:295-315`）。托管密钥已用 AES-256-GCM 且公开 API 不返回私钥（`test/ssh-key-store.test.mjs:85`），审计排除 `identityFile`（`test/host-audit.test.mjs:309`） | **分两步收紧。** ① MCP 面新增/迁移到 `profileId`（托管密钥或已注册外部档案），`keyPath` 保留一段兼容期后禁用；Host 内部仍可用 `identityFile` 给 shell/CLI，但 MCP 不接收路径/口令；② `serial_raw_read mode:"file"` 对 MCP 关闭（或仅 shell/CLI 显式授权），默认 `base64` 不变；③ 同账户隔离必须在批次 2/3 用独立账户或不可导出凭据验证，未验证前写入风险清单；④ 迁移前备份 SSH 档案并验证旧会话可读 | 批次 2（MCP 迁移/路径收紧）、批次 3（独立账户验证） | 待实现；独立账户**未验证** |
| **C6** | **无目标/无板阶段验收** | §8 末段：缺板时可交付模拟器、脱机契约测试与无目标实测，**单列未完成的真机项，不能据此宣称通过**；§9 首条纵向验收保留无目标分支与实板分支的独立报告 | 草案 §9.1/§9.2 明确当前独立 ST-Link 无目标、NUCLEO 未接；本批次环境也没有串口设备/探针；仓库无模拟器/无设备夹具 | **接受分阶段验收。** 批次 1/2 先做无设备契约测试、假探针/假 RPC、`no-target` 实测；真机项单独列缺口（见 §8），不混入"通过"；不为跑后续用例去接板或伪造目标；任何接板须 owner 书面授权 | 批次 1（无设备/无目标）、批次 2（实机） | 当前**未验证**；无设备分支可先行 |
| **C7** | **旧接口兼容与计数** | §6：保持现有串口、SSH、烧录接口可用；新增能力先映射 Host 内部，再决定 MCP 是否增加入口；§7.6：动作表/MCP/桌面逐字段追踪 | 现状 41 动作/15 事件/12 工具，动作名/事件名/工具名均由守卫冻结；草案 §4/§5 提出 12 个 debug 动作（41→53）和第 13 个工具（`MCP_SERVER_VERSION` 0.3.0→0.4.0），但尚未实现 | **旧接口一律不减不改名。** 新动作/事件/工具只能追加；计数变更必须同步 `host/protocol.js`、`host/actions.js`、`test/architecture.test.mjs`（41/15）、`test/mcp-face.test.mjs`（12 工具/12 KB）与文档；`PROTOCOL_VERSION` 保持 2（纯加法）；MCP 版本升只在工具真正新增时；批次 0 不做任何计数变更 | 批次 1/2（实现时） | 记录完成；实现待批次 2 |
| **C8** | **错误码语义族** | §6：显式区分 `unsupported`、`target_absent`、`ambiguous`、`stale`、`busy`、`denied`、`unsafe_read`、`outcome_unknown`、`evidence_gap`，适配既有错误码并提供迁移表 | 现有 9 个前缀、6 个族；`device/ambiguous`、`session/*`、`flash/*` 等只是局部表达；没有统一的上位语义映射；没有迁移表 | **先映射、后新增。** 批次 1/2 在 Host 内部建立"上位语义 → 现有码"的映射并提供迁移表（例如 `ambiguous → device/ambiguous`、`busy → flash/port-busy`/`terminal/busy`/未来的 `debug/busy`）；不重命名旧码；新增码只落在既有族或新族，且入口不写 `startsWith`；人类可见码同步进 Client 错误表 | 批次 1/2 | 映射表**待建** |
| **C9** | **独立状态轴缺失** | §3：接口在线、探针可用、目标可达、CPU 执行态、固件可信度、操作占用分别报告；每个值带 source/observedAt/有效期/不可用原因；目标未接时 CPU 必须 unknown，不能报 halted | 现状只有 5 个公开状态 + 4 个 presence；`device-wait.js` 只回答"等设备"的结论；没有探针/目标/CPU/固件可信度/占用轴 | **最小可用轴先落地。** 批次 1 先做接口在线、探针存在、目标 absent/unknown、操作占用四轴（带 source/observedAt/validity/unavailableReason）；批次 2 加 CPU 执行态与固件可信度；所有轴从观测生成，不用上次连接状态冒充实时值；探针在线且目标未接时 CPU 只能 unknown | 批次 1/2 | 待实现 |
| **C10** | **计划/token 与旧 flash 直执行** | §4：一次控制按"解析→计划→校验→取资源→锁内重验→记录开始→受限驱动→观察→释放→终态"；计划绑定项目/操作者/deviceId/generation/参数摘要/镜像摘要/区域/过期/一次性；接管/超时/`outcome_unknown` 语义 | `host/actions.js:1953` 已有鉴权/参数/作用域顺序，但大多数动作没有计划/资源/进度/终态；`serial.flash` 的计划只用于生成命令，`flash` 直接执行无审批（旧语义，`test/flash-tool.test.mjs:229`）；无 confirm token、无锁内重验 | **保留旧 flash 语义直到批次 4 迁移；新控制路径（调试 halt/resume/reset/load）必须走 plan/token/锁内重验。** 计划字段按上位 §4 绑定；中途失联标 `outcome_unknown`，禁止自动重放；超时只表示调用方未拿到答复，必须确认驱动停止并重查硬件后才释放占用 | 批次 2（调试）、批次 4（STM32 Flash/旧 flash 迁移） | 待实现 |
| **C11** | **证据/时间线按 session 组织 vs 上位按 Run/Artifact** | §3 Event/Artifact、§5 时间线（主机单调/墙钟/源端计数/时钟域/启动代次/序号/误差；跨设备对齐保存依据与漂移估计；误差重叠标顺序未定） | 现有 `lines.ndjson`/`raw` 按 session 归档；事件有 `seq`/`at`，`serial_read.events` 有 `hostTime`/`clock:"host"`；无 runId、时钟域、漂移、误差区间、事件→证据引用 | **批次 3 建 Run/Artifact 索引层，不重写日志格式。** 先在现有 session 归档上增加 runId/artifactRef/integrity 的外层索引；原始格式保持冻结；跨设备对齐只记录同步依据与误差，不用串口到达时间证明 200 ns 级时序 | 批次 3/5 | 待实现；真实时序**未验证** |
| **C12** | **人视图入口：session vs device/run** | §6 桌面首页以设备为单位；详情四视图（日志/调试/时间线/历史）；§7.2 debug 挂载 | 现有 UI 以 session 卡片/终端为中心；设备管理有列表但无设备主页/运行/时间线/调试视图；草案 §13 以 debug 会话为入口 | **批次 1 先做设备页与四视图信息架构；** 现有会话视图保留；调试面板作为设备/运行详情的一层，不另开第二套会话模型；所有面板字段来自 Host 动作，无 UI-only 数据面 | 批次 1（设计）、批次 2/3（实现） | 待设计/未验证 |
| **C13** | **前端观测窗口 vs session 中心** | §1/§4/§6/§9 + owner 补充定位：前端是产品核心、Agent Loop 人类观测窗口；默认摘要、按需展开；UI 与 Agent 同一真相；未接入/未验证如实显示；非交付范围：复杂图表/波形工作台/动态仪表盘 | 现状 UI 以 session 卡片/终端为中心；无设备/运行维度摘要、动作级进度/等待原因、验证/异常汇总；§3 #16/#20、§6 R16、§8 U16 | **以前端观测为验收主线，不改后端真相。** 批次 1 交付一板一页摘要卡（设备/绑定、在线证据、操作者、当前动作/阶段、进度/等待原因、最近设备反馈、最近验证结果（含未验证）、最近异常）与摘要优先/按需展开；UI 与 Agent 读同一 Host 动作/投影（同 `actionId`/字段/状态），无 UI-only 数据面；未接入外部编译/IDE/仪器显示“未接入/未知”，未验证显示“未验证”不得标成功；波形/5 MSps 仅作证据后端/外部时序验收，不交付波形工作台/复杂图表/动态仪表盘 | 批次 1（摘要卡/四视图）、批次 2（动作进度）、批次 3（运行历史/验证/异常）、批次 4（前后对比 UI） | 待实现/未验证 |

---

## 6. 风险清单

> 概率为工程判断（高/中/低），不是实测统计；每条都给出责任批次。上位 §8 要求“缺板时不能据此宣称通过”，风险条目不得用测试基线替代实机结论。

| ID | 风险 | 影响 | 概率 | 缓解 | 责任批次 |
|---|---|---|---|---|---|
| R1 | attach/init 瞬时 halt/reset/改外设 | 违反默认只读；可能扰动生产固件 | 中（未测） | 先 spike；外部心跳/独立证据；`attachHalted` 如实报告；未证明前不宣称无扰、不提供隐式 halt；owner 授权 | 批次 2 |
| R2 | MCP 预算超 12 KB 导致无法合入或被迫放宽守卫 | 工具面不可用或契约漂移 | 高（若加 debug 工具） | 维持 12 KB；压缩描述/按需发现；实测总字节/增量；例外单独评审；批次 0 不新增工具 | 批次 0/2 |
| R3 | 新动作/事件/工具破坏 41/15/12 冻结计数或旧客户端 | 回归、文档漂移 | 中 | G4/预算/契约守卫；计数同改；纯加法；保留旧接口；全量基线对照 | 批次 1/2/4 |
| R4 | `keyPath`/`mode:"file"` 继续暴露宿主路径或私钥路径 | 凭据/文件边界失守；审计无法补救 | 中 | MCP 迁移 profileId；禁用 keyPath；MCP 关闭 file 模式；独立账户验证；脱敏/审计 | 批次 2/3 |
| R5 | RAM-only 校验漏洞导致写 Flash/外设/未知区域 | 目标被改写，不可逆 | 低–中 | 全段逐一比对 RAM 范围；执行前重算 SHA-256/段地址/入口；未知 profile 拒绝；恶意 ELF 测试；中途失联 `outcome_unknown`、不自动重放 | 批次 2 |
| R6 | 状态误报（目标未接却报 halted；旧状态冒充实时） | 人/Agent 判断错误 | 中 | 独立状态轴 + source/observedAt/有效期/不可用原因；断连立即使实时值失效；测试固定"目标未接 → CPU unknown" | 批次 1/2 |
| R7 | 无板/无串口设备导致实机验收缺失 | 误把契约测试当通过 | 高（当前环境） | 无设备/无目标分支单列；模拟器/假夹具；真机缺口表；不伪造目标；不提前采购 | 批次 1/2 |
| R8 | 内置 OpenOCD 的 GPLv2/体积/签名/路径不合规 | 发布受阻或合规风险 | 中 | 随包 `LICENSE`/`NOTICE`/`SOURCE-OFFER`/`SHA256SUMS`；构建期校验；体积预算 ≤20 MB；法务复核；不修改上游二进制 | 批次 2 |
| R9 | Windows 驱动/外部程序占用探针（STM32CubeProgrammer 等） | 无法 attach 或误判 | 中 | WinUSB 现状；`debug/probe-busy` + 引导；不自动改绑驱动；不自动杀未知进程 | 批次 2 |
| R10 | Host 崩溃留下孤儿 OpenOCD/探针被占 | 下次打不开；资源泄漏 | 中 | 不自动杀未知进程；记录 pid（后续）；下次报 busy + 人工清理；关停顺序纳入 `drainSessions` | 批次 2 |
| R11 | 5 MSps/600 MB/min 证据链压垮磁盘或丢数据 | 时序结论不可信 | 中（未测） | 分段 raw/环形窗口/触发后读取；容量/保留/告警；丢失必须计数并标 `evidence_gap`；不把串口到达时间当硬件时间戳 | 批次 3/5 |
| R12 | OpenOCD Tcl RPC 帧格式/返回值随版本变化 | 适配器解析脆弱 | 中 | 先 spike 抓真实返回；适配器隔离；错误归一化；版本清单固定；不改动作面契约 | 批次 2 |
| R13 | 新对象（Device/Run/Debug）绕过项目作用域 | 跨项目可见/可控 | 中 | 所有查询带 `{scope}`；令牌是唯一授权点；新增注册表/目录走同一 `requireScope`；测试补同型用例 | 批次 1/2 |
| R14 | 文档计数/版本/预算漂移（41/15/12、12 KB、0.3.0） | 评审依据失真 | 中 | 本文与 README 登记基线；改计数必须同改守卫/文档；批次 0 只登记不改 | 批次 0–4 |
| R15 | 回退时历史不可读或资源未释放 | 数据/设备状态不可恢复 | 中 | 迁移前备份并验证；新增字段只追加；停止新增控制→确认资源释放→恢复旧入口；不删历史、不放宽测试 | 批次 0–4 |
| R16 | 前端观测缺失/误导：人看不到 Agent 在操作哪台设备、当前动作/进度/等待原因、设备真实反馈、验证结果或异常，或 UI 自算第二套状态 | 人和 Agent 结论不一致；把未验证当成功；产品核心体验缺失 | 中 | 一板一页摘要卡；UI 与 Agent 同一动作/投影（同 `actionId`/字段/状态）；未验证/未接入标签；无 UI-only 数据面；摘要优先/按需展开 | 批次 1–4 |

---

## 7. 兼容与回退方案

### 7.1 旧串口/SSH/烧录接口保留

- **动作面**：41 个动作的名称、参数表、返回信封保持不变（`host/protocol.js:74`；`host/actions.js:705/719`）。`RETIRED` 族当前仍接线（`host/actions.js:686-697`），不得因"退役"字样删除或改名；任何下线必须单独评审并留迁移期。
- **事件面**：15 个事件名和 `seq`/重放语义不变（`host/protocol.js:127`；`host/host-events.js`）。
- **MCP 面**：12 个工具、`project` 必填、项目级令牌、`MCP_SERVER_VERSION = 0.3.0` 保持不变；新增工具只追加，且先过 12 KB 守卫。
- **CLI/桌面**：`scripts/serial-cli.mjs:46` 的命令与退出码不变；`shell/main.mjs` 的发现/拉起/关停协议不变；现有会话/日志/历史/设备管理/设置视图不被新视图替换。
- **烧录**：`serial.flash`（ESP32/esptool）的旧语义（无审批直执行、`withFlashSuspended`、同一日志流）保留到批次 4；STM32 Flash 另立受控路径，不改造旧 job 模型。

### 7.2 新语义映射到 Host 内部先于 MCP

1. **内部对象先行**：Device / Endpoint / Run / Action / Artifact 先作为 Host 内部类型与投影存在，复用现有 SessionRegistry、日志归档、项目作用域与审计；对外仍走既有动作面。
2. **动作面按需增加**：调试/设备管理能力先以 Host 动作或内部服务实现；是否增加 MCP 入口在批次 2 按预算与实测决定。`debug` 工具不是批次 0/1 的交付物。
3. **投影单一出口**：沿用 `sessionInfo/sessionState/sessionStats/snapshotOf`（`host/operation-result.js:162-179`）与 `listSessions` 的唯一投影；新对象投影不得在动作层/工具层各拼一份。
4. **错误码映射**：先在 Host 内部建立上位语义 → 现有码的映射（C8），再决定是否新增码；人类可见码同步进 `client-src/lib/error-copy.js`。
5. **MCP 路径纪律**：默认只给摘要/相对路径/不透明引用；任何宿主路径（`mode:"file"`、`keyPath`）按 C5 收紧。

### 7.3 回退开关（设计建议，未实现）

> 以下为批次 1/2 实现时应预留的开关；当前仓库没有这些开关，不能声称已可用。

| 开关/机制 | 作用 | 默认 | 备注 |
|---|---|---|---|
| 新设备/运行模型旁路 | 关闭时退回现有 session 投影与端口目录 | 开（新模型） | 新模型只读派生，不双写设备真相；回退不迁移数据 |
| 调试面总开关 | 关闭时不注册 debug 动作/工具/探针目录 | **关**（批次 2 前） | 默认不暴露；开启需 owner 授权与实机验证 |
| MCP 调试工具开关 | 控制第 13 个工具是否出现在 `tools/list` | 关 | 未过 12 KB 预算不得开启 |
| `serial_raw_read mode:"file"` | 控制是否返回宿主路径 | 仅 shell/CLI（建议） | MCP 默认 base64；改动须评审 |
| `keyPath` 兼容期 | 旧 MCP 调用仍可用，但标记 deprecated | 兼容期有限 | Host 记录告警；到期后 MCP 拒绝并提示 profileId |
| 内置 OpenOCD 覆盖 | 开发/排障时显式指向外部 openocd | 内置优先 | 沿用草案 `SKYLIGHT_OPENOCD`/设置项（尚未实现） |

### 7.4 数据迁移/备份

- **迁移前备份**：任何涉及 SSH 档案、设备记录、日志索引、审计格式的变更，先备份到独立目录并验证可读；备份不写入仓库、不进提交。
- **只追加不重写**：`lines.ndjson`/`raw.*`/`meta.json`/`host-audit.json` 的旧字段保持可读；新字段（如 `deviceId`/`runId`/`artifactRef`）以可选字段追加，旧查看器忽略未知字段。
- **幂等迁移**：沿用 `app/migrate.mjs` 的三步幂等迁移风格；新迁移必须可重复执行、失败可回退；不删除旧目录、不改写原始事实。
- **回退验证**：回退后验证旧会话可列出、旧日志可读、旧 MCP 工具可用、旧 CLI 命令可用；不通过删历史或放宽测试掩盖问题。

### 7.5 旧会话兼容

- 新会话种类（如 `debug`）注册后，`serial.*`/`ssh.*` 必须按 kind 取会话；`getSession` 收紧为串口 kind（草案 §6.1 已指出这是最容易漏的一条，见 `host/actions.js:223` `sessionOf`、`host/serial-service.js:657` `getSession`）。
- `sessions.close`/`sessions.rename`/`sessions.activate` 对旧种类保持原行为；`sessions.retry` 对不支持的种类如实拒绝，不假装成功。
- `sessions.reset` 首帧只包含已启用种类的会话；关闭调试面时不出现调试会话。
- 旧归档查看器/历史记录不依赖新字段；新增 `meta.kind` 值必须让旧查看器降级显示而不是崩溃。

### 7.6 测试基线与文档计数

- **基线记录**：main 全量 1742 总 / 1725 过 / 7 红 / 10 跳过（出处见 §2.2）。本批次只改文档，理论零漂移；若全量复跑出现环境差异，按“基线（记录）+ 本环境复跑（实测）”两列记录，不覆盖基线。
- **计数同步**：任何动作/事件/工具数量变化，必须同时更新 `host/protocol.js`、`host/actions.js`、`test/architecture.test.mjs`（41/15）、`test/mcp-face.test.mjs`（12/12 KB）、`docs/MCP-TOOLS.md`、`CONTEXT.md`、`docs/ARCHITECTURE.md` 与本文相关表格。
- **文档入仓检查**：`git status` 干净；`git merge-base main arch-v1-batch0 = f73887b`；原件 SHA 复核；无业务代码/测试改动。

### 7.7 回退操作步骤（沿用上位 §9 交付证据）

1. 停止新增控制（关闭调试面/新工具入口），不继续发起 halt/reset/load/Flash。
2. 确认设备资源已释放（会话关闭、OpenOCD 子进程退出、探针占用释放、烧录窗口结束）。
3. 恢复旧入口（旧动作/旧 MCP 工具/旧 CLI/旧桌面视图），保留新运行历史的只读访问。
4. 迁移前备份已存在且验证可读；旧会话兼容性复测通过后再报告。
5. 回退报告列出：版本、变更范围、影响、回退开关、测试环境、脱机/实机结果、失败样例、未验证项、原始记录引用。

---

## 8. 未验证项 / 实机缺口（单列，不写成已通过）

| # | 未验证项 | 当前状态 | 影响 | 验证路径/前置 |
|---|---|---|---|---|
| U1 | **NUCLEO-U5A5ZJ-Q 未接板** | 草案 §2.3/§9.1 记录“可接但当前不接”；本批次未接、未复核 | 目标相关验收（attach 状态、寄存器、内存、halt/reset/load）无法进行 | owner 书面授权接板；Phase 1 P1-L2b 起、Phase 2 全部真机项 |
| U2 | **串口无设备** | 本批次环境无 COM 设备；全量测试的 real-device 项依赖硬件 | 真实串口采集/烧录/时序未测 | 接开发板 + 已知非生产固件；按 `docs/HARDWARE-ACCEPTANCE.md` 与既有授权 |
| U3 | **OpenOCD 未内置/未安装** | 仓库无 `vendor/openocd`/`resources/openocd`；Windows PATH 无 openocd（草案记录，未复核） | 无法验证探针、Tcl RPC、版本/许可/体积 | 批次 2 打包与校验；§9.4 spike 1/11 |
| U4 | **附件记录的独立 ST-Link 无目标** | 草案 §2.3/§9.1 的只读枚举记录；本批次未复核设备是否存在 | 只能验证枚举与 `debug/no-target`，不能验证目标相关路径 | 接板前只做 P1-L1/L2；不伪造目标 |
| U5 | **连接副作用（attach/init）** | 无实机、无外部心跳证据 | 不能宣称“无扰 attach”；可能误报只读 | 批次 2 spike 2 + 外部心跳连续性/等效独立证据（分辨率、最长可漏检间隔） |
| U6 | **真实时序采集 5 MSps/10 MB/s/600 MB/min/200 ns** | 未测；现有证据链只到串口日志/raw 容量治理 | 时序分析能力与容量预算未知 | 批次 5 双 ADC 交错采集 + 已知输入/异常注入；记录丢样/抖动/吞吐 |
| U7 | **IDE loopback GDB 未验证** | 未实现；本机无 ARM GDB（草案记录） | 源码级单步/断点不可用（延后到 Phase 2.5） | 外部 ARM GDB + cortex-debug；P2-11/P2-12；默认 off |
| U8 | **NUCLEO 板载 ST-Link 的 PID/serial/probeId、`target/stm32u5x.cfg` 的 RAM 范围/entry** | 未接板，未确认 | RAM load 校验无法定稿 | 接板只读枚举 + 板手册/OpenOCD cfg 核对；未确认前拒绝 load |
| U9 | **Windows 驱动/探针占用/孤儿进程回收** | 未在目标机验证（草案记录 WinUSB 2.2.0.0，未复核） | attach 失败/资源泄漏 | 批次 2 实机 spike；外部程序冲突/拔插/崩溃恢复 |
| U10 | **MCP 12 KB 预算在新增调试工具后的实际增量** | 未新增工具，未测量 | 可能无法在 12 KB 内交付 | 批次 2 先压缩/按需发现，报告总字节、增量、典型调用次数、返回体积；仍超则单独例外评审 |
| U11 | **MCP 同账户私钥隔离** | 未验证；托管密钥加密只解决"Host 不返回私钥"，不解决同账户文件读取 | Agent 可能绕过 MCP 直接读宿主文件 | 独立账户/不可导出凭据；验证访问边界（C5） |
| U12 | **测试基线本环境复跑** | 本环境全量：1742 总 / 1722 过 / 10 红 / 10 跳过；3 条为本工作区 `.git` 指针导致的环境失败（`test/encoding.test.mjs`），7 条与 main 记录一致 | 环境差异可能影响基线解读 | 以 main 记录基线（1742/1725/7/10）为准；本环境结果另列，不覆盖 |
| U13 | **`serial_raw_read mode:"file"` 与 `keyPath` 的迁移影响** | 未迁移；旧接口仍可用 | 兼容期行为/审计/路径暴露风险 | 批次 2 迁移设计 + 回归；迁移期记录弃用告警 |
| U14 | **人视图四视图/设备页** | 未设计、未实现 | 无法验证"同一记录打开证据/人机结论一致" | 批次 1 设计评审 + 无设备夹具；批次 2/3 实现验收 |
| U15 | **多设备/跨主机时间对齐** | 未实现 | 批次 6 退出条件无法验证 | 批次 6 测试台；跨设备同步依据/漂移估计 |
| U16 | **前端观测窗口/一板一页验收未做** | 未设计、未实现；现有 UI 无设备/运行摘要、动作进度/等待原因、验证/异常汇总、未接入/未验证标签 | 无法证明“Agent Loop 人类观测窗口”可用；批次 1 可能测试通过但产品不可用 | 批次 1 一板一页截图/记录 + UI 与 Agent 同字段对照 + 无设备/实板分支；批次 2–4 补动作进度/验证/异常 |

**未验证项使用规则**：以上各项不得出现在"已通过"清单；验收报告必须把无设备/无目标分支与实板分支分开；缺板时只能交付模拟器、脱机契约测试与无目标实测（上位 §8 末段）。

---

## 9. 执行任务拆分草案（批次 0–6）

> 本节只给拆分与前置，不实现代码；用于协调者后续派工。批次与退出条件采用上位 §8；新增任务编号是本文件的建议，不是已立项。

### 9.1 依赖与可并行项

```text
批次 0（本文件/原件/基线/矛盾/回退）
   └─ 独立评审无阻断
        └─ 批次 1（单板观察与最小身份）
             ├─ 并行：接口契约（Device/Endpoint/Run/Action/Event 类型与动作草案）
             ├─ 并行：无设备夹具（假端口/假探针/假会话/假 RPC）
             ├─ 并行：人视图/前端观测设计（一板一页摘要卡 + 四视图信息架构）
             └─ 批次 2（设备管理与受控调试）
                  ├─ 并行：Tcl RPC/ELF/驱动 spike、plan-token 单元测试、只读调试面板
                  └─ 批次 3（故障复盘）── 批次 4（部署与回归）── 批次 5（外部验证）── 批次 6（多设备测试台）
```

**可并行项（上位 §9 明确）**：接口契约、无设备夹具、人视图/前端观测设计。三者都可在批次 1 启动前/期间并行，但都必须以批次 0 的映射与矛盾处置为输入。

### 9.2 批次任务与退出条件

| 批次 | 前置条件 | 建议任务 | 退出条件（上位 §8） | 可并行项 |
|---|---|---|---|---|
| **0 架构落位（本批次）** | main `f73887b`；原件 SHA 校验通过 | 原件入仓；README；本文件（版本登记/映射/专项差异/矛盾/风险/回退/未验证）；执行拆分草案 | 旧接口和测试基线已记录；关键矛盾已处置；独立评审无阻断 | 无（评审前不启动实现） |
| **1 单板观察与最小身份** | 批次 0 评审通过；可用串口设备或明确的无设备分支；owner 授权范围不扩大 | ① Host 内部最小 Device/Endpoint/Run 对象（identityEvidence、generation、binding 状态）；② 独立状态轴（接口在线/探针存在/目标 absent-unknown/占用，带 source/observedAt/validity/unavailableReason）；③ 探针被动枚举（Windows PnP，不认领接口）；④ 串口采集与探针绑定；⑤ 设备页（一板一页）摘要卡 + 四视图信息架构；摘要卡至少含设备/绑定、在线证据、当前操作者（人/Agent + `openedBy`/`agent`）、当前动作/阶段、进度或等待原因、最近设备反馈、最近验证结果（含未验证）、最近异常；摘要优先/按需展开；⑥ 无设备夹具/假目录；⑦ 运行编号与证据引用 | 无探针、仅探针、真实运行、已暂停、断线五类状态如实显示；上述摘要字段如实显示；UI 与 Agent 读取同一 Host 动作/投影（相同 `actionId`/字段/状态，无 UI-only 数据面）；未接入的外部步骤显示“未接入/未知”；未验证项显示“未验证”，不得显示成功；无设备分支单列；人和 Agent 结论一致；原串口采集不被静默打断 | 接口契约、无设备夹具、人视图/前端观测设计 |
| **2 设备管理与受控调试** | 批次 1 的 Device/Endpoint/Run + 探针目录；owner 接板/操作授权；OpenOCD 内置与校验（或明确 no-target 分支） | ① 重连再识别、绑定复核、旧计划/旧控制令牌失效；② project 级设备操作锁 + 探针占用表；③ Action 信封（actionId/requestId/actor/impact/resources/deadline/idempotency/phase/progress/waitingReason）先在 Host 内部；④ debug 会话挂载 Device/Endpoint/Run；⑤ halt/resume/reset/RAM-only load 分级授权 + plan/token + 锁内重验 + `outcome_unknown`；⑥ 凭据迁移（MCP profileId、keyPath 禁用路径）；⑦ 错误语义映射；⑧ 只读调试面板先行，显示当前动作/阶段/等待原因；⑨ MCP 调试工具仅在 12 KB 实测通过后追加 | 两块同型板换口不误控，旧计划失效；验证并发、取消、超时与进程异常；复位和 RAM 装载逐项验收；只读面板的动作/阶段/等待原因与 Host 投影一致 | Tcl RPC/ELF/驱动 spike、plan-token 单元测试、只读面板、MCP 预算测量 |
| **3 故障复盘** | 批次 1 证据 + 批次 2 调试会话/运行记录 | ① 多源时间线（主机单调/墙钟/源端计数/时钟域/启动代次/序号/误差）；② 事件→Artifact 引用与完整性摘要；③ 固件匹配（digest/buildId/设备读回）；④ 异常快照与场景包导出；⑤ 容量/保留/告警与 `evidence_gap`；⑥ 运行历史/复盘中的验证结果与未知项人可读摘要 | 换一个 Agent 仅凭运行记录可定位同一证据；错误 ELF、时钟漂移、数据丢失能被识别；验证结果与未知项有人可读摘要 | 导出 schema、时间线夹具、日志查看器增强 |
| **4 部署与回归** | 批次 2 身份/计划/token + 批次 3 证据 | ① 受控 STM32 烧录（独立于 ESP32 `serial.flash`）；② 版本校验/镜像匹配；③ 本地场景执行；④ 修复前后对比；⑤ Agent 断开/Host 重启/烧录中断恢复记录；⑥ 修复前后“验证通过/失败/未验证”UI 验收（未验证不得标成功） | 已知故障可检出，已知正常对照通过；三类恢复各有记录；验证通过/失败/未验证在 UI 如实显示 | 烧录计划契约测试、恢复夹具、旧 flash 迁移测试 |
| **5 外部验证** | 批次 4 + 外部供电/测量设备授权；不提前采购 | ① 独立供电控制；② 至少一种外部时序测量（波形/5 MSps 仅作证据后端与外部时序验收，不交付波形工作台/复杂图表/动态仪表盘）；③ 反向供电与安全状态核对；④ 已知输入/异常注入验证采样或触发结论 | 核对反向供电与安全状态；以已知输入和异常注入验证采样/触发结论；不把证据后端当图表产品交付 | 模拟器/契约测试；外部设备接口文档 |
| **6 多设备测试台** | 批次 2/5；可选远程 Host | ① 采集板、通信板、网关、仪器编组；② 两个并发任务；③ 失联回收/隔离；④ 跨主机误差记录；⑤ 多设备观测以摘要/状态为主，不做动态仪表盘 | 两个并发任务无资源串用；失联能回收或隔离；跨主机误差有记录 | 并发/租约测试、远程 Host 契约 |

### 9.2.1 批次 1 前端观测验收样例（B1）

| # | 验收项 | 通过判据 | 证据 |
|---|---|---|---|
| 1 | 一板一页摘要 | 选中一块板后，默认页显示设备/绑定、在线证据、当前操作者（人/Agent）、当前动作/阶段、进度或等待原因、最近设备反馈、最近验证结果、最近异常 | 截图/录屏 + `sessions.list`/状态动作返回对照 |
| 2 | 五类状态 | 无探针、仅探针、真实运行、已暂停、断线五类如实显示；颜色只作辅助，文字能独立表达 | 五类场景记录（无板分支可先做前三类） |
| 3 | 人和 Agent 同一真相 | UI 与 Agent 对同一 `session`/`actionId`/状态字段读数一致；无 UI-only 数据面 | 同一时刻 UI 字段与 Agent 动作返回逐项对照 |
| 4 | 验证/未验证 | 验证通过显示通过；未验证显示“未验证”；不得把未验证/未知显示为成功 | 至少一个未验证样例 + 一个通过样例 |
| 5 | 外部步骤 | 未接入的编译/IDE/仪器显示“未接入/未知”，不推断结果 | 无外部工具场景记录 |
| 6 | 异常 | 掉线/目标 absent/命令失败/证据缺口在摘要可见，并可打开对应日志/证据 | 断线/失败注入记录 |
| 7 | 摘要优先 | 默认不加载完整日志/原始证据；详情按需展开且可回到摘要 | 交互记录/性能记录 |
| 8 | 无板边界 | 无设备分支与实板分支分开报告；无板时不伪造目标、不宣称实机通过 | 无目标报告 +（若 owner 授权）实板报告 |

### 9.3 拆分口径与禁止事项

- **接口契约先于实现**：Device/Endpoint/Run/Action/Event 的字段、动作/事件名、错误语义映射先形成文档与测试夹具，再写实现；动作名仍只能来自 `host/protocol.js`（G4）。
- **无设备夹具先于实机**：假端口目录/假探针/假 RPC/假会话必须能在无硬件环境跑通；实机项单列。
- **人视图/前端观测设计先于 UI 实现**：一板一页摘要卡与四视图先定信息架构、字段来源、空/错/断线状态；不得产生 UI-only 数据面。
- **不实现代码的边界**：本批次（批次 0）不新增代码、不改测试、不安装工具、不碰真实设备/数据、不 push/PR、不改版本号。
- **不提前采购/不重写**：远期硬件与测试台不提前采购；不为预想场景重写现有系统（上位 §8 末段）。
- **授权不扩大**：控制、写入、实际供电及真实设备试验遵守既有授权范围；接板/halt/烧录需 owner 明确授权。

---

## 10. 批次 0 退出检查单

| # | 检查项 | 状态 |
|---|---|---|
| 1 | 原件入仓且 SHA256/行数/逐字节一致 | ✅ 已完成（`5b86a38e...06f1ff`，146 行，`cmp` 通过） |
| 2 | README 记录来源、版本、SHA、执行负责人，原件未改 | ✅ 已完成 |
| 3 | 版本登记（v1.0、SHA、日期、来源、执行负责人、适用项目、main） | ✅ 本文件 §1 |
| 4 | 现状映射表覆盖上位 §9 的模块/对象及前端观测/Agent Loop 定位 | ✅ 本文件 §3（20 行；#16 + #20） |
| 5 | 调试草案专项差异表逐条给出沿用/修改/延后 + 章节 + 理由 + 证据 | ✅ 本文件 §4 |
| 6 | 关键矛盾清单（至少含 MCP 预算、debug 挂载、连接副作用、RAM/Flash、凭据、无板验收、旧接口兼容、前端观测） | ✅ 本文件 §5（C1–C13） |
| 7 | 风险清单（影响/概率/缓解/责任批次） | ✅ 本文件 §6（R1–R16） |
| 8 | 兼容与回退方案（旧接口、先内后外、开关、迁移/备份、旧会话、测试基线） | ✅ 本文件 §7 |
| 9 | 未验证项/实机缺口单列，不写成已通过 | ✅ 本文件 §8（U1–U16） |
| 10 | 执行任务拆分草案（批次 0–6 前置与可并行项） | ✅ 本文件 §9 |
| 11 | 旧接口与测试基线（1742/1725/7/10）已记录 | ✅ 本文件 §2 |
| 12 | 未改 `deliverables/调试场景-MVP设计.md`、未改代码/测试 | ✅ 本批次仅新增文档 |
| 13 | `git add` + commit（中文）；`git status` 干净；merge-base = `f73887b` | 由本批次提交步骤完成，见交回报告 |
| 14 | 独立评审无阻断（含 B1 关闭） | ⏳ **待复审**（B1 需在复审中确认关闭；其余 N1–N10 已按报告修订） |

---

## 附录 A：主要引用索引

| 引用 | 位置 |
|---|---|
| 上位设计 v1.0 | `docs/architecture/明窗长期架构设计-v1.0.md` §2–§9 |
| 现有架构与守卫 | `docs/ARCHITECTURE.md:99-112`（五条硬规则 + G1–G4）、`:114-141`（共享通道）、`:143-217`（扩展点） |
| 领域词汇 | `CONTEXT.md`（动作面/事件面/MCP 工具面/会话/raw/审计/烧录窗口） |
| 调试草案 | `deliverables/调试场景-MVP设计.md` §2.4、§4.2–§4.5、§5.3、§6.1–§6.4、§7、§8.7、§9、§13 |
| 动作/协议 | `host/protocol.js:21/35/74/120/127`；`host/actions.js:223/641-697/705/719/1921/1953/1991` |
| 结果/投影/错误族 | `host/operation-result.js:25/50/133/150/162-179`；`client-src/lib/error-copy.js` |
| MCP | `host/mcp-face.js:52/104/207/215/295-315/327/433/505/535-537/566`；`mcp/proxy.mjs`；`docs/MCP-TOOLS.md` |
| 会话/状态 | `host/session-registry.js:16`；`host/session-state.js:5/7`；`host/serial-service.js:507/537-538/657/666/1534` |
| 日志/证据/容量 | `host/log-archive.js:52-56/69/94-99/126/256/1406`；`host/raw-log.js:30`；`host/log-persister.js`；`host/dropped-ledger.js` |
| 审计 | `host/host-audit.js:31/53/101`；`host/ssh-guard-audit.js` |
| 凭据 | `host/ssh-key-store.js`（文件头与 `withPrivateKey`）；`host/ssh-profile-service.js`；`host/ssh-profile-store.js:34/120`；`host/ssh-options.js:77-84` |
| 组合根/端点 | `app/main.mjs`；`app/services.mjs:91`；`host/host-server.js:627-630` |
| 桌面/CLI | `shell/main.mjs`；`client-src/ui/*`；`scripts/serial-cli.mjs:46`；`docs/DETAIL.md` |
| 测试基线 | `deliverables/U-Skylight安装包四次重打与替换-自测记录.md:184`；本批次子集：`test/architecture.test.mjs`、`test/mcp-face.test.mjs`、`test/host-contract.test.mjs`、`test/manifest.test.mjs`（108 通过） |
| 关键测试 | `test/host-events.test.mjs`、`test/log-persist.test.mjs`、`test/raw-bytes.test.mjs`、`test/project-isolation.test.mjs`、`test/port-catalog.test.mjs`、`test/session-registry-unit.test.mjs`、`test/session-state.test.mjs`、`test/terminal-input-arbiter.test.mjs`、`test/flash-tool.test.mjs`、`test/ssh-key-store.test.mjs`、`test/host-audit.test.mjs`、`test/mcp-face.test.mjs`、`test/architecture.test.mjs` |

## 附录 B：本批次操作边界记录

- 只新增 `docs/architecture/明窗长期架构设计-v1.0.md`、`docs/architecture/README.md`、`deliverables/U-长期架构v1.0-现状映射与差异表.md`；不修改现有文档/代码/测试。
- `deliverables/调试场景-MVP设计.md` 未改动，保持 item 90 的暂停状态与历史内容。
- 未安装工具、未连接真实探针/目标、未动真实数据目录、未碰其他工作区、未 push/PR、未改版本号。
- 本批次的结构测试子集（108 通过）只用于核对契约计数与守卫，不替代全量基线；实机项全部按 §8 单列。

## 附录 C：返工处理记录（B1 + N1–N10）

| 项 | 处理 | 位置 |
|---|---|---|
| B1 | 前端观测窗口（Agent Loop）落入现状映射、关键矛盾、风险、未验证与批次 1 验收；新增 #20、C13、R16、U16 与 §9.2.1 验收样例，并更新 §10 检查单第 4/14 项 | §3 #20、§5 C13、§6 R16、§8 U16、§9.2、§9.2.1、§10 |
| N1 | presence 行号由 `:10` 改为 `:7`（`:10` 是 `INTERNAL_STATES`） | §2.1、附录 A |
| N2 | 改为“无当前租约 owner/占用者；仅有静态 `openedBy`/`agent` 归属”，并补 `host/serial-service.js:537-538` | §3 #2 |
| N3 | 删除不存在的 halt 幂等例子，改为“无通用幂等/终态机制” | §3 #6 |
| N4 | 改为“现有 9 个前缀、6 个族”，不再把前缀称作族 | §3 #14 |
| N5 | ⑤b 行号改为 `:1991`，`dispatch` 仍为 `:1953` | §2.3、§3 #17、附录 A |
| N6 | fsync 改引 `:69`，队列水位另引 `:94-99` | §2.3、附录 A |
| N7 | 增“基线 commit”行：记录在 `ffcb238`，`ffcb238..f73887b` 仅 docs、无代码/测试差异 | §2.2 |
| N8 | 发现文件标注 `startedAt`/`protocol`/`lock` 为可选字段（`app/announce.mjs:215`） | §2.3 |
| N9 | §1 范围改为“本差异表（含 §9 执行任务拆分草案）”，不再列为独立文件 | §1 |
| N10 | 明确验收口径：工作副本逐字节一致 + Git 索引按 `*.md text eol=lf` 规范化；不改 `.gitattributes` | §1、`docs/architecture/README.md` |
