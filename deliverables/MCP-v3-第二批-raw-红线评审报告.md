# MCP v3 第二批「原始字节导出」红线评审报告

- 评审对象：分支 `fulmar`，HEAD `1c02cfe7800c3d4548508babf03480aba7a6b6df`；基线 `b17f8d5`（开工前 `git merge-base main HEAD` 复核为 `b17f8d5afc8007cfd34e54399e7cce71cd6d61f4`，与本卡要求一致）
- 评审分支/工作区：本工作区 `review/mcp-v3-raw`（从 `fulmar` 检出，未改动被评分支）
- 依据：`deliverables/MCP-v3-技术方案.md` §4（4.1–4.6）、§6.2 D3（M3-1…M3-10）、§6.3；owner 裁定（raw 默认开启、每会话 256 MiB、项目 2 GiB 与文本日志共用）；`deliverables/MCP-v3-第二批-raw-自测记录.md`
- 方法：静态审查 + 定向测试 + 全量 `npm test` + 4 条独立变异复跑 + 2 个最小复现脚本（均在 `/tmp`，未入库）。环境：WSL2、Node v24.15.0。评审期间未关闭/重启 owner 桌面端与 Host，未碰真实串口，未调用 serial-cli 的 open/close/write。

## 1. 结论

**不通过**。契约面、数据面、文档与测试主体均按 §4 落地，但存在 2 个红线级阻塞项：`logs/read-failed` 会把含宿主绝对路径的真实 fs 错误原样透到 `/rpc` 与 MCP 回包（B-1）；raw 写失败时会静默丢弃 in-flight 期间新入队的字节且不记丢失，破坏 §4.3 的 `streamBytes = persistedBytes + lostBytes`（B-2）。

## 2. 阻塞项

### B-1 `logs/read-failed` 泄露宿主绝对路径

**现象**：`readRaw` 在分页读、读前修复、lstat 三个位置用 `errorMessageOf(error)` 作为 `logs/read-failed` 的 message；真实文件系统错误（`EACCES`/`EPERM`/`EIO`/`ENOSPC`）的 message 自带绝对路径。动作层 `serviceFailure` 对该码没有固定文案，原样透出；MCP 面 `mcpResult` 又把 `error.message` 原样放进 `content[0].text`。

**实测**（真实临时目录 + `rawEnabled:true` 归档 + `chmod 000 raw.bin`，经 `runSerialRawRead` → `mcpResult`）：

```
action result = {"ok":false,"error":{"code":"logs/read-failed","message":"EACCES: permission denied, open '/tmp/raw-leak-Pc9Br1/486842466e33688a/serial-leak/raw.bin'"}}
mcp payload    = {"ok":false,"error":{"code":"logs/read-failed","message":"EACCES: permission denied, open '/tmp/raw-leak-Pc9Br1/486842466e33688a/serial-leak/raw.bin'"}}
abs path in mcp payload = true
```

**位置（file:line）**：

- `host/log-archive.js:1653`：分页读 IO 错误 → `logs/read-failed`，message 取 `errorMessageOf(error)`（本次实测命中点）
- `host/log-archive.js:1600`：读前 `repairRawFiles` 失败 → 同上
- `host/log-archive.js:1585`：`lstat` 的非 ENOENT 错误 → 同上
- `host/actions.js:177` `serviceFailure` → `host/operation-result.js:114-117` `operationErrorMessage`（`logs/read-failed` 不在固定文案表，原样返回 message）
- `host/mcp-face.js:559`：`failure(mcpErrorCode(error.code), error.message, …)` 原样进 MCP payload

**为什么是阻塞**：§4.4 冻结「不返回宿主机绝对路径」「MCP 结果不泄露日志根目录」；§6.3 红线「不泄露绝对路径」；任务卡 A2 明确把 errors 纳入「任何新输出」。README 的 raw 安全段也承诺响应「不含宿主绝对路径」。

**最小修复**：对 `logs/read-failed` 使用固定文案（例如 `Raw byte read failed`），或只保留 errno code 并剥离路径；诊断细节留在宿主侧（meta/日志）。不改错误码、不改回包结构。同时补测试断言（见下）。

**验证方法**：上面的复现脚本在修复后 `abs path in mcp payload` 应为 `false`；在 raw 用例里加一条：注入 message 含临时目录的 fs 错误，断言 `JSON.stringify(actionResult)` 与 `mcpResult(...).content[0].text` 都不含该目录。先红后绿。

**现有测试缺口**：`test/raw-bytes.test.mjs:1058` 的读失败用例只断言 `error.code === 'logs/read-failed'`，注入的消息是无路径的 `'raw read failed'`；`test/raw-bytes.test.mjs:953` 标题写了「响应与错误里不出现宿主绝对路径」，但对错误只断言码，JSON 全文断言只覆盖成功回包。自测记录 §5「M3-7 的‘泄露绝对路径’由跨项目用例的 JSON 全文断言覆盖」因此不成立（见 N-4）。

### B-2 raw 写失败时 in-flight 期间入队字节不记丢失

**现象**：`#drainLoop` 取走当前批次后 `await writeAll`；在这段 IO 期间 `append()` 仍会把新 chunk 放进 `#queue`。若写失败，`#fail(error, batch)` 先 `this.#queue = []` 清空，再只给 `pendingBatch` 记 `#recordLoss`——IO 期间新入队的字节既没落盘、也没进 `lostBytes`/`gaps`，逻辑流偏移却已经推进。

**实测**（gated 文件句柄：append 4B → 写阻塞 → 再 append 4B → ENOSPC）：

```
streamBytes   = 8
persistedBytes= 0
lostBytes     = 4 (诚实值应为 8)
lostChunks    = 1
gaps          = [{"streamOffset":0,"bytes":4}]
invariant streamBytes === persistedBytes + lostBytes -> false
```

**位置（file:line）**：

- `host/raw-log.js:435-443` `#fail`：`this.#queue = []`（438 行）丢弃剩余队列；440 行只对 `pendingBatch` 记丢失
- 相关：`append` 207-248（推进 `#streamOffset` 后入队）、`#drainLoop` 402-433（batch 取出后的 await 窗口）

**为什么是阻塞**：§4.3 冻结 `streamBytes ≈ persistedBytes + lostBytes`；§6.3 红线「丢失计数诚实」；任务卡 B(6) 要求丢失记账完整。真实触发窗口是一次 bin/index 写 IO 的时长（磁盘忙、ENOSPC、句柄失效），期间串口回调可以入队多批；`serial_read.raw` 与 `serial_raw_read` 会报出自相矛盾的计数与缺口。

**最小修复**：`#fail` 清空前把剩余 `this.#queue` 与 `pendingBatch` 合并记 `#recordLoss`（两者不相交，不会重复计数），再清空并释放回压；或先把 `#queue` 并入 `pendingBatch` 再统一处理。保持 `#fail` 不抛。

**验证方法**：新增一条 gated-write 用例（形状同复现脚本）：append 两批，第二处在写阻塞期间入队，随后 ENOSPC；断言 `streamBytes === persistedBytes + lostBytes`、`lostBytes === 8`、`gaps` 覆盖 `[0,8)`；现有 M3-9 两条保持绿。

**现有测试缺口**：`test/raw-bytes.test.mjs:1129` 的写失败用例只发一个已进入批次的 `BEFORE-FAIL\n`，写 IO 期间没有第二次 `append`，所以 22 条全绿也发现不了。

## 3. 非阻塞项

| 编号 | 内容 | 位置 | 建议排期 |
| --- | --- | --- | --- |
| N-1 | `rawSummary` 生产无调用方（仅测试用）；生产摘要走 `SerialSession.getRawStatus`，公共面多了一条与 §4.4 无直接关系的 API | `host/log-archive.js:1506`；调用方 `test/raw-bytes.test.mjs:453`、`:963`；生产路径 `host/serial-session.js:478` | 下一批清理：删掉或标测试辅助，测试直接比对 `getRawStatus` |
| N-2 | raw 读取上限有两份字面量：`mcp-face` 用 `65536/1048576`，`raw-log` 用常量、`actions` 引用常量；mcp-face 受「只依赖 L0」约束不能 import L1 | `host/mcp-face.js:312-314`、`:460`；`host/raw-log.js:43-44`；`host/actions.js:38` | 把两个常量落到 L0 `host/protocol.js`，三处引用，消掉字面量漂移风险 |
| N-3 | 自测记录 §6.1 说 `index.js`「不创建归档」，与事实不符：它创建 `SerialLogArchive` 并 `setLogArchive`，只是未传 `rawEnabled` | `index.js:61-76`；自测记录第 157 行 | 文档顺手修；旧入口是否接 raw 见 §6 |
| N-4 | 自测记录 §5 对 M3-7 路径泄露覆盖面的表述不准确（错误分支未断言） | 自测记录第 151 行；测试缺口见 B-1 | 随 B-1 的测试一并更正 |
| N-5 | `dispose()` 清空队列且不记丢失；属插件卸载路径，之后无消费者读 stats，影响有限 | `host/raw-log.js:294-298` | 低：要么把剩余 `#queuedBytes` 记入 lost，要么注释写明卸载路径不承诺计数 |

## 4. 变异复验（独立重跑）

做法：源文件先备份到 `/tmp/raw-review-mutations`，逐条做最小变异 → `node --test --test-name-pattern=… test/raw-bytes.test.mjs` 确认转红 → `cp` 还原 → `cmp` 校验字节一致。四条全部先红后绿；最终 `git status --short` 为空，`grep -rn MUTATED host/` 无残留。

| 变异 | 变异点 | 预期 | 实际（关键行） | 还原 |
| --- | --- | --- | --- | --- |
| M3-1 | `RawLogWriter.append` 改为 `Buffer.from(chunk.toString('utf8'), 'utf8')` | M3-1 红（非法 UTF-8 被替换） | `✖ M3-1 raw.bin 与 RX chunk 逐字节相等…` / `Error: 等待超时：raw 落盘`（test/raw-bytes.test.mjs:52） | `cmp` OK（sha256 `488a919c…`） |
| M3-5 | `repairRawFiles` 跳过索引截断（不调用 `truncate`） | M3-5 两条红 | ①`半行必须被截回上一条完整记录`：actual 含半行 `{"t":1,"o":5,"f":5,"l":` vs expected 仅完整行；②`读前必须把坏索引修好`：`false !== true` | `cmp` OK（sha256 `488a919c…`） |
| M3-8（整文件读取） | `#rawPage` 改 `length = persistedBytes - offset`（忽略 `maxBytes`） | 首页一次读完 | actual `[0,'0123456789',10,10,true]` vs expected `[0,'0123',4,4,false]` | `cmp` OK（sha256 `06071c06…`） |
| M3-10 | `runSerialRead` 的 `raw` 固定 `{available:false,reason:'disabled'}` | 摘要与归档/读取不一致 | actual `{available:false,reason:'disabled'}` vs expected `{available:true,fileRef:…,streamBytes:3,…}`，断言 `serial_read.raw 必须来自会话的同一份计数` | `cmp` OK（sha256 `d937fb4a…`） |

说明：M3-8 按任务卡要求复验的是「整文件读取」变体；偏移归零变体自测记录已跑，本次未重复。M3-10 的变异同时会打红 M3-9 的 `open-failed` 摘要断言，属预期连带（本次用 name pattern 只跑了 M3-10）。

## 5. 全量测试

命令：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`），评审分支、还原后的工作树。

```
exit=1（仅由下列基线失败导致）
ℹ tests 1617
ℹ pass 1597
ℹ fail 10
ℹ skipped 10
ℹ duration_ms 255628.089407
```

失败名单与基线（`1617/1597/10/10`）逐条一致，无新增：

- `ensure-electron` 4 条：`版本一致 + 二进制在 → 不调用安装，结果 ok`、`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`、`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`、`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`
- `host-composition` 2 条：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`
- `serial-cli-launcher` 2 条：`serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`、`serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）`
- `intermittent-tools` 1 条：`serial_session open forwards presence options and permits an intermittent open without portPath`
- `ssh-profile-client` 1 条：`the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields`

定向补充：

- `node --test test/raw-bytes.test.mjs` → 22 pass / 0 fail（4.6s）
- `node --test test/mcp-face.test.mjs test/host-contract.test.mjs test/host-entry.test.mjs test/mcp-proxy.test.mjs test/serial-events.test.mjs test/encoding.test.mjs test/architecture.test.mjs test/architecture-guard-mutations.test.mjs` → 164 pass / 0 fail
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`（零 diff）
- 说明：`host-composition` 的「每个动作都接到真实依赖」在本机属基线失败，不能作为 raw 装配的环境证据；raw 的装配由 `test/raw-bytes.test.mjs`（真实归档/真实临时目录）与 `host-contract` 覆盖。

## 6. 文档一致性与 `index.js` 范围结论

**文档同步（通过）**：`README.md`（12 工具、41 动作、`raw*` 两个环境变量与默认值、存储格式、丢失/回压、读取安全边界）、`CONTEXT.md`、`docs/ARCHITECTURE.md`（`raw-log` 列为 L1、mcp-face 12 工具）、`docs/DETAIL.md` 均与 §4 一致；`MCP_SERVER_VERSION 0.3.0`、`PROTOCOL_VERSION 2` 未变。README 的「不含宿主绝对路径」是契约承诺，当前实现只在成功回包成立（B-1）。

**`index.js` 未接 raw：判定为范围外，不是本卡遗漏**。理由：

1. 第一批的边界相同：`d29febf`（暴露 `serial_flash`/`serial_wait`）只改 `host/`、`mcp/proxy.mjs` 与测试，未改 `index.js`；MCP v3 的动作面/事件面/MCP 面由独立 Host（`app/main.mjs` + `app/services.mjs`）提供，本批 raw 的生产接线在 `app/services.mjs:120-135`。
2. `index.js` 是 DSH 插件形态的旧组合根（`docs/ARCHITECTURE.md` L5 明确「保留」），走 `host/rpc.js` 的旧路由与四个 agent 工具，不暴露 `serial.raw.read`/`serial_read.raw`，不属于 §4 的 MCP v3 契约面。
3. 但自测记录的表述需要修正：`index.js` **确实创建归档**（`index.js:61-76`），只是未传 `rawEnabled`（归档构造器默认 false，生产由 `app/services.mjs` 显式开启）。若 DSH 旧入口的会话仍算采集面，最小接线是同样传入 `resolveRawLogSettings()` 的两个值（约 2 行）；否则应在文档中把「旧入口不采集 raw」写成显式边界。两者都不阻塞本卡。

## 7. 评审清单逐项结论

| 项 | 结论 | 依据/备注 |
| --- | --- | --- |
| A1 第 12 工具/第 41 动作、名字/参数/返回、`serial_read.raw` 冻结形状与不透明 `fileRef` | 通过 | `host/protocol.js:84-91`、`host/mcp-face.js:58,289-337`、`host/actions.js:448-457,652`；`test/host-contract`、`test/mcp-face`、`test/mcp-proxy` 全绿 |
| A2 任何新输出不含宿主绝对路径（summary/errors/paging/meta） | **阻塞 B-1** | 错误分支实测泄露；summary/paging/meta 无路径 |
| A3 分页默认/上限/边界、base64 与按字节切分、既有错误码 | 通过 | `host/log-archive.js:1533-1669`；M3-8 两条、M3-1 二进制断言；未新增错误码体系（`logs/` 为既有族，`host/operation-result.js:26-58`） |
| A4 只增不改；第一批冻结行为与 `serial_read` 原字段不变 | 通过 | `serial_read` 仅多 `raw`（`host/actions.js:1092-1094`）；全量测试与基线同名单 |
| B5 raw.bin 只 RX、index `{t,o,f,l}` 主机时钟、与文本可对账 | 通过 | `host/serial-session.js:1582-1600`；M3-1、M3-2 |
| B6 上限/预算：256 MiB、2 GiB 共用、计数、淘汰序、失败/满盘/占用、截断后语义 | **部分阻塞 B-2**；其余通过 | `host/raw-log.js:223-247`、`host/log-archive.js:527-544,1753+`；M3-3、M3-6；失败记账缺口见 B-2 |
| B7 并发/崩溃：单写者、追加原子性、重启续写/孤儿、归档/prune 一致、泄漏或误删 | 通过（N-5） | `openSession` 撞名抛错（`host/log-archive.js:1373-1377`）；崩溃修复只认连续前缀（`host/raw-log.js:692-725`）；M3-5、M3-6 |
| B8 间歇/普通、MCP/UI 会话一致；关闭/重开/重连追加不覆盖 | 通过 | 采集挂在归档（与入口无关）；重连复用同一 writer；重开走 `~n` 目录（`host/log-archive.js:1342-1344,1381`） |
| C9 分层挂接、复用会话/归档、单一驱动面、无第二套错误码、守卫未削弱 | 通过 | `host/log-persister.js:66-88`；raw 只做独立管线；`logs/` 复用既有族 |
| C10 `raw-log` 公共面最小、注释中文/关键/讲为什么、重复/过度抽象 | 通过（N-1、N-2） | 786 行、单一 writer + 三个函数；`rawSummary` 与上限字面量为非阻塞项 |
| C11 文档与 §4 同步；`index.js` 范围判定 | 通过（N-3、N-4） | 见 §6；自测记录两处表述需修 |
| C12 `.gitattributes`/编码：新文件行尾与编码守卫真实覆盖 | 通过 | `git ls-files --eol`：`host/raw-log.js`、`test/raw-bytes.test.mjs`、自测记录均 `i/lf w/lf attr/text eol=lf`；`test/encoding.test.mjs` 按全部被跟踪文件检查并在全量中通过 |
| D13 22 条测试覆盖红线；外部契约分支有真实对象集成测试 | 部分通过（缺口并入 B-1） | 22 条均真实临时目录/真实归档；读失败分支的错误消息无路径断言 |
| D14 独立复验 M3-1/M3-5/M3-8（整文件）/M3-10，先红后 `cmp` 还原 | 通过 | 见 §4，四条实际输出与 `cmp` 记录齐全 |
| D15 全量 `npm test` 总数/名单与基线比对 | 通过 | 1617/1597/10/10；10 条失败名单与基线逐条一致，无新增 |

## 8. 复现材料与工作树状态

- 复现脚本（未入库）：`/tmp/raw-review-mutations/repro-path-leak.mjs`、`/tmp/raw-review-mutations/repro-loss-race.mjs`；变异备份与全量日志同目录。
- 变异还原后：`cmp` 全部 OK，`git status --short` 为空，`grep -rn MUTATED host/` 无输出。
- 本报告以单个 docs 提交落在 `review/mcp-v3-raw`，未 push/merge，未改动其他工作区与分支。
