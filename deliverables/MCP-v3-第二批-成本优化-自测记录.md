# MCP v3 第二批成本优化自测记录（`serial_read` `include` + `serial_raw_read` `mode:file`，item 78）

- 工作区：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/piddock`（WSL；Windows 工作树，分支 `piddock`）
- 起点/基线：`main` = `71ba9bb`（开工时 `git merge-base main HEAD` == `71ba9bb419ed0de94f326e74fdd7fa7fd66c1845`，自核通过）
- 依据：任务卡「MCP v3 成本优化——serial_read include 裁剪 + serial_raw_read mode:file（item 78）」；`deliverables/MCP-v3-技术方案.md` §2/§4（含本次修订记录）
- 结论：任务 A/B 均按冻结口径落地 —— `include` 默认 `both` 与旧回包逐字节相同，`text`/`events` 只在出口裁剪；`mode` 默认 `base64` 与所有错误不含宿主路径，仅显式 `mode:"file"` 返回会话三个 raw 文件的宿主本地绝对路径与同一份摘要；定向 99 条全绿；全量除基线既有 10 条环境失败外无新增；2 条变异均实际转红并 `cmp` 逐字节还原。

## 1. 变更摘要

### 1.1 代码

| 文件 | 变更 |
| --- | --- |
| `host/protocol.js` | 新增 L0 共享枚举 `SERIAL_READ_INCLUDE_VALUES = ['text','events','both']`、`SERIAL_RAW_READ_MODES = ['base64','file']`（`Object.freeze`，动作层/MCP/归档层共用一份，不重复抄数组）。 |
| `host/actions.js` | `P_SERIAL_READ` 新增可选 `include` 枚举校验（非法 → `session/validation-failed`，中文风格与现有参数一致）；`runSerialRead` 解构 `include = 'both'`，等待循环后用 `delete` 做出口裁剪（`text` 去 `events`，`events` 去顶层 `text`，`both` 不动）；`P_SERIAL_RAW_READ` 新增可选 `mode` 枚举校验；`runSerialRawRead` 仅在传入时把 `mode` 透传给归档层。 |
| `host/log-archive.js` | `readRaw` 参数新增 `mode = 'base64'` 并校验枚举（非法抛 `session/validation-failed`）；活跃与已关闭两条分支在摘要构建后、读取字节前按 `mode === 'file'` 转 `rawFileResult`：只回 `sessionId`/`mode`/`fileRef`/`streamBytes`/`persistedBytes`/`lostBytes`/`lostChunks`/`gaps`/`paths:{rawBin,rawIndex,rawMeta}`，路径取自已通过作用域与 realpath 校验的会话目录（`active.directory` 或归档解析目录），不读客户端路径；默认/base64 与错误消息路径零改动。 |
| `host/mcp-face.js` | 导入共享枚举；`serial_read` 描述补 `include` 语义，schema 新增 `include`（enum/default `'both'`）；`serial_raw_read` 描述补 `mode` 默认 `base64` 与显式 `mode:"file"` 返回宿主本地路径、路径仅本地 agent 用，schema 新增 `mode`（enum/default `'base64'`）；`toolArgumentProblem` 增加两处枚举校验（MCP 层非法 → `tool/invalid-arguments`）；`INSTRUCTIONS` 同步。 |
| `client.js` | 由 `node scripts/build-client.mjs` 重新生成（`host/protocol` 生成区新增 16 行枚举；该文件内联 `host/protocol` 生成区，不手改）。 |

### 1.2 测试

| 文件 | 变更 |
| --- | --- |
| `test/mcp-face.test.mjs` | `TOOL_PARAMETERS.serial_read` 加 `include`、`serial_raw_read` 加 `mode`；枚举守卫期望列表加入 `serial_read.include`、`serial_raw_read.mode`；新增用例 `tools: serial_read.include and serial_raw_read.mode enums keep the old defaults`（枚举值/默认值/可选性、合法值通过、非法值 `tool/invalid-arguments` 消息、非字符串类型错误、`rpcRequest` 透传并映射 `projectKey`）；描述/INSTRUCTIONS 关键词守卫补 `include`、`mode:"file"`、`local agent`。 |
| `test/raw-bytes.test.mjs` | 新增 3 条：① `include` 三值与缺省 `both` 旧回包深等值、`text` 只去 `events`、`events` 只去顶层 `text` 且 `events[].text` 逐行完整、`ACTION_PARAMS['serial.read'].include` 校验消息；② 活跃会话 `mode`：缺省/显式 `base64` 保持冻结 12 键且报文与 JSON 不含会话目录、`file` 精确键集无 `bytes`/无 base64 载荷、`paths` 等于 writer 目录下三个真实文件并 `statSync().isFile()`、计数与 base64 页一致、MCP 投影路径行为、`ACTION_PARAMS['serial.raw.read'].mode` 校验消息；③ 已关闭会话 `mode:file` 同样回真实存在文件（真实落盘后 `statSync`）、缺省/base64 无路径、`readRaw(..., mode:'paths')` 拒绝 `session/validation-failed`。 |
| `test/host-contract.test.mjs` | `SPEC_ACTION_PARAMS['serial.read']` 加 `['include','string',false]`、`['serial.raw.read']` 加 `['mode','string',false]`；malformed 表新增 `serial.read include:'none'` 与 `serial.raw.read mode:'paths'`，经真实 dispatcher 验 `session/validation-failed`。 |
| `test/raw-bytes.test.mjs`（既有 25 条） | 未改动既有断言，全部继续通过（M3-7 路径不泄露与 M3-10 冻结键集仍绿）。 |

### 1.3 文档

| 文件 | 变更 |
| --- | --- |
| `deliverables/MCP-v3-技术方案.md` | §0 摘要行 4 补 `mode:"file"` 说明；§2.1 补 `include` 语义/默认/非法码，§2.4 更新 `TOOL_PARAMETERS.serial_read` 并新增第 9 条，§2.5 补 `include` 守卫要点；§4.4 修订「不返回宿主机绝对路径」为「默认 `base64` 与所有错误绝不返回，仅显式 `mode:"file"` 返回」，参数表加 `mode`，补 `mode:"file"` 响应形状与安全边界；§4.6 补 `mode:"file"` 示例与注；§6.2 M3-7、§6.3 第 6 条同步口径；文末新增「修订记录」表（2026-12-16，理由：本地 agent 直接读文件、MCP 报文零字节）。 |
| `README.md` | MCP 工具段 `serial_read.events` 补 `include`；`serial_raw_read` 补 `mode` 两种形态/`paths` 与「仅在显式 `mode:"file"` 出现」；「`serial_raw_read` 的读取与安全边界」同步；末尾能力汇总补 `include` 与 `mode:"file"`。 |
| `docs/DETAIL.md` | 英文/中文「当前状态」中 `serial_read`/`serial_raw_read` 条目、英文/中文「AI 边界」段同步 `include` 与 `mode:file` 及宿主路径出现条件。 |

## 2. 契约验收对照

| 验收点 | 结果 | 依据 |
| --- | --- | --- |
| `include` 三值 `text`/`events`/`both`，默认 `both` 旧行为不变 | 通过 | `raw-bytes` 新用例 1；`mcp-face` 枚举/默认守卫；`host-contract` 参数表 |
| `text` 省 `events`、`events` 省顶层 `text`（`events[].text` 保持） | 通过 | `raw-bytes` 新用例 1 键集与逐字段深等值 |
| `include` 非法值 → `session/validation-failed`（不新增码）；MCP 层 `tool/invalid-arguments` | 通过 | `raw-bytes` 参数表消息；`host-contract` malformed 实测 dispatcher；`mcp-face` 新用例 |
| `mode` 默认 `base64` 与旧回包一致、无路径；非法值报错 | 通过 | `raw-bytes` 新用例 2/3（冻结键集、JSON 不含目录、`mode:'paths'` 拒绝） |
| 显式 `mode:"file"`：无 base64、返回真实存在文件（落盘后 stat）、路径在会话目录下、含同一份摘要 | 通过 | `raw-bytes` 新用例 2（活跃）/ 3（已关闭）的 `statSync`、键集、计数一致性断言 |
| 路径只在显式 `mode:"file"` 出现；默认 base64 与错误消息绝不含宿主路径 | 通过 | `raw-bytes` 新用例 + 既有 M3-7 断言；错误消息不含路径（`rawReadFailureMessage` 未改，`readRaw` 新错误仅含枚举名） |
| 作用域/解析不变：只按项目作用域、客户端不能传路径、raw 不可用沿用既有错误码 | 通过 | `readRaw` 仅新增 `mode` 校验与 `rawFileResult` 分支；目录来自已验证 `active.directory`/`#findSessionDirectory`；既有 M3-7/M3-9 用例全绿 |
| `/rpc serial.read` 形状除新参数外不变；全量契约守卫更新 | 通过 | `host-contract` 42 条全绿；`mcp-face` 29 条全绿 |

## 3. 定向测试

```text
$ node --test --test-isolation=none test/mcp-face.test.mjs test/raw-bytes.test.mjs test/host-contract.test.mjs
ℹ tests 99
ℹ pass 99
ℹ fail 0
```

（单独运行：`test/mcp-face.test.mjs` 29 pass / 0 fail；`test/raw-bytes.test.mjs` 28 pass / 0 fail（既有 25 + 新增 3）；`test/host-contract.test.mjs` 42 pass / 0 fail。）

## 4. 全量 `npm test`

WSL 环境注意：本工作树 `.git` 文件内是 Windows 路径（`gitdir: C:/...`），在 WSL 跑 git 系测试需导出 `GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/piddock` 与 `GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/piddock`。未导出时 `test/encoding.test.mjs` 的 3 条 git 用例因 `git check-attr`/`git ls-files` 退出 128 而红（纯环境）；导出后转绿。

第一次全量（未导出上述 git 环境）暴露 14 红：除基线 10 条外，3 条为上述 WSL git 环境，另 1 条 `client.js generated regions match their client-src sources` 为真实漂移（`host/protocol` 新增导出被内联进 `client.js`）——已运行 `node scripts/build-client.mjs` 重新生成（`client.js rebuilt: host/protocol`，+16 行），`test/client-src-drift.test.mjs` 转绿。

最终全量（导出 git 环境后重跑）：

```text
$ GIT_DIR=... GIT_WORK_TREE=... npm test
ℹ tests 1627
ℹ pass 1607
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
```

失败名单与基线 10 条逐条一致（无新增、无遗漏；`test/shell-mount.test.mjs` 未偶发红）：

| # | 测试名 | 归属 | 对比基线 |
| --- | --- | --- | --- |
| 1 | `dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过` | ensure-electron | 一致 |
| 2 | `已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪` | ensure-electron | 一致 |
| 3 | `版本一致 + 二进制在 → 不调用安装，结果 ok` | ensure-electron | 一致 |
| 4 | `重装后版本仍不对 → 结果失败，原因含实际版本与固定版本` | ensure-electron | 一致 |
| 5 | `composition: every registered action reaches a real dependency (no *-unavailable)` | host-composition | 一致 |
| 6 | `composition: profiles, guard and log settings are real files, not placeholders` | host-composition | 一致 |
| 7 | `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）` | serial-cli-launcher | 一致 |
| 8 | `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录` | serial-cli-launcher | 一致 |
| 9 | `serial_session open forwards presence options and permits an intermittent open without portPath` | intermittent-tools | 一致 |
| 10 | `the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields` | ssh-profile-client | 一致 |

## 5. 变异红证

备份到 `/tmp`，变异 → 定向测试实际转红 → `cp` 还原 → `cmp` 逐字节一致 + `sha256sum` 前后一致。

### 变异 1：`host/actions.js` 让 `include:"text"` 裁剪失效（等价于强制保留 `events`）

改 `runSerialRead` 出口：`if (include === 'text' && false) delete value.events;`

| 阶段 | sha256 |
| --- | --- |
| 原始 | `5152caba192c40e42b547c655d535bf3574fcf69812bd696cc2194d1342da270` |
| 变异后 | `50f43afc85b89d3ec0777137cbe2a506600f3d4c6675c6d96b06200ca271aed2` |
| 还原后 | `5152caba192c40e42b547c655d535bf3574fcf69812bd696cc2194d1342da270` |

- 红证：`node --test test/raw-bytes.test.mjs` → `tests 28 / pass 27 / fail 1`，失败 `include：缺省 both 与旧回包一致，text 只去 events，events 只去顶层 text`（`AssertionError`：`text` 响应键集多出 `events`）。
- 还原：`cmp host/actions.js /tmp/actions.js.bak` → OK；重跑 `raw-bytes` 28/28 绿。

### 变异 2：`host/log-archive.js` 把活跃会话 `mode` 分支写反（`mode === 'file'` → `mode !== 'file'`）

| 阶段 | sha256 |
| --- | --- |
| 原始 | `37bded0f1218705ac1cb5c9dfdec9cfad0357cf25c4df7afec00373f45d7528c` |
| 变异后 | `526c0d2d05738975b5451db44e52bcd9beed040c5473707ac782c4c777e78329` |
| 还原后 | `37bded0f1218705ac1cb5c9dfdec9cfad0357cf25c4df7afec00373f45d7528c` |

- 红证：`node --test test/raw-bytes.test.mjs` → `tests 28 / pass 25 / fail 3`，失败：
  - `M3-10 serial_read.raw 与 serial_raw_read / 归档摘要完全一致`（`serial_raw_read 的返回字段是冻结契约`）
  - `M3-7 安全：跨项目不可见，响应与错误里不出现宿主绝对路径`
  - `mode：缺省 base64 不回路径；显式 file 回真实存在的会话文件且不含 base64 字节（活跃会话）`（`缺省 mode 仍是冻结的 base64 页`）
- 还原：`cmp host/log-archive.js /tmp/log-archive.js.bak` → OK；重跑 `raw-bytes` 28/28 绿。

## 6. 遗留与备注

- 无功能遗留；接口形状除批准的 `include`/`mode` 外零变更，错误码零新增。
- `client.js` 是 `host/protocol.js` 生成区的构建产物，已用 `node scripts/build-client.mjs` 同步（漂移守卫绿）。
- 开工后 `main` 由 `71ba9bb` 前进到 `c64819f`（其他任务的 E7 修复/文档提交，非本单改动）；本单按开工自核基线 `71ba9bb` 提交，未 merge/rebase 其他分支（任务边界禁止 merge）。
- WSL 下运行全量测试需导出 `GIT_DIR`/`GIT_WORK_TREE`（见 §4），否则 `test/encoding.test.mjs` 的 3 条 git 用例为环境红；Windows 侧不受影响。
- `docs/ARCHITECTURE.md`/`CONTEXT.md` 未改（本单只要求方案 §2/§4、README/DETAIL 的 MCP 工具段同步）。
