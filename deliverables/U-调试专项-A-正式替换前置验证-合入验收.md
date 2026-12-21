# A 正式替换前置验证合入验收（item 118）

2026-12-21，Windows / Node v24.15.0，`DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST`。
在 WSL2 中通过 Windows `node.exe` 互操作执行，`process.platform=win32`，串口变量经
`WSLENV` 传入。开工核对 `devicebar-electron` HEAD `137d8a6fdb37a0709405c9c3e61b4c60e746d4da`
且工作区干净；main 工作区 HEAD `0eedd6ab3f89f24b7ca24eb07ae5abf3ad91e35f`、分支 `main`、
工作区干净；收尾复核 main 仍为 `0eedd6ab3f89f24b7ca24eb07ae5abf3ad91e35f`，未移动。
本轮未 push、未 `git merge --ff-only` 到 main、未打包/安装/替换、未接真实硬件/OpenOCD/
串口/SSH、未跑 Rust 构建、未改 rune-recon 或其他工作区、未修改复核员报告/证据。

2026-12-21 补充：前文记录的 2 项新增红已在文末「新增红修复（newreds）」中修复；
修复后合并树全量为 2028 tests / 2019 pass / 3 fail / 6 skip，新增红 0。

## 合并

- main 基点：`0eedd6ab3f89f24b7ca24eb07ae5abf3ad91e35f`
- 分支基点：`137d8a6fdb37a0709405c9c3e61b4c60e746d4da`
- 合并提交：`c16929abb811a7d108a16e5c98a668f25b1b4709`（父提交 `137d8a6` 与 `0eedd6a`），
  在 `devicebar-electron` 上执行 `git merge --no-ff 0eedd6a`，保留合并提交，未改写历史。
- 冲突与处理：**无冲突**。合并带入 main 的 126 个文件变更（+2694 / -433569），
  全部来自 main：仓库瘦身归档清理、文档/清单新增与更新、`test/skylight-migration.test.mjs`
  与 `test/storage-root-migration.test.mjs` 的 Windows 故障注入修复。未触及
  `host/debug-*`、`app/services.mjs`、`host/mcp-face.js` 或任何授权/台账/目标控制语义代码；
  无需人工解决冲突。元数据见 `deliverables/evidence/debug-preconditions/merge-verify/merge-info.txt`。

## 同环境全量对红

命令：Windows `node.exe npm-cli.js test`（即 `package.json` 的
`node --test --test-isolation=none "test/*.test.mjs"`），main 与合并树**串行**各跑一次，
日志分别为 `merge-verify/main-npm-test.txt` 与 `merge-verify/branch-npm-test.txt`，
逐名比对见 `merge-verify/compare.txt` 与 `merge-verify/compare.json`。

| 工作区 | HEAD | tests | pass | fail | skip | exit |
|---|---|---|---|---|---|---|
| main | `0eedd6a` | 2024 | 2015 | 3 | 6 | 1 |
| devicebar-electron（合并树） | `c16929a` | 2028 | 2017 | 5 | 6 | 1 |

合并树比 main 多 4 项测试（返工 2/3 增补的清理范围与旧记录单测），全部通过：

- `S7 cleanup grant: persisted wide impact [all]/[capture,control] rejected at use; zero commands after main grant expiry`
- `cleanup grant scope: normalized actions exactly [cleanup] and impact exactly [control]`
- `debug.approval rejects wide cleanup grants at issuance; other grants keep generic impact semantics`
- `debug.approval usable grants exclude legacy multi-action cleanup records; raw record stays revocable and audited`

### 红项逐名对比（按用例名与失败原因，不按行号）

| 用例名 | main | 合并树 | 分类与原因 |
|---|---|---|---|
| 每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary | ✖ | ✖ | 共同既有红：`test/encoding.test.mjs` 未分批，`git check-attr` 启动报 ENAMETOOLONG；分批 `encoding.mjs` 6/6 通过 |
| composition: every registered action reaches a real dependency (no *-unavailable) | ✖ | ✖ | 共同既有红：`test/host-composition.test.mjs:221` 断言 `false !== true`（缺 `projectKey`） |
| serial_session open forwards presence options and permits an intermittent open without portPath | ✖ | ✖ | 共同既有红：`test/intermittent-tools.test.mjs:110` 实参多出 `agent`/`scope`，deepEqual 失败 |
| tools: required arrays and enums are identical to the frozen contract for all 17 | ✔ | ✖ | **新增红**：`test/mcp-face.test.mjs:126`，`debug_control` properties 多出 `cleanupGrantRef` |
| tools: the v0 limitation paragraph is gone from every description | ✔ | ✖ | **新增红**：`test/mcp-face.test.mjs:427`，`debug_control` 描述用 `Sample` 而非 `Example`，不匹配 `/Example/` |

仅 main 红：无（0 项）；仅合并树新增红：2 项。定向复跑
`node --test test/mcp-face.test.mjs` 在合并树为 28 过 / 2 失败（`merge-verify/new-reds-mcp-face.txt`），
main 全量日志中这两项均通过。

新增红根因与归属：分支提交 `6adbf82` 修改了 `host/mcp-face.js`（为 `debug_control` 增加
`cleanupGrantRef` 属性，并把描述中的 `Example:` 改为 `Sample:` 等）但未同步更新冻结契约测试
`test/mcp-face.test.mjs`。`git diff 137d8a6..HEAD -- host/mcp-face.js test/mcp-face.test.mjs`
为空，说明这是合并前分支既有问题，被本轮全量测试暴露，**不是合并引入**。由于修改
`host/mcp-face.js`（工具面 schema/描述与 12KB 预算）或冻结契约测试都属于语义/契约变更，
本轮验收不擅自修改，需协调者/复核员决定处理方案后补定点复核。因此本轮结论为
**存在 2 项新增红，暂不建议申请 ff 合入 main**。

### 跳过项逐名对比（共同 6，新增 0，消失 0）

- 定向跳过 1 项（Windows 不支持 POSIX 0600）：
  `audit: file is 0600 # POSIX file mode only: Windows stat reports 666 and chmod only toggles the read-only bit; owner-only access there comes from writeFileAtomically(mode 0600) + the user profile ACL`
- 其余 5 项平台/环境跳过，两边一致：
  - `B-1 安全：真实 EACCES 的 fs 错误同样不进动作与 MCP 回包 # 当前环境不强制 POSIX 文件权限（可能以 root 运行）`
  - `@real-device serial round trip writes and reads back over 60s # no real device (DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST is not attached)`
  - `@real-device slow open over 15s is a hint, not a failure # no real device (DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST is not attached)`
  - `@real-ssh ssh exec returns real stdout and exitCode # no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)`
  - `@real-ssh an agent command matching a guard rule is blocked and audited # no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)`

波动项 `shell-smoke` 与 `source-backpressure` 在 main、合并树两次全量中均通过（约 3.5 s 与
67/34 ms），未出现超时或波动红，无需单跑复测；D 在 main 修复的两项迁移测试也均通过。

## 回归复跑

以下均使用 Windows `node.exe`、在仓库根运行，证据位于
`deliverables/evidence/debug-preconditions/merge-verify/`。

| 项目 | 结果 | 证据 |
|---|---|---|
| `check.mjs` | 退出 0，24 s；全阶段通过 | `check.txt` |
| `red.mjs` | 退出 0，10 s；6 项内存变异均因断言失败退出 1 | `red.txt` |
| `expert.mjs` | 退出 0，4 s；review 2/2、split 1/1，17 工具 12,286 B | `expert.txt` |
| `rereview-check.mjs` | 退出 0，18 s；exact 仍 `C C U C`/`resumed`，wildcard/mixed 仍拒签零命令 | `rereview-check.txt` |
| `rework3-boundary.mjs` | 退出 0，4 s；清单 41 项通过，跨版本旧记录两路径拒绝、撤销与普通授权正常 | `rework3-boundary.txt` |
| `rereview3-independent.mjs` | 退出 0，6 s；冻结 `d94a549` 与工作副本 41 项清单一致，跨版本场景通过 | `rereview3-independent.txt` |
| 定向 9 文件测试 | 退出 0，46 s；121 项：120 过 / 0 失败 / 1 跳过（Windows POSIX 0600） | `targeted.txt` |
| 架构含变异 | 退出 0，3 s；62/62 | `arch.txt` |
| 12KB 预算 | 退出 0；17 工具 12,286 / 12,288 B，余 2 B | `budget.txt` |
| 编码守卫（Windows 分批） | 退出 0；6/6 | `encoding.txt` |
| 编码文件集覆盖证明 | 退出 0；`trackedCount=2903`，37 批（36×80 + 23），missing=0、extra=0、顺序一致、`allCovered=true` | `encoding-coverage.txt` |
| SHA256 清单 | 退出 0；41/41 OK | `sha256.txt` |

### 五项负例与关键对照（`check.txt`）

1. **枚举与预绑定**：`disabled` 零枚举、零启动、可见空集；`scope` 对 `wrong`/`missing`/
   `wrongVendor`/`duplicate`/`ambiguous` 均 `starts=0`、`commands=[]`、`probe-ref-not-found`。
2. **错身份零干预**：同上五类身份均未启动探针、未发命令；外部阶段审计记录对应 blocked。
3. **审批/撤权**：`external` 审计含 `approved`/`used`/`revoked`/`grant-not-found`，活动会话
   撤销后再次采集命令增量 0；`entry-none/entry-clean`、`before-none/before-clean` 均
   `tail=[]`；`wideAll`/`wideMixed` 签发拒绝，`persistedAll`/`persistedMixed` 落盘宽授权使用
   拒绝，四者撤权后 `tail=[]`、`after=unknown`、`restore=preserved`、
   `warning=manual-intervention-required`、`cleanupUses=0`。
4. **外部停止**：`external` 仅发一次 `halt`，`ownership=external`、`after=halted`、
   `restore=preserved`，清理 `verified=true`，无 `reg`/`resume`/`reset`；`halt-clean` 为
   `C C U C`/`resumed`、`read-clean` 为 `C U C`/`resumed`；`halt-none`、`read-none`、
   `halt-resume` 均 `tail=[]`、`cleanupUses=0`。
5. **unknown 重启与台账**：`restart`/`reordered` 先 `stale_session`，显式 open 后同号重试
   `state_unknown`/`operation-reconciliation-required`、命令增量 0；`eio` 返回
   `request-ledger-unreadable` 且文件字节 `unchanged=true`；`race` 败者 `EADDRINUSE` 且
   `unchanged=true`。旧版混合授权：`oldMain` 普通 `grantRef` 被拒
   `permission_denied/grant-not-found`、`tail=[]`、`cleanupUses=0`；`oldCleanup` 清理路径
   `tail=[]`、`after=unknown`、`restore=preserved`、`warning=manual-intervention-required`、
   `cleanupUses=0`；`oldRevoke` 撤销成功且审计保留 `cleanup,capture`/`all`；`oldOrdinary`
   普通 `[capture]+[all]` 仍成功（`after=running`、`restore=resumed`）。

变异红证（`red.txt`）：`eio`、`race`、`halt-none`、`wideAll`、`persistedAll`、`oldMain`
六项均退出 1；其中 `oldMain` 去掉过滤后旧混合记录成功发起采集并发出
targets/halt/reg pc/resume，`persistedAll` 放宽专用判断后恢复目标，`wideAll` 错误签发，
`halt-none` 撤权后继续读和恢复，`eio`/`race` 把 702 B 台账覆盖为 21 B。

专家夹具（`expert.txt`）：`review S10` 64 个实验上限边界与 `review S6` unknown 重启
对账均通过；split 外部停止原因覆盖通用默认的夹具通过；工具数 17、字节 12,286。
架构含变异（`arch.txt`）62/62 通过。12KB 预算（`budget.txt`）17 工具 12,286 / 12,288 B，
余量 2 B。

编码覆盖证明（`encoding-coverage.txt`）：按 Windows 分批方式运行编码守卫，钩子记录到
全集调用 `patterns=[text,eol,diff]`、`total=2903`，共 37 批（36×80 + 23 = 2903），
批次拼接与 `git ls-files -z` 顺序完全一致，合并 Map 输出 2903 项且唯一，missing=0、
extra=0、`allCovered=true`；原断言 6/6 通过。SHA256 清单 41/41 全部核对通过
（`sha256.txt`），复核员脚本 `rework3-boundary.mjs`/`rereview3-independent.mjs` 亦分别
核对通过。

## 遗留未验

真机、强杀断电、多进程竞争、窗口审批交互（留 Rune）均未验；本轮未接真实硬件/OpenOCD/
串口/SSH，未打包/安装/替换，未做性能实验，未跑 Rust 构建。新增 2 项红需先由协调者/
复核员决定契约或工具面处理方案并补定点复核，之后再评估 ff 合入 main。

## 新增红修复（newreds）

起点 `4c8b1901ff70fed09f0a4848490c0a5a2560bcd8`（工作区干净），main 仍为
`0eedd6ab3f89f24b7ca24eb07ae5abf3ad91e35f`（未移动）。本轮只对已评审契约做测试对齐，
不新增/删除工具或权限：

1. `host/mcp-face.js` 的 `debug_control` 描述把 `Sample:` 改回 `Example:`，保留 `6adbf82`
   缩短后的其余文字；17 工具序列化由 12,286 变为 **12,287 / 12,288 B**（余 1 B），
   未改其它工具描述或 schema。
2. `test/mcp-face.test.mjs` 的 `TOOL_PARAMETERS.debug_control` 按 `host/mcp-face.js`
   当前已评审属性顺序补入 `cleanupGrantRef`（`grantRef` 之后），`required` 与 enums 不变，
   未加其它属性或工具；这是对 `6adbf82` 已评审契约的测试对齐。
3. `deliverables/evidence/debug-preconditions/expert.mjs` 仅把内置预算期待值 12,286
   更新为 12,287（无逻辑改动），与新的固定 17 工具字节一致；check/red/expert 场景未改。

验证环境与上轮相同：Windows / Node v24.15.0 / `DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST`。
证据均在 `deliverables/evidence/debug-preconditions/merge-verify/`，前缀 `newreds-`。

- `node --test --test-isolation=none test/mcp-face.test.mjs`：30/30 通过
  （`newreds-mcp-face.txt`）。
- 全量 `npm test` 复跑：main 基线 2024 tests / 2015 pass / 3 fail / 6 skip（沿用同一
  `0eedd6a` 日志），合并树 2028 tests / **2019 pass / 3 fail / 6 skip**；共同既有红仍为
  `encoding` 未分批 ENAMETOOLONG、`host-composition` 缺 `projectKey`、`intermittent-tools`
  多 `agent/scope`，**新增红 0**，跳过 6 项一致（`newreds-compare.txt` /
  `newreds-npm-test.txt`）。首轮复跑曾出现 `real Electron: 目标已被 Electron 预建成纯缓存
  空壳时仍迁移旧 userData` 单次红（`newreds-npm-test-run1.txt`），单文件隔离复测 3/3 通过
  （`newreds-real-electron-retest.txt`），第二轮全量恢复 2019 过，按真实 Electron 环境波动
  归类，不列为新增红。
- 12KB 预算：17 工具 **12,287 / 12,288 B**，余 1 B（`newreds-budget.txt`）。
- 架构含变异 62/62（`newreds-arch.txt`）；定向 debug 9 文件 121 项：120 过 / 0 失败 /
  1 跳过（Windows POSIX 0600）（`newreds-targeted.txt`）。
- `check` 退出 0（20 s），`red` 6 项变异全部红（8 s），`expert` 2+1 且 17 工具 12,287 B
  （`newreds-check.txt` / `newreds-red.txt` / `newreds-expert.txt`）。
- `encoding.mjs` 6/6；编码文件集覆盖证明 `trackedCount=2922`、37 批（36×80 + 42）、
  missing=0、extra=0、顺序一致、`allCovered=true`（`newreds-encoding.txt` /
  `newreds-encoding-coverage.txt`）。
- SHA256 清单更新为 **57 项**，纳入本轮 `host/mcp-face.js`、`test/mcp-face.test.mjs`、
  `expert.mjs`、本报告与稳定的 `newreds-*` 证据；`sha256sum -c` 57/57 OK
  （`newreds-sha256.txt`）。`newreds-encoding.txt`、`newreds-encoding-coverage.txt`、
  `newreds-rereview3-independent.txt`、`newreds-rereview3-adapted.txt` 与
  `newreds-sha256.txt` 为运行后生成或自引用输出，不列入清单。
- `rereview3-independent` 原件的清单预检要求每条同时等于冻结 `d94a549` blob 与本轮工作
  副本；本轮 `host/mcp-face.js`、`expert.mjs` 已改动且新增文件不在 `d94a549`，原件按预期在
  清单预检失败（`newreds-rereview3-independent.txt`），未改复核员文件。适配副本仅把清单
  预检改为工作副本核对，跨版本场景与断言保持原件不变，退出 0
  （`newreds-rereview3-adapted.txt` / `newreds-rereview3-adapted.mjs`），确认本轮改动未影响
  旧版混合授权拒绝、清理撤权边界、撤销审计与普通授权路径。
- 结论：新增红 0，仅剩 main 同名的 3 项既有红与 6 项一致跳过；满足申请 ff 的条件，但本轮
  未执行 ff/push，等待 owner 授权。最终 HEAD 为本轮修复与验收提交，提交后工作区干净。

