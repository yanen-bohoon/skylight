# U-批次清理 · MCP 工具描述压缩（item 88）评审报告

- 评审对象：`batch-cleanup-mcp-desc` @ `da51375`（`perf(mcp): 压缩 12 个工具描述并新增 MCP 工具面文档`）
- 基点（实测）：`5f321e2` = `git merge-base main batch-cleanup-mcp-desc` = 卡片基点
- 评审期间 `main` 已并发前进到 `06db187`（批次清理 B 评审报告 + runtime 修复，属其它卡）；
  本报告的基线对照与评审分支均按卡片基点 `5f321e2`，分支只含“基点 + 本报告”，
  `git merge-base main review-batch-mcp-desc` 仍 = `5f321e2`
- 评审分支：`review-batch-mcp-desc`，自 `main` @ `5f321e2` 检出；本报告是唯一改动
- 工作区：`seadragon` worktree 的 `.git` 是 Windows gitdir（WSL git 打开报 `not a git repository`），
  按既往评审做法自建两棵 WSL worktree，未动原 worktree：
  - 报告分支：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/review-batch-mcp-desc`（`review-batch-mcp-desc` @ `5f321e2`）
  - 测试/变异：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/review-batch-mcp-desc-test`（detached @ `da51375`）
  - `node_modules` 以符号链接指向 `seadragon/node_modules`（测试后已删除，两棵 worktree 的 `git status` 均干净）
- 方法：独立静态比对（脚本把 `description` 全部剥离后深比较）+ 独立全量测试（main / 分支各一次）+ 定向测试 +
  6 组独立变异（含 2 组预算、1 组 schema 放软、2 组描述丢事实探针、1 组 schema 元数据漂移探针），
  变异全部经 `git checkout` 恢复并以 sha256 核对
- 只审不改：未改业务代码（变异均已恢复）、未 push/PR、未动 README/版本号/其他工作区

## 结论

🟢 **0 阻断，7 非阻断。**

契约冻结无漂移：12 个工具的名字与顺序、`inputSchema` 的参数名/required/enum/default/min/max/嵌套结构、
`withProject` 行为、`TOOL_ACTIONS`、`SERVER_INFO`、`PROTOCOL_VERSIONS`、`INSTRUCTIONS` 与 `main` 完全一致；
`FLASH_PARAMETERS`/`flash-parameters.js`、`host/actions.js`、主机 MCP 面、`mcp/proxy.mjs` 均未被改动。
描述的 12 条关键事实全部保住（少数从短描述移入 `docs/MCP-TOOLS.md`，可查）；数字全部独立复算一致；
预算守卫的每条断言都单独做过变异并确认会红；全量 delta 为 +1 总 +1 过，红名单与基线同名。

非阻断项集中在**新文档的错误码/默认值细节**与**既有测试对描述事实、schema 元数据的覆盖边界**，
不影响本卡的契约与压缩目标（详见 N1–N7）。

## 阻断项

无。

## 非阻断项

### N1 `docs/MCP-TOOLS.md` 错误码总表收录了代码中不存在的 `device/busy`

`docs/MCP-TOOLS.md:647`：

```
| `device/busy` | 设备忙 | serial_flash 等 |
```

独立 grep：`device/busy` 只出现在 `test/mcp-face.test.mjs:480`（既有测试里作为“原样透传码”的示例字符串），
`host/`、`mcp/` 中没有任何代码产生它；设备域实际只有 `device/ambiguous`、`device/offline`、`device/timeout`。
烧录的单飞/占用分别用 `flash/port-busy`（`host/flash-tool.js:736`）与 `port/busy`（`host/serial-session.js:78`）。

- 影响：agent 可能等待一个永远不会出现的错误码；属于新文档的准确性缺陷，不涉及行为。
- 建议：删掉该行，或改成 `flash/port-busy`（烧录单飞）并注明 `port/busy` 是打开端口占用。

### N2 文档的“错误码总表”与逐工具错误清单不完整，漏了多个真实码

标题写“错误码总表”，但至少漏掉：

| 真实错误码 | 代码位置 |
|---|---|
| `flash/chip-mismatch` | `host/flash-tool.js:635`（`expectedChip` 不匹配） |
| `flash/driver-missing` | `host/flash-tool.js:262` |
| `flash/port-not-found` | `host/flash-tool.js:264` |
| `flash/resume-failed` | `host/serial-service.js:1585`（恢复共享会话失败） |
| `flash/unavailable` | `host/actions.js:1152`（烧录面不可用） |
| `session/close-failed` | `host/actions.js:895`（关闭服务不可用） |
| `port/open-failed` / `port/driver-missing` | `host/serial-session.js` 的打开失败映射 |
| `ssh/connection-failed` / `ssh/connect-timeout` / `ssh/host-key-*` 等 | `host/ssh-failure.js`、`host/ssh-pty.js` |

逐工具 `**错误**` 段（如 `docs/MCP-TOOLS.md:453-455` 的 `serial_flash`、`:198-199` 的 `serial_open`）
同样只列了子集。若定位是“常见错误”，标题与措辞应明确“非穷举”；若要“总表”，需要补齐。
影响仅限文档查阅，不改变运行时行为。

### N3 `serial_read.maxBytes` 的“默认 8192、最大 1048576”在代码中未实现（旧描述口径被带进新文档）

`docs/MCP-TOOLS.md:245` 写“整行字节预算，1..1048576”，默认 8192；`host/mcp-face.js:169,180` 的短描述同样写
“default 8192, max 1048576”。但独立 grep 显示 `8192` 在 `host/`、`mcp/` 的非 mcp-face 代码里不存在：

- `serial_read` 的 action 参数校验（`host/actions.js:385-399`）只做 `optionalInteger`，无上下界；
- `runSerialRead`（`host/actions.js:1040-1127`）只有在调用方显式传 `maxBytes` 时才应用整行预算；
  不传时不会套用 8192；
- MCP 的跨字段校验（`toolArgumentProblem`）对 `serial_read.maxBytes` 没有范围检查（只有 `serial_raw_read` 有）。

这是**旧工具描述就存在的口径**（main 的同一句是 “default 8192, max 1048576”），本卡把它原样带进新文档，
不是本次压缩引入的行为变化；但按“文档必须与代码一致”应修：要么在动作层补默认值与上限，要么把文档/描述改成
“省略则不设字节预算；显式给出时按整行预算截断”。`serial_raw_read` 的 1..1048576 有 schema `minimum`/`maximum`
（`host/mcp-face.js:305-310`）与 `toolArgumentProblem` 双重约束，是准确的。

### N4 描述“丢事实”只有被语义正则锁住的那部分会红；`eof`、文件偏移、错误码串等无测试兜底

独立变异 M4/M5（见下）证明：

- 删掉 `serial_wait` 描述里的 “never creates”（事实丢失）→
  `tools: the v0 limitation paragraph is gone from every description` 红；
- 删掉 `serial_raw_read` 描述里的 `eof:true` 语义（“pass nextOffset back until eof:true” 与示例中的 `eof:false`）→
  mcp-face 30/30 **全绿**。

现有语义断言（`test/mcp-face.test.mjs:362-421`）锁住的是：`Example`、`warnings`、`name`、`stdout`/`stderr`、
`Download firmware`、`raw .bin`、`flash to COM19 at 0x10000`、`verify`、`reset`、`suspend`、`resume`、
`--no-verify`、`events`、`maxLines`、`include`、`mode:"file"`、`local agent`、`presence`、`never creates`、
`event.cursor`、`serial_read.nextCursor`、`serial_open`、`presencePolicy`、`status:"current"`、`observedAt`、
`never the call time`。**未锁定**的关键事实包括：`byteOffset` 是 `raw.bin` 文件偏移的措辞、`eof`、
`project` 字面匹配的文案、`host-not-running`/`host-launch-failed`/`flash/invalid-plan` 等错误码串。
这些事实本次都还在（短描述或文档中），但若将来被删，单测不会红，只能靠评审/文档比对发现。
建议后续补一组“关键事实清单”断言（或从文档反查描述），与本卡的预算守卫互补。属既有覆盖边界，非本卡缺陷。

### N5 既有契约用例不锁 schema 的 `minimum`/`maximum`/`default` 元数据

独立变异 M6：把 `serial_wait.timeoutMs.maximum` 从 `60000` 改成 `90000`、把
`serial_raw_read.byteOffset.default` 从 `0` 改成 `5`，mcp-face **30/30 全绿**。现有
`tools: required arrays and enums are identical to the frozen contract for all 12` 只断言
required、属性集合、每个属性的 `type`、以及被点名的 enum（`serial_open` 三枚举、`serial_flash.action`、
`serial_wait.event`、`serial_read.include`、`serial_raw_read.mode`）与个别默认值（`event.default` /
`include.default` / `mode.default`）和 `maxLines.minimum`；`serial_wait.timeoutMs` 的 schema `maximum`、
`serial_raw_read.byteOffset.maxBytes` 的 `minimum`/`maximum`/`default` 等没有断言。

本分支经独立深比较确认**当前无任何此类漂移**（见“契约冻结”一节）；这条是非阻断的回归防线缺口，
建议加一条“剥掉 description 后与冻结快照 deepEqual”的用例，一次性覆盖全部结构元数据。

### N6 总额预算余量偏紧：12KB 上限只剩 497 B（约 4.2%）

实测 `JSON.stringify(TOOLS)` = 11791 B，上限 12288 B；单条最长 887 字符，上限 1200。
即：单条描述加 ≤313 字符、且总额加 ≤497 B 的小改仍绿；跨多条累计超过 497 B 就会红。
作为“防反弹”守卫这是合理的（阈值按实测留余量），但总额余量偏小，正常的多点文案微调可能触线。
不是缺陷，记录阈值手感；若将来确需扩写，应同步复核 12KB 是否仍是目标。

### N7 文档与实现的三处小口径差异（nit）

1. `name` 长度：文档写“trim 后 1–40 字符”（`docs/MCP-TOOLS.md:186,325`），实现 `openNameProblem`
   （`host/actions.js:308-320`）是 **0–40**，空串/纯空白表示“没给名字”而非报错；文档“省略用默认名”
   已覆盖主路径，但严格说下界应写“0–40（空串视为省略）”。
2. `project` 拒绝规则：文档列了空串/空白/超长/`__proto__` 等保留键（`docs/MCP-TOOLS.md:43`），
   实现还额外拒绝 `uncategorized`（`host/project-scope.js:58-62`）；文档的“等”字可解释，但建议点名。
3. `serial_status` 的会话条目字段：旧描述写“each entry carries the device path, baud rate and state”，
   新短描述删除后，文档的返回示例只写 `"...": "会话投影"`，没有展开这几个字段。属返回形状说明的
   小缺口，不影响契约。

## 逐项核对

### 1. 契约冻结（重点）：通过

比对方法：分别 import `main`（`review-batch-mcp-desc` 工作区）与分支（`review-batch-mcp-desc-test` 工作区）的
`host/mcp-face.js`，递归删除所有 `description` 键后做 JSON 深比较；另对 12 个工具的每个参数逐一列出
`type/enum/default/minimum/maximum/additionalProperties` 比对。

结果（`/tmp/rev-mcp-desc/compare-contract.mjs`）：

- 工具名与顺序：12 个完全一致；
  `serial_status / serial_list / serial_open / serial_write / serial_read / serial_close / ssh_open / ssh_exec /
  ssh_close / serial_flash / serial_wait / serial_raw_read`。
- 每个工具的 `inputSchema` 结构（剥 description）逐字一致：
  参数个数依次 1/1/9/3/7/2/6/4/2/10/6/5，required 依次与既有契约一致
  （如 `serial_open: ["project","baudRate"]`、`serial_flash: ["project","action"]`、`serial_wait: ["project"]`）。
- 全部参数的 `type`、`enum`、`default`、`minimum`、`maximum`、`additionalProperties` 一致：
  枚举仅在 7 处出现（`serial_open.dataBits/stopBits/parity`、`serial_read.include`、`serial_flash.action`、
  `serial_wait.event`、`serial_raw_read.mode`），值与顺序不变；`serial_flash` 仍为
  `withProject(FLASH_PARAMETERS)`（`deepEqual` 成立，`FLASH_PARAMETERS.required === ["action"]`，不含 `project`）。
- `withProject` 行为一致：仍是 `project` 属性第一、`required` 第一、不修改传入 schema；
  唯一输出差异是 **`project` 属性的 description 文本**（“Required exact project key (workspace key)…”
  → “Required literal project key.”），属于本卡允许压缩的描述，不是契约漂移。语义仍写明“required + literal”。
- `TOOL_ACTIONS`、`SERVER_INFO`（`{name:"skylight", version:"0.3.0"}`）、`PROTOCOL_VERSIONS`、
  `INSTRUCTIONS` 与 main 逐字一致（`INSTRUCTIONS` 未改）。
- 冻结面未被触碰：`git diff --name-status 5f321e2 da51375` 仅 4 个文件——
  `host/mcp-face.js`（+95/−120）、`test/mcp-face.test.mjs`（+17）、`docs/MCP-TOOLS.md`（新增 667）、
  自测记录（新增 195）；`host/flash-parameters.js`、`host/actions.js`、主机 MCP 分发（`host/host-server.js`）、
  `mcp/proxy.mjs` 均不在 diff 中。

### 2. 描述语义完整性：通过（少量事实移入文档，均可查）

12 条压缩后描述逐条核对，卡片点名的关键事实全部保留：

| 事实 | 落点 | 结论 |
|---|---|---|
| `project` 必填且字面匹配 | 12 个工具共享的 `project` schema：“Required literal project key.”；10 条描述明写 project required；`serial_wait`/`serial_flash` 由 schema + 文档覆盖；`INSTRUCTIONS` 保留完整表述 | ✅ |
| 游标不透明、`nextCursor` 回传 | `serial_read`：“after an opaque cursor; pass nextCursor back as cursor”；文档“游标”节 | ✅ |
| `serial_raw_read.byteOffset` 是 `raw.bin` 文件偏移 | 描述：“byteOffset is a FILE offset in raw.bin, not a stream offset”；文档参数表与返回节 | ✅ |
| `serial_wait` 只等 presence、不建会话 | 描述：“waits on presence transitions, not log lines, and never creates a session”；文档：“从不创建会话、从不打开端口” | ✅ |
| `serial_flash` plan/flash/offset/verify | 描述：“plan builds a verified plan without writing”“flash writes one raw .bin image to an explicit offset (flash to COM19 at 0x10000)”“verify defaults to true; verify:false passes --no-verify and reports verification:"skipped"”；文档动作与返回节 | ✅ |
| `host-not-running` / `host-launch-failed`（自动拉起一次） | `serial_status` 描述两句都在；文档“Host 未运行”节 | ✅ |
| `device/ambiguous` | `serial_open`、`serial_wait` 描述；文档错误表 | ✅ |
| `session/not-found` / `session/cursor-expired` / `session/closed` | `serial_read`、`serial_wait`（+`serial_raw_read` 的 not-found）描述；文档错误表 | ✅ |
| `session/validation-failed` | `serial_open` 描述明写；文档错误表 | ✅ |
| `flash/invalid-plan` | 短描述不再写，但 `docs/MCP-TOOLS.md:453-455,654` 明确列出（“verify 不被支持”也覆盖）；`FLASH_TOOL_DESCRIPTION` 仍供 DSH Agent 工具使用 | ✅（文档可查） |
| `include` 三值 / `eof` 翻页 | `serial_read`、`serial_raw_read` 描述；文档返回节 | ✅ |

从短描述移入文档、且文档确有展开的：`serial_read` 的 `raw` 摘要字段与事件字段细节、`serial_wait` 的三种
成功结局字段、烧录的“日志/游标连续”、`serial_raw_read` 的 `gaps` 语义与“活跃/已关闭会话都可读”。
唯一没有文档兜底的小缺口是 `serial_status` 会话条目字段（N7-3）。未发现被改错的事实。

### 3. `serial_flash` 描述切换：通过

- `host/mcp-face.js:18` 不再 import `FLASH_TOOL_DESCRIPTION`，`serial_flash` 改用本地
  `SERIAL_FLASH_DESCRIPTION`（`host/mcp-face.js:89-98,245`）；`host/flash-parameters.js` 未改。
- `FLASH_TOOL_DESCRIPTION` 仍被 `host/flash-tool.js:10,17,745` 引用（DSH Agent 工具描述），引用未断；
  全仓 grep 无其它引用点。
- 两处文案不矛盾：长描述多出的两句是“esptool 不支持 `--no-verify` 时失败码 `flash/invalid-plan`”与
  “恢复后日志行/游标连续”，短描述分别由“verify:false … reports verification:"skipped"”与
  “the session resumes afterwards”概括，细节在文档（`:433-434,453-455`）可查；长描述里的
  “never opens a second COM handle”在文档工具总览（`:106`）保留。
- MCP 短描述仍覆盖 `action` 四枚举（probe/plan/flash/erase）与关键限制：raw `.bin`、显式 offset、
  `.elf/.hex`/合并/推断不支持、必须有本项目活动会话、参数直传、挂起/恢复、默认复位、verify 语义。

### 4. 文档准确性：基本通过，3 处非阻断偏差（N1–N3、N7）

- 12 个工具的参数表用脚本与运行时 schema 核对：参数名集合与顺序 **12/12 一致**
  （`/tmp/rev-mcp-desc/check-doc-params.mjs`）。
- 必填/默认值抽查：`serial_open`（port 条件、dataBits 8/stopBits 1/parity none、stableId 与 intermittent 绑定，
  `host/serial-open-options.js:89` 与 `host/serial-service.js:761-762` 确有强制）、`ssh_open`（port 22，
  `host/ssh-options.js:16`）、`serial_flash`（9 个字段与 `FLASH_PARAMETERS` 一致）、`serial_wait`
  （sessionId/stableId 二选一、event 默认 online、timeout 1..60000）、`serial_raw_read`（默认/范围）均与代码一致。
- 返回形状抽查：`serial_status` 的 host/shell 字段（`host/actions.js:1807-1828`）、`serial_list` 的 `projectKey`
  （`:1830-1842`）、`serial_read` 的 `text/nextCursor/lineCount/totalLines/dropped/events/raw`
  （`:1040-1127`）、`serial_wait` 的 current/event/timeout 三形状与 `details.status:"session-closed"`
  （`host/serial-session.js:1094-1230`）、`serial_raw_read` 的分页与 `mode:"file"` 的 `paths` 三键
  （`host/log-archive.js:480-496,1583-1691`）、`serial_flash` 的 probe/plan/flash/erase 返回
  （`host/flash-tool.js:319-412,428-487,674-697`）、`ssh_exec` 的 PTY 合并流四键（`host/actions.js:1421+`）
  均与文档示例一致。
- 错误码按前缀逐族 grep 核对（见“非阻断”N1/N2）：文档列出的码除 `device/busy` 外都能在代码中找到，
  但清单不完整。
- 文档为中文、LF（`git ls-files --eol` 均为 `attr/text eol=lf`）、无令牌/真实用户路径/密钥；
  示例路径为 `C:\keys\id_ed25519`、`<宿主绝对路径>` 等占位。
- 未指导已退役旧路由：全文无 `cli/`、`serial-cli`、旧扁平 `/api/serialLog` 等；唯一 `/rpc` 出现在
  “身份字段不会透传到 `/rpc`”的内部行为说明，不是调用指引。

### 5. 预算守卫：通过（阈值合理；单条/总额各自独立生效）

守卫位于 `test/mcp-face.test.mjs:423-438`（+17 行，diff 中只有这一段）：

- 单条：`face.TOOLS.filter(tool => tool.description.length > 1200)` 必须为空；
- 总额：`Buffer.byteLength(JSON.stringify(face.TOOLS)) <= 12 * 1024`；
- 另断言每条描述非空。

阈值手感：实测最长 887（余量 313），总额 11791 B（余量 497 B，约 4.2%）；正常单点小改不会红（N6）。
守卫不是只看总数：M2 在总额达标（12055 ≤ 12288）时仍因单条 1201 被红。

### 6. 未达 10KB 的取舍：接受（瓶颈确在冻结字段；另开卡才动）

独立复算的构成（分支 worktree，`JSON.stringify(TOOLS)` = 11791 B）：

| 组成 | 字节/字符 | 说明 |
|---|---:|---|
| 12 条工具描述 | 5267 | 本卡可压缩的主体，已压掉 3945（−42.8%） |
| schema 参数描述合计 | 1947 | 其中 `FLASH_PARAMETERS` 字段描述 **972**（冻结）、12 份 `project` 描述 348、其余 627 |
| 去掉全部 description 后的结构底 | 3381 | 工具名、参数名、type/enum/default/required、JSON 标点等 |
| description 键名与 JSON 开销 | 1196 | 补齐到 11791 |

距 10KB（10240）差 **1551 B**：其中 972 B 是冻结的 `FLASH_PARAMETERS` 字段描述（63%），
其余 579 B 只能从“保留的事实/示例”里挤（12 条描述只剩 5267，再砍 579 就要删示例或关键限制）。
不越界改 `flash-parameters.js`、不删卡片要求的事实时，11.52KB 是合理落点；**接受**，
若要继续压，另开卡改 `FLASH_PARAMETERS` 的字段描述（或按需合并工具，本轮明确不做）。
自测记录里“schema 空结构 4537”与本次口径（去 description 底 3381 + 键开销 1196）计数基础不同，
不影响上述结论。

### 7. 独立全量与定向：通过（delta 与红名单一致）

环境说明：本机 WSL 用 `seadragon` 的 `node_modules` 运行，`real Electron` 两条关窗用例在此环境无法通过
（main 上同样失败，见下），因此绝对失败数是 9 而非工人记录的 7；**分支引入的失败为 0**。

| 运行 | tests | pass | fail | skipped | todo |
|---|---:|---:|---:|---:|---:|
| `main` @ 5f321e2（同一 WSL 环境） | 1713 | 1694 | 9 | 10 | 0 |
| `batch-cleanup-mcp-desc` @ da51375 | **1714** | **1695** | **9** | **10** | 0 |
| delta | +1 | +1 | 0 | 0 | 0 |

- 分支比基线多 1 条 = 新增预算守卫（`test/mcp-face.test.mjs:423`），多 1 过。
- 两次运行的失败集合逐名相同：`ensure-electron` 4 条、`host-composition` 2 条、
  `serial_session open forwards presence options…`（intermittent-tools）1 条，外加
  `real Electron: 关窗后主机迟到的 事件帧…`、`…关闭帧…` 2 条。前 7 条即工人声明的 7 红名单，名单不变。
- 额外 2 条 Electron 用例：单独运行 `test/shell-close-electron.test.mjs`，在**分支与 main 上均以同一断言失败**
  （各约 17s），属本 WSL 环境的 Electron 运行时问题，与本卡 diff 无关；故工人声明的
  1714/1697/7/10 在具备 Electron 运行时的环境成立，本次复现为 1714/1695/9/10，delta 与结论不变。
- 定向：`node --test --test-isolation=none test/mcp-face.test.mjs` → **30/30 通过**；
  `test/architecture.test.mjs test/mcp-face.test.mjs` → **61/61 通过**（与工人声明一致）。

### 8. 边界：通过

- 分支仅 1 个提交 `da51375`，改动 4 个文件（+974/−120），无 README、无 `package.json`/版本号、
  无安装包/真实数据目录；未合并工具（仍 12 个）；无新上游跟踪（`git branch -vv` 中该分支无 `[origin/...]`）。
- 未触碰其他工作区：原 `seadragon` worktree 保持 `da51375` 不动；评审只用自建的 WSL worktree。
- 未 push、未建 PR（未做远程探测；本地分支无 upstream）。

## 独立变异（全部自建，恢复后核对 sha256）

变异工作区：`review-batch-mcp-desc-test` @ `da51375`；每次恢复用 `git checkout -- host/mcp-face.js`，
恢复后 sha256 均为 `ac03b09384afdf2ca7b1e5a3208d8e43c1b1e28342b1a4a95f2a67221db4cf33`（与 `da51375` 的 blob 一致），
`git status` 干净。

### M1（预算·总额单独越界）

把 `serial_status` 描述从 349 追加 500 字符到 **849**（单条仍 ≤1200），`JSON.stringify(TOOLS)` 变为 **12291 B**。

```text
✖ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
  AssertionError: tools/list 的 JSON 为 12291 字节，超过 12KB 预算
```

→ 总额断言单独可红，且不是被单条断言顺带触发。

### M2（预算·单条单独越界）

把 `serial_status` 加到 **1201** 字符，同时把 `serial_read` 缩到 19 字符补偿，总额 **12055 B**（≤12288）。

```text
✖ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
  AssertionError: 每个工具描述必须 ≤1200 字符
```

→ 单条断言独立生效，守卫不是“只断言一个总数”。

### M3（schema 放软）

把 `serial_write.inputSchema.required` 从 `["sessionId","text"]` 改成 `["text"]`，跑完整 mcp-face：

```text
ℹ tests 30 / pass 29 / fail 1
✖ tools: required arrays and enums are identical to the frozen contract for all 12
✔ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
```

→ 契约漂移被既有契约用例精确抓住，预算守卫不会替它报警。

### M4（描述丢事实·被语义正则锁定）

删掉 `serial_wait` 描述里的 “never creates a session”：

```text
ℹ tests 30 / pass 29 / fail 1
✖ tools: the v0 limitation paragraph is gone from every description
  AssertionError: The input did not match the regular expression /never creates/i.
```

### M5（描述丢事实·未被测试锁定）

删掉 `serial_raw_read` 描述中的 `eof:true` 翻页语义与示例里的 `eof:false`：

```text
ℹ tests 30 / pass 30 / fail 0
```

→ 该类事实丢失**无任何用例会红**，只能靠评审/文档比对（N4）。

### M6（schema 元数据漂移·未被测试锁定）

`serial_wait.timeoutMs.maximum` 60000 → 90000，`serial_raw_read.byteOffset.default` 0 → 5：

```text
ℹ tests 30 / pass 30 / fail 0
```

→ required/enum/属性集之外的 min/max/default 不在既有断言内（N5）；本分支本身经深比较确认无此类漂移。

## 结论问题：描述丢事实 / schema 漂移 / 守卫失效，哪条用例会红？

| 注入的故障 | 会红的用例 | 实测 |
|---|---|---|
| 描述丢事实（命中语义正则清单，如 `never creates`） | `tools: the v0 limitation paragraph is gone from every description` | M4 红 |
| 描述丢事实（未命中清单，如 `eof`、文件偏移措辞、错误码串） | **无** | M5 绿 |
| schema 漂移（required / 属性集合 / type / 已断言 enum） | `tools: required arrays and enums are identical to the frozen contract for all 12` | M3 红 |
| schema 漂移（未被断言的 `minimum`/`maximum`/`default`） | **无** | M6 绿 |
| 预算失效（总额 >12KB） | `tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)` | M1 红 |
| 预算失效（单条 >1200） | 同上 | M2 红 |

## 未验证项

1. **Electron 相关绝对数字**：本 WSL 环境无法让 `real Electron` 两条关窗用例通过（main/分支同败），
   因此未能复现工人声明的 1697 pass / 7 fail 绝对值；已用“main vs 分支同环境对照 + delta + 失败集合逐名比对”
   证明分支未引入新失败。具备 Electron 运行时的环境仍应以 1714/1697/7/10 复核一次。
2. **真实设备/真实 esptool**：未接串口/SSH/ESP32，未实际执行 probe/plan/flash；文档行为按代码与单测静态核对。
3. **远程状态**：未做 `git ls-remote`/PR 查询，仅确认本地分支无 upstream、提交内容只有 4 个文件。
4. **旧 `device/busy` 的来源**：只确认当前 `host/`、`mcp/` 无产生点；未追溯历史版本是否曾有该码。

## 交回摘要

- **做了什么**：在 WSL 自建评审/测试两棵 worktree，独立深比较 main 与 `da51375` 的 `TOOLS` 契约，
  逐条核对 12 条描述、`serial_flash` 描述切换与 `docs/MCP-TOOLS.md`，独立跑全量与定向测试，
  并做了 6 组变异（预算单条/总额、schema 放软、描述丢事实×2、schema 元数据漂移）。
- **结论**：🟢 0 阻断 / 7 非阻断。契约零漂移；描述事实齐全（少数细节移入文档且可查）；数字复算一致
  （描述 9212→5267、JSON 20419→11791、−42.3%、最长 887）；全量 delta +1 总 +1 过、红名单同名；
  未达 10KB 的瓶颈确为冻结的 `FLASH_PARAMETERS` 字段描述（972 B）与需保留的语义，接受。
- **非阻断要点**：文档 `device/busy` 错误码不存在；烧录错误码总表漏 5 个真实码；
  `serial_read.maxBytes` “默认 8192/上限 1048576” 未在代码实现（旧口径带进新文档）；
  描述事实与 schema 元数据存在既有测试覆盖盲区（M5/M6 实测全绿）。
- **给下一手的提醒**：若要让“描述丢事实/schema 元数据漂移”也有用例兜底，需另开卡补断言；
  本卡范围内无需返工。
