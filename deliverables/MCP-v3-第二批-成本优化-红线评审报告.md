# 红线评审报告 · MCP v3 成本优化（item 78）

- 结论：🟢 通过（阻断项 0，非阻塞项 3）
- 评审范围：分支 `piddock@2d64015`（merge-base `71ba9bb`），diff `71ba9bb..2d64015`
- 评审对象：`piddock` @ `2d6401547f6f067f8ee70b507b0c95a7e0f85fce`
  - `ce11309b0beed3d4c40ddc3b341d4da01816dc5f` feat：`serial_read` 增加 `include` 裁剪，`serial_raw_read` 增加 `mode:"file"`
  - `2d6401547f6f067f8ee70b507b0c95a7e0f85fce` docs：同步契约与自测记录
  - 基线 / merge-base：`71ba9bb419ed0de94f326e74fdd7fa7fd66c1845`（已核对 `git merge-base main HEAD`）
  - diff 范围：12 文件 +575/−34（`git diff --stat 71ba9bb..2d64015`）
- 评审分支：`review/mcp-v3-cost`（自 `2d64015` 创建；本报告为其上唯一新增 docs-only 提交；未 push、未 merge）
- 评审方式：只读产品代码与文档；变异实验只在本评审工作区临时施加，逐次 `cp` 还原并用 `cmp` + `sha256sum` 证明字节一致；未改动其它工作区/分支
- 约束遵守：未启动/停止/重启桌面端或 Host；未运行 `npm start`/`ensure-electron`/shell smoke；未接触真实串口/真实设备；未执行 `git worktree repair/prune/remove`；未删除任何分支
- 环境：WSL2；git 访问需 `GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/goosefish`、`GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/goosefish`（仓库既有环境问题，见自测记录）

15 项红线全部通过；独立真实对象验证 8 组全过；2 条独立变异红证（覆盖 A、B 各一）先红后绿且逐字节还原；全量 `npm test` 为 **1627 tests / 1607 pass / 10 fail / 10 skipped**，10 条失败与基线名单逐条一致，无多无少。

契约冻结核对：owner 已批准修订 §4.4「不暴露宿主路径」，实现严格按修订口径——**只有显式 `mode:"file"`** 返回三个固定文件的宿主本地绝对路径；默认/base64 响应与所有错误消息均不含任何宿主路径（实测子串扫描 0 命中，见 B6/B9）。

## 一、阻断项

无。

- 未发现违反冻结契约、路径泄漏、返回形状破坏、错误码漂移、测试弱化或文档矛盾的问题。
- 未发现需要退回开发 worker 的缺陷；未修改任何产品代码。

## 二、非阻塞项

### N-1 `mode` 在动作层与归档层重复校验，错误文案语言不一致

- `host/actions.js:464-466`：`mode 必须是 base64/file 之一`（中文）；
- `host/log-archive.js:1598-1602`：`mode must be one of base64, file`（英文）。
- 生产路径上动作层 `P_SERIAL_RAW_READ.mode` 先拦截，MCP 层再由 `host/mcp-face.js:497-498` 统一为 `tool/invalid-arguments`，归档层英文消息实际只对内部直调可见（纵深防御）。不影响对外契约。
- 建议：若后续统一内部错误文案，可两处取同一常量；当前不阻塞。

### N-2 `rawFileResult` 直接拼路径返回，不复核三个文件的存在性/链接属性

- `host/log-archive.js:476-492` 用 `join(directory, RAW_*)` 直接构造 `paths`；
- 归档分支在返回前已做 `#findSessionDirectory` + realpath + `#isVerifiedChild` + 普通文件校验（`:1628-1649`），活跃分支直接信任宿主自建的 `writer.directory`（`:1421-1424`、`:1467`）。
- 实测活跃/已关闭两种会话下三个路径 `statSync().isFile()` 均为 true（见第三节「真实对象验证」），当前实现无误。
- 建议：保持「raw 写者开启即三文件齐备」这一不变量；若未来 meta/index 改为延迟落盘，需在 `rawFileResult` 或契约层补存在性说明。不阻塞。

### N-3 技术方案未显式说明 `mode:"file"` 下 `byteOffset`/`maxBytes` 不生效

- 实现：`mode:"file"` 在 `host/log-archive.js:1617,1673` 直接返回，`byteOffset`/`maxBytes` 仍会通过 `:1589-1597` 的取值校验，但不参与文件模式结果；
- `deliverables/MCP-v3-技术方案.md:646-667` 只写「不返回 `bytes`/`byteOffset`/…」，未明说分页参数在 file 模式下被忽略。
- 建议在 §4.4 或 README 的 `mode` 说明里加半句「file 模式忽略分页参数，仍按取值范围校验」。不阻塞。

## 三、逐条核对表（第三节 15 条 + 第四节验证）

| 项 | 检查点 | 结论 | 证据 |
|---|---|---|---|
| A1 | `include` 缺省 `both` 与旧回包逐字节相同 | 通过 | `host/actions.js:1038`（缺省 `both`）、`:1120-1124`（只在出口裁剪）；独立验证对 6 组参数与基线 `71ba9bb` 导出实现逐字段一致；`test/raw-bytes.test.mjs:1426`；变异 A 红证 |
| A2 | `text` 只去 `events`；`events` 只去顶层 `text`，`events[].text` 保留，其余字段不变 | 通过 | `host/actions.js:1122-1123`；`test/raw-bytes.test.mjs:1426-1480`；独立验证逐键核对（`nextCursor`/`lineCount`/`totalLines`/`dropped`/`raw` 均不变，后续请求不受影响） |
| A3 | 裁剪不影响 `waitMs` 等待循环与会话结束路径 | 通过 | `host/actions.js:1107-1124`：等待循环用完整 `value.lineCount` 判定，裁剪只在唯一成功出口；`session/aborted` 早退在裁剪前且为错误包；独立验证 `include:"text"` 下 `waitMs` 仍等到 3 行 |
| A4 | 非法 `include`：MCP 层 `tool/invalid-arguments`、动作层 `session/validation-failed`，顺序正确 | 通过 | `host/mcp-face.js:468`（类型/必填先行）→`:485-486`（`include` 在 `maxLines` 之后）；`host/actions.js:394-396`（校验表最后一项）；`test/mcp-face.test.mjs` malformed 表、`test/host-contract.test.mjs`；独立验证动作层实测 |
| A5 | MCP schema / 枚举 / TOOL_PARAMETERS / rpcRequest / 描述 / INSTRUCTIONS 一致 | 通过 | `host/mcp-face.js:205-210`（schema+enum+default）、`:181`/`:406-413`（描述与 INSTRUCTIONS）、`:530-565`（`rpcRequest` 同名透传）；`test/mcp-face.test.mjs:52`（`TOOL_PARAMETERS.serial_read` 含 `include` 且键集精确相等） |
| B6 | 默认/base64 形状冻结（12 键）且零路径泄漏（真实会话目录子串扫描） | 通过 | `host/log-archive.js:1618-1625`（默认分页分支）；`test/raw-bytes.test.mjs:629`（M3-10 冻结 12 键）；独立验证对默认与显式 base64 响应序列化后扫描 `sessionDir`/`projectDir`/日志根，0 命中；变异 B 使 M3-7/B-1 红 |
| B7 | `mode:"file"` 精确 9 键，无 `bytes`/`byteOffset`/`byteLength`/`nextOffset`/`eof`；3 路径 `statSync().isFile()` 且在会话目录下；计数器与 base64 一致 | 通过 | `host/log-archive.js:476-492`（9 键 + `paths`）；`test/raw-bytes.test.mjs:1482-1552`（活跃）、`:1554-1618`（已关闭）；独立验证实测 9 键、3 路径存在且为普通文件、`raw.bin` 内容与 base64 页一致、五项计数相等 |
| B8 | 路径只来自校验过的会话目录；`fileRef` 仍不透明 | 通过 | 归档分支 `host/log-archive.js:1628-1649`（项目 hash + realpath + `#isVerifiedChild` + 普通文件）；活跃分支来自宿主自建 `writer.directory`（`:1421-1424,1467`）；`fileRef` 仍为 `raw://<sessionId>/raw.bin`；独立验证断言路径前缀为会话目录 |
| B9 | 错误码冻结且消息无路径 | 通过 | `host/log-archive.js:461`（`rawReadFailureMessage` 固定文案+errno）及各错误分支；独立验证对 `session/not-found`（不存在/跨项目）、`session/validation-failed`（非法 mode，动作层与归档层）、`logs/raw-unavailable`、`logs/raw-not-found`、`logs/read-failed` 的 JSON 序列化扫描均无路径；`test/raw-bytes.test.mjs` B-1 两用例 |
| B10 | 活跃与已关闭会话都支持 `mode:"file"` | 通过 | 活跃分支 `host/log-archive.js:1608-1626`、归档分支 `:1628-1673`；`test/raw-bytes.test.mjs:1482,1554`；独立验证两种会话三文件均真实存在、meta 可读、计数正确 |
| C11 | 枚举单一来源 `host/protocol.js` + `Object.freeze` | 通过 | `host/protocol.js:181,189`；引用点 `host/actions.js:30-31,394-396,464-466`、`host/mcp-face.js:13-14,207,339,485-486,497-498`、`host/log-archive.js:10,1598`；client.js 内联同一常量 |
| C12 | `client.js` 由 `node scripts/build-client.mjs` 再生成 | 通过 | 重跑构建输出 `client.js generated regions already up to date`；构建前后 sha256 均为 `bc72cc5e4bdcee319db278db61d727b21d5aa2aa907f7a959ed2f5d8243c7543`；`git status --porcelain -- client.js` 为空 |
| C13 | 无测试弱化 | 通过 | `git diff 71ba9bb..HEAD -- test/` 的删除行仅为参数表/导入行扩展（`serial_read` 参数表补 `include`、`serial_raw_read` 补 `mode`、枚举守卫表补项），无断言删除或放宽；新增用例均为加强 |
| C14 | 文档一致 | 通过 | README.md（`include`、`raw` 安全边界、v0.4.0 摘要）、`docs/DETAIL.md`（两处）、技术方案 §2.1/§2.4/§2.5/§4.4/§4.6/§6.2/§6.3/修订记录（2026-12-16）均与实现一致；自测记录数字与本次实测一致 |
| C15 | diff 范围恰为 12 文件 | 通过 | `git diff --stat 71ba9bb..HEAD`：README.md、client.js、技术方案、自测记录、docs/DETAIL.md、host/actions.js、host/log-archive.js、host/mcp-face.js、host/protocol.js、test/host-contract.test.mjs、test/mcp-face.test.mjs、test/raw-bytes.test.mjs，共 12 文件 +575/−34 |

### 第四节独立验证记录

#### 1）真实对象验证（真会话目录 + 真文件）

评审自写独立脚本 `/tmp/review-verify/verify.mjs`（不入库），同时导入当前工作区实现与 `git archive 71ba9bb` 导出的基线实现 `/tmp/review-base-71ba9bb`，用真实临时目录、真实 `SerialSession`（仅串口 transport 为桩，不涉硬件）、真实 `RawTransport`/`RawLogWriter`/`SerialLogArchive` 落盘。8 组检查 **全部通过（ALL 8 CHECKS PASSED）**：

1. 缺省/显式 `both` 与基线实现逐字段一致（6 组参数）；
2. `text`/`events` 裁剪键集正确，`events[].text` 保留，`raw`/计数不变，后续请求不受影响；
3. `include:"text"` + `waitMs` 仍正常等待（3 次快照后 `lineCount:3`）；
4. 活跃真实会话：缺省响应与基线逐字节一致、零路径泄漏、base64 冻结 12 键、显式 base64 与缺省相等、file 模式精确 9 键且无 base64 载荷、3 路径等于 writer 目录 join 且 `statSync().isFile()`、`raw.bin` 内容一致、计数与 base64 页相等、MCP 投影保留 `paths`；
5. 错误码与无路径：不存在会话、跨项目（覆盖 `ctx.scope.projectKey`）、非法 `mode`（归档层与动作层）消息 JSON 中均无路径；
6. `logs/raw-unavailable` 与构造的无 raw 会话 `logs/raw-not-found` 消息扫描无路径；
7. 已关闭/归档会话 `mode:"file"`：3 路径真实存在、meta 可读、计数正确；
8. `ACTION_PARAMS` 的 `include`/`mode` 合法值与非法值行为正确。

#### 2）独立变异红证 ≥2

覆盖 A、B 各一条，见第四节。

#### 3）全量 `npm test`

见第五节。

#### 4）生产路径盘问

- **真文件**：`test/raw-bytes.test.mjs:1482,1554` 经 `attachLogPersister` 落真实会话目录，用 `fs.readFileSync`/`fs.statSync` 直接核对磁盘文件；mock 仅限串口 transport（无真实设备，符合约束）。
- **真 dispatcher**：`test/mcp-face.test.mjs` 使用真实 `TOOLS`/`toolArgumentProblem`/`rpcRequest`/`mcpResult`，`test/host-contract.test.mjs` 使用真实 `ACTION_PARAMS`，非手写副本。
- **错误生产行为会变红**：变异 A（缺省 `include` 错）→ 新增 include 用例 + M3-10 红；变异 B（缺省 `mode` 错）→ 11 条红，含既有 M3-7、B-1 路径安全用例。证明断言咬得住真实回归。
- **无测试专用分支**：`git diff 71ba9bb..HEAD -- host/ client.js` 中无 `NODE_ENV`/`process.env`/`isTest`/`__test` 新增分支。

#### 5）git 状态

- 评审分支 `review/mcp-v3-cost` 自 `2d6401547f6f...` 创建；变异全部还原后 `git status --porcelain` 为空；
- 本报告作为该分支唯一新增 docs-only 提交；产品提交 `ce11309`/`2d64015` 未被改写；未 push、未 merge。

## 四、变异红证记录（sha256 + 红→还原证据）

所有变异只在评审工作区临时施加；每次先备份到 `/tmp/review-mutation/`，记录三处 sha256，变异后跑聚焦套件，`cp` 还原后 `cmp` 字节比对并复跑。

| 变异 | 位置 | 基线 sha256 | 变异后 sha256 | 红证结果 | 还原后 |
|---|---|---|---|---|---|
| A：`include` 缺省 `both` → `text` | `host/actions.js:1038` | `5152caba192c40e42b547c655d535bf3574fcf69812bd696cc2194d1342da270` | `2bbc45c30ef8512c68b65cfebdcf9f5258b6ba98578612c3d3fa64afee4afc35` | `test/raw-bytes.test.mjs`：28 tests / 26 pass / **2 fail** | sha256 回到 `5152caba…`，`cmp` 一致；复跑 28/28 |
| B：`mode` 缺省 `base64` → `file` | `host/log-archive.js:1584` | `37bded0f1218705ac1cb5c9dfdec9cfad0357cf25c4df7afec00373f45d7528c` | `10e656726ce4f7c141f6439e8fcf3ca1b55d51a3c487fa27dcee13b132367519` | `test/raw-bytes.test.mjs`：28 tests / 17 pass / **11 fail** | sha256 回到 `37bded0f…`，`cmp` 一致；复跑 28/28 |

变异 A 红证失败名：

```text
✖ include：缺省 both 与旧回包一致，text 只去 events，events 只去顶层 text
✖ M3-10 serial_read.raw 与 serial_raw_read / 归档摘要完全一致
```

变异 B 红证失败名（11 条，含既有路径安全用例）：

```text
✖ B-1 安全：logs/read-failed 的动作与 MCP 回包都不带宿主绝对路径（lstat/修复/分页读三处）
✖ B-1 安全：真实 EACCES 的 fs 错误同样不进动作与 MCP 回包
✖ M3-10 serial_read.raw 与 serial_raw_read / 归档摘要完全一致
✖ M3-3 每会话上限：只写前缀，余下计 lost/gap/truncated，文本日志继续
✖ M3-5 已关闭会话读取前先修复：坏索引不许挡住 raw 读取
✖ M3-6 容量：raw 字节计入项目容量，最旧的已收尾会话按整目录淘汰
✖ M3-7 安全：跨项目不可见，响应与错误里不出现宿主绝对路径
✖ M3-8 分页：byteOffset/maxBytes/nextOffset/eof 按文件偏移逐页推进
✖ mode:file 对已关闭会话同样回真实文件；缺省 base64 仍无路径
✖ mode：缺省 base64 不回路径；显式 file 回真实存在的会话文件且不含 base64 字节（活跃会话）
✖ 异常：raw.bin 读 IO 错误按 logs/read-failed 透出，不崩宿主
```

附加生成性验证（非变异）：`node scripts/build-client.mjs` 重跑前后 `client.js` sha256 均为 `bc72cc5e4bdcee319db278db61d727b21d5aa2aa907f7a959ed2f5d8243c7543`，工具自报已是最新，`git status` 无改动——证明 `client.js` 由脚本生成而非手改。

## 五、全量结果（1627/1607/10/10，失败名对照基线）

命令（glob 口径，与 `package.json:14` 一致）：

```bash
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/goosefish \
GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/goosefish \
npm test    # node --test --test-isolation=none "test/*.test.mjs"
```

结果：

```text
ℹ tests 1627
ℹ pass 1607
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
```

与基线逐条对照（无多、无少）：

| 基线组 | 数量 | 实际失败用例（file:line） | 一致 |
|---|---|---|---|
| ensure-electron | 4 | `test/ensure-electron.test.mjs:59` 版本一致 + 二进制在 → 不调用安装，结果 ok；`:66` dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过；`:75` 已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪；`:89` 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 | ✅ |
| host-composition | 2 | `test/host-composition.test.mjs:161` composition: every registered action reaches a real dependency (no \*-unavailable)；`:305` composition: profiles, guard and log settings are real files, not placeholders | ✅ |
| serial-cli-launcher | 2 | `test/serial-cli-launcher.test.mjs:292` serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录；`:673` serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半） | ✅ |
| intermittent-tools | 1 | `test/intermittent-tools.test.mjs:95` serial_session open forwards presence options and permits an intermittent open without portPath | ✅ |
| ssh-profile-client | 1 | `test/ssh-profile-client.test.mjs:117` the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields | ✅ |

- 跳过 10 条均为环境项：4 条 named pipes（沙箱不可用）、2 条 `@real-device`（无真实设备）、2 条 `@real-ssh`（无真实 SSH 凭据）、1 条 Windows 真实子进程 skip、1 条 `0600` 权限用例（与既有基线一致）。
- 已知偶发 `test/shell-mount.test.mjs` 本次未失败，无需单跑复验。
- 聚焦套件（`test/raw-bytes.test.mjs` + `test/mcp-face.test.mjs` + `test/host-contract.test.mjs`）在评审开始与全部变异还原后均 **99 tests / 99 pass / 0 fail**；`test/raw-bytes.test.mjs` 单文件在两次还原后均 28/28。

## 附：可复现命令

```bash
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/goosefish
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/goosefish
cd "$GIT_WORK_TREE"

# 范围与分支
git merge-base main HEAD            # 71ba9bb419ed0de94f326e74fdd7fa7fd66c1845
git diff --stat 71ba9bb..HEAD       # 12 files, +575 -34

# 生成性验证
sha256sum client.js && node scripts/build-client.mjs && sha256sum client.js

# 聚焦套件
node --test --test-isolation=none test/raw-bytes.test.mjs test/mcp-face.test.mjs test/host-contract.test.mjs

# 全量（glob 口径）
npm test
```
