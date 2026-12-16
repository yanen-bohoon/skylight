# MCP v3 第二批自测记录（原始字节导出 serial_raw_read / serial_read.raw）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\fulmar`（分支 `fulmar`）
- 起点/基线：`b17f8d5`（`main` = `fulmar` = `b17f8d5`，交付前 `git merge-base main HEAD` 复核）
- 依据：`deliverables/MCP-v3-技术方案.md` §4（4.1–4.6）、§5.4、§6.1 D3、§6.2 D3（M3-1…M3-10）、§6.3；第一批自测记录（工具/动作口径与测试风格）
- 结论：冻结契约全部落地 —— `serial_raw_read` 为第 12 个 MCP 工具、`serial.raw.read` 为第 41 个动作；raw 默认开启、每会话 256 MiB 上限、项目容量与文本日志共用、跨项目不可见；异常路径（overflow/cap/backpressure/崩溃修复/prune/穿越/链接/open-write-read 失败）均有可复现用例；M3-1…M3-10 变异全部按预期转红并逐字节还原；全量测试除基线既有 10 条失败外无新增，`build-client` 零差异。红线评审（`review/mcp-v3-raw`）提出的 B-1/B-2 阻塞项已在本分支返工，证据见 §7。

## 1. 变更摘要

### 1.1 新增

| 文件 | 内容 |
| --- | --- |
| `host/raw-log.js`（新增，786 行） | `RawLogWriter`：独立队列、逻辑流偏移 `streamOffset` 与文件偏移 `fileOffset`、`raw.bin` 前缀写入、`raw.index.ndjson` 批记录 `{t,o,f,l}`、`raw.meta.json` 冻结字段、256 KiB/64 KiB 高低水位与 8 MiB 硬上限、回压回调、fsync 定时器、丢失计数与 `gaps` 合并、关闭 drain；`repairRawFiles` 崩溃修复（只接受连续索引前缀、截断坏行/未索引尾部、重算计数）；`readRawRange` 按请求长度读取；`resolveRawLogSettings` 环境开关/上限解析。 |
| `test/raw-bytes.test.mjs`（新增，1422 行 / 25 条） | 覆盖开关默认值、M3-1…M3-10 变异口径、异常错误码、失败隔离与安全隔离；含 B-1 路径不泄露两条与 B-2 丢失记账一条（§7）。 |
| `deliverables/MCP-v3-第二批-raw-自测记录.md` | 本记录。 |

### 1.2 修改

| 文件 | 变更 |
| --- | --- |
| `host/serial-session.js` | 新增 `setRawPersister` / `getRawStatus`；`#handleData` 在累计 RX 后、`LineAssembler.push` 前同步调用 raw 收集（单行钩子，异常吞掉不影响串口读取）；`#reportReadOverflow` 把回压丢读计入 `noteStreamLoss`。文本路径语义未改。 |
| `host/log-archive.js` | 会话打开时在行写入器之后打开 raw 写入器（失败只记 `{writer:null, failure}`，绝不让会话/文本日志失败）；关闭时先收 raw；`rawPersisterOf`、`rawSummary`（冻结 7 字段 / `disabled|open-failed`）、`readRaw`（参数校验、活动/已关闭会话、realpath + `#isVerifiedChild` 防穿越/链接、读前修复、分页空页语义）；`directFileBytes` 计入 raw 字节（项目容量口径）；prune 仍按整会话目录删除；`DEFAULT_LOG_FILE_SYSTEM` 补 `truncate`（崩溃修复需要）。 |
| `host/log-persister.js` | `attachLogPersister` 传入 `onRawBackpressure`（hold/release `'raw-persist'`，与行写入器令牌独立）；挂上行写入器后调用 `session.setRawPersister(archive.rawPersisterOf(sessionId))`，仍保证在 `session.open()` 之前。 |
| `app/services.mjs` | 生产接线：`resolveRawLogSettings(process.env)`，把 `rawEnabled` / `rawMaxBytesPerSession` 传给归档；非法值打印 `[serial-raw]` 告警。 |
| `host/actions.js` | `serial.read` 返回增加 `raw: session.getRawStatus()`（无 raw 时回退 `disabled`）；新增 `serial.raw.read` 动作、参数表与薄处理器 `runSerialRawRead`（复用归档 `readRaw`，IO 失败映射 `logs/read-failed`）；导出 `runSerialRead` / `runSerialRawRead` 供测试直接调用。 |
| `host/protocol.js` | `ACTION_NAMES.SERIAL` 追加第 7 项 `serial.raw.read`；动作总数 40 → 41（`A3+B6+C7+D8+E6+F11`），事件数不变。`MCP_SERVER_VERSION` 保持 `0.3.0`，`PROTOCOL_VERSION` 保持 2。 |
| `host/mcp-face.js` | 工具 11 → 12，追加 `serial_raw_read`（最后一位）；`TOOL_ACTIONS.serial_raw_read = ACTION_NAMES.SERIAL[6]`；参数 `project/sessionId/byteOffset/maxBytes` 与范围校验；`serial_read` 描述同步 `raw` 摘要。 |
| `client.js` | 仅由 `node scripts/build-client.mjs` 重新生成（`SERIAL` 7 项、动作数 41、注释变化，+11/−3），无手写改动。 |
| 计数/契约测试 | `test/mcp-face.test.mjs`（27 条）、`test/mcp-proxy.test.mjs`、`test/host-contract.test.mjs`、`test/host-entry.test.mjs`、`test/architecture.test.mjs`、`test/architecture-guards.mjs`、`test/architecture-guard-mutations.test.mjs`、`test/serial-events.test.mjs` 按 12 工具 / 41 动作更新；旧 `serial_read` 字段、`serial.snapshot`、`ssh.read` 零影响断言保留。 |
| 文档 | `README.md`、`CONTEXT.md`、`docs/ARCHITECTURE.md`、`docs/DETAIL.md`：12 工具 / 41 动作、raw 文件格式与生命周期、回压/丢失、失败隔离、`serial_raw_read` 安全边界与两个环境变量。 |

## 2. 冻结契约逐条验收

### 2.1 Owner 决策

| 验收项 | 落地 | 证据 |
| --- | --- | --- |
| raw 默认开启，`DSH_SERIAL_RAW_ENABLED=0` 关闭 | `resolveRawLogSettings`：缺省/空串为开，仅 `0` 关 | `raw 开关：默认开、0 才关、非法值告警后按默认` |
| 每会话 256 MiB（`DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION`，默认 268435456） | 常量 + 环境解析；达到上限后只写前缀、`truncated:true`，文本日志继续 | `M3-3 每会话上限…`（cap=8 的缩小版） |
| 项目容量复用 `DSH_SERIAL_LOG_PROJECT_MAX_BYTES`，与文本共用；prune 删整目录；活动会话不删 | `directFileBytes` 统计目录内所有普通文件（含 raw）；prune 沿用整目录删除与 `.writing` 保护 | `M3-6 prune…`、`M3-6 容量：raw 字节必须计入项目容量` |
| 无项目白名单；信任显式 `project`；跨项目不可见 | 归档/摘要/读取一律以 `projectKey` + `projectScopeHash` 定位；跨项目按 `session/not-found` / `disabled` | `M3-7 安全：跨项目不可见…` |

### 2.2 存储布局与生命周期（§4.2）

| 验收项 | 落地 | 证据 |
| --- | --- | --- |
| `raw.bin` 只含 RX 原始字节，不解码/不去壳/不截断；不含 TX、flash、workflow 行 | `#handleData` 只把 transport 收到的 chunk 交给 raw；`RawLogWriter.append` 直接 `Buffer.from(chunk)` | `M3-1 raw.bin 与 RX chunk 逐字节相等…`（含启动首包、非法 UTF-8、TX/workflow 排除） |
| `raw.index.ndjson` 每批一行 `{t,o,f,l}` | `#drainLoop` 先写 bin 再写索引，`o` 为逻辑流偏移、`f` 为文件偏移 | `M3-2 raw 单独成文件…`（索引键与连续性） |
| `raw.meta.json` 字段冻结 | 仅 `version/sessionId/enabled/streamBytes/persistedBytes/lostBytes/lostChunks/gaps/truncated/repairedBytes/createdAt/updatedAt/closedAt`，按需出现 | `M3-2`（精确对象断言） |
| 挂接早于 `session.open()`；`#handleData` 先累计、再 raw、再 `LineAssembler.push` | `attachLogPersister` 顺序 + `#appendRaw` 单行钩子 | `M3-1`（boot 首包不丢）、`M3-2`（行日志格式不变） |
| 关闭时两个写入器都 drain + fsync；raw 不 gzip、不轮转 | `closeSession` 先 `raw.close()`（flush→fsync→写 `closedAt`→关句柄）再收行；gzip 只作用于 lines | `M3-2`、`M3-3`、`M3-9` |
| 崩溃修复：丢尾部坏索引、校验 `f+l<=raw.bin`、截未索引尾巴进 `repairedBytes`、重算计数 | `repairRawFiles` 只接受连续索引前缀（`f===expectedFile`、`l>0`、`o>=streamEnd`、`f+l<=binSize`、完整换行） | `M3-5 崩溃修复…`、`M3-5 已关闭会话读取前先修复…` |

### 2.3 丢失与回压（§4.3/§4.5）

| 验收项 | 落地 | 证据 |
| --- | --- | --- |
| `streamOffset` 含丢失字节；无丢失时 `streamOffset===persistedBytes` | 丢失/截断都推进逻辑偏移并记 `gaps` | `M3-3`（stream 11 / persisted 8 / lost 3 / gap `{8,3}`） |
| 队列高 256 KiB / 低 64 KiB / 硬顶 8 MiB；`holdReading('raw-persist')` / `releaseReading`；与行令牌独立 | `RawLogWriter` 高水位回调；排空到低水位释放；硬顶整块丢弃 | `M3-4 回压…`、`M3-3 队列硬上限…` |
| 队列溢出、达到上限、未开启/打开失败、回压丢读都计入 `lostBytes/lostChunks` 并写 `gaps` | `#recordLoss` 合并相邻 gap；`#reportReadOverflow` 走 `noteStreamLoss` | `M3-3`、`M3-4 回压丢读…` |
| 达到上限 `truncated:true`，文本日志继续 | `append` 只收前缀，余下记丢失 | `M3-3`（文本行 `AAAAABBBBB` 完整） |

### 2.4 失败隔离

| 验收项 | 落地 | 证据 |
| --- | --- | --- |
| raw 打开/写入失败只影响 raw：`serial_read.raw.available:false`、`serial_raw_read` 报 `logs/raw-unavailable` | 归档打开/关闭 raw 均 try/catch；写入失败 `#fail` 停 raw 并计数 | `M3-9 失败隔离：raw 打开失败…`、`M3-9 失败隔离：raw 写失败…` |
| 不许拖垮会话打开、文本日志；不许向文本日志注入错误行 | 行写入器独立；raw 失败不写 lines | 同上（`connected`、`lines BEFORE/AFTER` 均落盘） |

### 2.5 MCP 面（§4.4 冻结）

| 验收项 | 落地 | 证据 |
| --- | --- | --- |
| `serial_read.raw` 摘要 7 字段 `available/fileRef/streamBytes/persistedBytes/lostBytes/lostChunks/gaps`；不可用 `{available:false, reason:'disabled'\|'open-failed'}` | `SerialSession.getRawStatus` / `SerialLogArchive.rawSummary` 返回同一冻结对象 | `M3-10 serial_read.raw 与 serial_raw_read / 归档摘要完全一致` |
| 新工具 `serial_raw_read` 为第 12 个，`TOOL_ACTIONS = SERIAL[6]`，`tools/list` 顺序在 `serial_wait` 后 | `mcp-face.js` TOOLS/TOOL_ACTIONS；`protocol.js` 动作表 | `mcp-face.test.mjs`、`mcp-proxy.test.mjs`、`host-contract.test.mjs`、`architecture.test.mjs` |
| 参数 `project/sessionId/byteOffset(默认 0, ≥0 整数)/maxBytes(默认 65536, 1..1048576)` | `P_SERIAL_RAW_READ` + MCP schema/交叉校验 | `M3-8 边界…`（-1/1.5/'0'/0/MAX+1/1.5/'64' 全拒） |
| 返回 `{ok:true, sessionId, fileRef, byteOffset, bytes, byteLength, nextOffset, eof, streamBytes, persistedBytes, lostBytes, lostChunks, gaps}`；`nextOffset=byteOffset+byteLength`；越界空页 `eof:true` 不报错 | 归档 `#rawPage` + 动作薄处理器 | `M3-8 分页…`、`M3-10`（精确键集合） |
| 错误码 `session/not-found`、`logs/raw-not-found`、`logs/raw-unavailable`、`logs/read-failed`、`session/validation-failed`；MCP 失败信封保留 `isError`/`mcpErrorCode` | 归档错误 + `serviceFailure` | `异常：raw.bin 被清理/不存在…`、`异常：raw.bin 读 IO 错误…`、`M3-7`、`M3-8 边界`、`M3-9`、`raw 未启用…` |
| 安全：不泄露宿主绝对路径/日志根/目录名；`fileRef` 仅由 sessionId 解析；拒绝 `..`/绝对路径/客户端路径；活动与已关闭会话都可按项目令牌读 | `isSafeLogSegment`、`#findSessionDirectory`、realpath + `#isVerifiedChild`、lstat 普通文件 | `M3-7` 三条（穿越、跨项目无路径、符号链接） |
| 版本不变：`MCP_SERVER_VERSION 0.3.0`、`PROTOCOL_VERSION 2` | 未改动 | `architecture.test.mjs`、`mcp-face.test.mjs` |

## 3. 异常场景

| 场景 | 预期 | 用例 |
| --- | --- | --- |
| raw 未开启（`DSH_SERIAL_RAW_ENABLED=0`） | 无 `raw.bin`；`serial_read.raw={available:false,reason:'disabled'}`；`readRaw` → `logs/raw-unavailable` | `raw 未启用…` |
| raw.bin 打开 EACCES | 会话仍 connected；文本日志落盘；raw 报 `open-failed`；读取/动作 → `logs/raw-unavailable` | `M3-9 …打开失败…` |
| raw.bin 写入 ENOSPC | raw 停写并计丢（写入批次 + 写 IO 窗口内新入队字节都计入，`streamBytes = persistedBytes + lostBytes`）；`lines.ndjson` 前后行都落盘；会话仍 connected | `M3-9 …写失败…`、`B-2 写失败…` |
| raw.bin 被 prune/清理 | `logs/raw-not-found` | `异常：raw.bin 被清理/不存在…` |
| 会话不存在/跨项目 | `session/not-found`（不暴露是否存在） | 同上、`M3-7 跨项目…` |
| raw.bin 读 EIO / 读前 lstat、修复失败 | `logs/read-failed`，宿主不崩；对外 message 固定为 `Raw byte read failed (<errno>)`，动作结果与 MCP 回包均不含宿主绝对路径 | `异常：raw.bin 读 IO 错误…`、`B-1 安全…` 两条 |
| 半行索引 / 错位记录 / `f+l>bin` / 合法 JSON 无换行 / 未索引尾巴 | 截回最后一条完整记录，尾部计入 `repairedBytes` | `M3-5` 两条 |
| 达到会话上限 / 队列硬顶 | 只写前缀或整块丢弃，但 `lostBytes/lostChunks/gaps` 必须记账 | `M3-3` 两条 |
| 路径穿越 / 非法 sessionId | `session/validation-failed` | `M3-7 穿越…` |
| raw.bin 被替换为符号链接 | 按无 raw 处理（`logs/raw-not-found`），绝不顺链读项目外 | `M3-7 符号链接…` |
| 分页边界（offset=persisted、offset 超前、末页不足 maxBytes） | 空页 `eof:true`；`nextOffset` 精确；不整文件读取 | `M3-8 分页…` |

> 说明：`gaps` 在摘要/读取结果中按 `{streamOffset,bytes}` 输出；`meta.json` 崩溃修复后合并索引与 meta 的丢失区间。

## 4. 测试结果

### 4.1 定向

```
node --test test/raw-bytes.test.mjs      → 25 pass / 0 fail（原 22 条 + 返工 B-1 两条、B-2 一条）
node --test raw-bytes + mcp-face + host-contract + host-entry + mcp-proxy + serial-events + encoding + architecture + architecture-guard-mutations → 189 pass / 0 fail
node --test test/mcp-face.test.mjs       → 27 pass / 0 fail
node --test test/encoding.test.mjs       → 6 pass / 0 fail
node scripts/build-client.mjs            → client.js generated regions already up to date（零 diff）
node --check（raw-log / log-archive / log-persister / serial-session / actions / mcp-face / protocol / services / raw-bytes.test / client.js）→ 全部通过
```

### 4.2 全量

```
npm test
→ tests 1620 / pass 1600 / fail 10 / skipped 10（duration_ms 292891）
```

失败项与起点基线完全一致，无新增失败（10 条均为环境既有）：

- `ensure-electron` 4 条：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`
- `host-composition` 2 条：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`
- `serial-cli-launcher` 2 条：`serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`、`serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）`
- `intermittent-tools` 1 条：`serial_session open forwards presence options and permits an intermittent open without portPath`
- `ssh-profile-client` 1 条：`the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields`

基线对照：`b17f8d5` 为 1595 / 1575 pass / 10 fail / 10 skipped；本批新增 25 条 raw 用例，全部通过。返工后的 1620 / 1600 / 10 / 10 与“基线 + 25”逐项一致，失败名单不变。

## 5. 变异红证明（M3-1…M3-10，全部还原）

做法：源文件备份到 `/tmp/m3-mutation-backup`，驱动脚本 `/tmp/run_m3_mutations.py` 逐条做最小变异 → 跑对应测试确认转红（日志在 `/tmp/m3-mutation-logs`）→ `cp` 还原 → `cmp` 校验字节一致；M3-8 的第二种变异（整文件读取）用同一流程手工补跑。最终 `cmp` 全部通过；工作树 `grep "MUTATED|M3-.*变异"` 无残留。

| 编号 | 改了什么 | 转红用例 | 关键失败 | 还原 |
| --- | --- | --- | --- | --- |
| M3-1 | `RawLogWriter.append` 把 chunk 先 `toString('utf8')` 再 `Buffer.from` | `M3-1 raw.bin 与 RX chunk 逐字节相等…`（连带 `M3-2 raw 单独成文件…`） | 非法 UTF-8 字节被替换，等待超时/字节不等 | cmp OK |
| M3-2 | `RawLogWriter.close()` 往 `lines.ndjson` 追加 `{"raw":"MUTATED"}` 行 | `M3-2 raw 单独成文件…` | `lines.ndjson 行格式不许被 raw 改动` | cmp OK |
| M3-3 | 删除达到上限时对余下字节的 `#recordLoss` | `M3-3 每会话上限…`、`M3-3 队列硬上限…` | `lostBytes 1 !== 3`、`lostChunks 0 !== 100` | cmp OK |
| M3-4 | `onRawBackpressure` 改为 no-op（不 hold/release） | `M3-4 回压…` | `raw 队列过 256 KiB 必须按住读取` | cmp OK |
| M3-5 | `repairRawFiles` 跳过索引截断（保留半行/坏记录） | `M3-5 崩溃修复…`、`M3-5 已关闭会话读取前先修复…` | `半行必须被截回上一条完整记录`、`读前必须把坏索引修好` | cmp OK |
| M3-6 | `directFileBytes` 排除 `.bin` 文件 | `M3-6 容量…` | `raw 字节必须计入项目容量`（`0 !== 1`） | cmp OK |
| M3-7 | 删除 `readRaw` 的 `isSafeLogSegment(sessionId)` 校验 | `M3-7 安全：路径穿越…` | `sessionId ".." 必须被拒` | cmp OK |
| M3-8 | `#rawPage` 强制 `const offset = 0` | `M3-8 分页…` | 每页都从 0 开始，`byteOffset/nextOffset` 不符 | cmp OK |
| M3-8（整文件读取） | `#rawPage` 忽略 `maxBytes`（`length = persistedBytes - offset`） | `M3-8 分页…` | 首屏 `actual ['0123456789',10,10,true]` vs `expected ['0123',4,4,false]` | cmp OK |
| M3-9 | 两处同步去掉 raw 打开失败的 catch（raw 写入器与归档各一处），让异常上抛 | `M3-9 失败隔离：raw 打开失败…` | `日志挂接必须成功（raw 打开失败也不许拖垮行日志）` | 两文件均 cmp OK |
| M3-10 | `serial_read` 的 `raw` 摘要固定返回 `{available:false,reason:'disabled'}` | `M3-10 serial_read.raw 与 serial_raw_read…`（连带 `M3-9 …打开失败…` 的摘要断言） | 正常会话 `serial_read.raw` 与归档/读取结果不一致 | cmp OK |

补充说明：

- M3-8 跑了两种变异：偏移归零（分页游标错）与忽略 `maxBytes`（一次性整文件读取），均由分页用例的首字节数/`byteLength` 断言转红。
- M3-7 的“泄露绝对路径”此前只由跨项目用例的**成功回包** JSON 全文断言覆盖；错误分支只断言了码。评审 N-4 指出该表述不准确，返工已补 B-1 两条（lstat / 读前修复 / 分页读三处注入 + 真实 EACCES），错误分支同样断言动作结果与 MCP 回包全文，并对“恢复原始 error message”做变异转红，见 §7。
- M3-9 需要两处协同变异才能穿透隔离（单改一处仍会被另一层 catch 兜住），已按两文件分别备份/还原/`cmp`。
- M3-10 的变异同时打红了 M3-9 的 `open-failed` 摘要断言，属于预期连带。

## 6. 未覆盖 / 遗留

1. **旧入口不采集 raw（显式边界）**：生产只在 `app/services.mjs` 按环境变量启用 raw。仓库内遗留的 `index.js` 入口**会**创建 `SerialLogArchive` 并 `setLogArchive`（`index.js:61-77`），但未传 `rawEnabled` / `rawMaxBytesPerSession`；归档构造器默认 `rawEnabled:false`（便于旧测试/嵌入方显式开启），所以旧入口不采集 raw、也不暴露 `serial.raw.read`。是否给旧入口补两行接线属后续决策，不在本卡范围。生产默认由 `resolveRawLogSettings` 为开，并非“默认关闭”。
2. **无 UI 消费**：本卡只要求 MCP/宿主面，桌面壳未展示 raw 下载/预览；`fileRef` 已冻结为 `raw://<sessionId>/raw.bin`，后续 UI 可直接复用。
3. **panic 地址还原仍未启用**（第一批遗留，与本卡无关）。
4. **M3-9 的读失败**（`logs/read-failed`）由新增异常用例 + 返工 B-1 两条覆盖，B-1 变异已补（不在 M3-1…M3-10 列表内，见 §7）。
5. **全量 10 条基线失败**为环境既有，未通过修改无关测试掩盖；退出码 1 仅由这 10 条导致。
6. **N-1（评审非阻塞）**：`SerialLogArchive.rawSummary` 没有生产调用方（生产摘要走 `SerialSession.getRawStatus`），仅测试使用；下一批清理时删除或标注为测试辅助，测试直接比对 `getRawStatus`。
7. **N-2（评审非阻塞）**：raw 读取上限存在两份字面量 —— `host/mcp-face.js` 的 `65536/1048576` 与 `host/raw-log.js` 的常量（actions 引用常量）。因 mcp-face 只依赖 L0，下一批把两个常量落到 `host/protocol.js` 后三处引用，消除漂移风险。
8. **N-5（评审非阻塞）**：`RawLogWriter.dispose()` 清空队列但不记丢失；这是插件卸载路径，之后没有消费者读 stats，影响有限。下一批二选一：把剩余 `queuedBytes` 记入 lost，或注释写明卸载路径不承诺计数。

## 7. 红线评审返工（B-1 / B-2）

评审报告：`review/mcp-v3-raw` 分支的 `deliverables/MCP-v3-第二批-raw-红线评审报告.md`（评审 HEAD `5cb63ee`），被评 HEAD `1c02cfe`。按“新增提交、不改写历史”在本分支返工；范围仅 B-1/B-2、对应测试与本文档更正（N-3、N-4），N-1/N-2/N-5 只登记（§6 第 6–8 条），未改代码。

### 7.1 B-1 `logs/read-failed` 泄露宿主绝对路径

- **修复**：新增 `rawReadFailureMessage()`（`host/log-archive.js:458`），对外只返回固定文案 + errno（`Raw byte read failed (EACCES)`），绝不拼接 `error.message`；三处统一替换：
  - `host/log-archive.js:1600` 读前 `lstat` 的非 ENOENT 失败
  - `host/log-archive.js:1615` 读前 `repairRawFiles` 失败
  - `host/log-archive.js:1668` 分页 `read` IO 失败
- **不变**：错误码仍为 `logs/read-failed`，`/rpc` 与 MCP 回包结构、`serial_raw_read` 工具形状均未改；errno 之外的诊断细节不进任何对外输出。
- **测试**（`test/raw-bytes.test.mjs`）：
  - `B-1 安全：logs/read-failed 的动作与 MCP 回包都不带宿主绝对路径（lstat/修复/分页读三处）`（:1187）：三处分别注入 message 含 `/tmp/dsh-raw-read-leak-*/secret-raw.bin` 的 EACCES，经 `runSerialRawRead` → `mcpResult(..., 'serial_raw_read')`，断言错误码、固定文案，且 `JSON.stringify(actionResult)` 与 `mcp.content[0].text` 都不含日志根目录/绝对路径。
  - `B-1 安全：真实 EACCES 的 fs 错误同样不进动作与 MCP 回包`（:1234）：真实临时目录 + 真实归档，`chmod 000 raw.bin` 触发真实 EACCES（环境不强制权限时 skip）；同样断言动作与 MCP 回包无路径。本机未 skip，复现了评审报告中的泄露形态。

### 7.2 B-2 raw 写失败时 IO 窗口内入队字节不记丢失

- **修复**：`host/raw-log.js:435` `#fail` 先对 `pendingBatch` 记丢失，再把 `#queue` 摘下、清空并把其中每块记丢失（两批在 `#drainLoop` 取批时已不相交，不会重复计数），随后释放回压；`#fail` 仍不抛。`#syncNow` 的 fsync 失败路径（`#fail(error, [])`）也同样把当时队列里的字节计入丢失。
- **测试**：`B-2 写失败：IO 窗口内新入队的字节也计入丢失，计数关系自洽`（:1358）：gated raw.bin 句柄，首批 4B 的写 IO 挂起，期间再入队 4B，放行后抛 ENOSPC；断言 `streamBytes=8`、`persistedBytes=0`、`lostBytes=8`、`lostChunks=2`、`streamBytes === persistedBytes + lostBytes`、`gaps=[{streamOffset:0,bytes:8}]`。原 M3-9 两条保持绿。

### 7.3 返工变异红证明（先红后还原）

做法同 §5：源文件备份到 `/tmp/raw-rework-mutations`，最小变异 → `node --test --test-name-pattern=…` 确认转红 → `cp` 还原 → `cmp` 字节一致。

| 变异 | 改了什么 | 转红用例 | 关键失败 | 还原 |
| --- | --- | --- | --- | --- |
| R-B1 | `host/log-archive.js` 三处 `logs/read-failed` 恢复 `errorMessageOf(error)` | B-1 两条 | 注入场景：`EACCES: permission denied, open '/tmp/dsh-raw-read-leak-…/secret-raw.bin'` vs `Raw byte read failed (EACCES)`；真实 EACCES 场景回包含 `/tmp/dsh-raw-read-leak-real-…/serial-raw-leak-real/raw.bin` | `cmp` OK，sha256 `6c82bf49…` |
| R-B2 | `#fail` 恢复“先清空 `#queue`、只给 `pendingBatch` 记丢失” | B-2 一条（M3-9 两条仍绿） | `lostBytes` actual 4 / expected 8 | `cmp` OK，sha256 `4e27f0a5…` |

补充：B-1 变异时两条用例同时转红；B-2 变异只打红新增 B-2 用例，证明原 22 条确实覆盖不到该窗口。变异还原后 `grep -rn MUTATED host/` 无残留。

### 7.4 返工后测试

- 定向：`node --test test/raw-bytes.test.mjs` → 25 pass / 0 fail；raw + MCP/编码/架构 9 个测试文件 → 189 pass / 0 fail。
- 全量：`npm test` → tests 1620 / pass 1600 / fail 10 / skipped 10（duration_ms 292891）；失败名单与基线 10 条逐条一致（ensure-electron 4、host-composition 2、serial-cli-launcher 2、intermittent-tools 1、ssh-profile-client 1），无新增。
- 环境红线：返工期间未重启/关闭 owner 桌面端与 Host，未 `npm start`/smoke-shell，未碰真实串口，未动其他工作区，未 push/merge。
