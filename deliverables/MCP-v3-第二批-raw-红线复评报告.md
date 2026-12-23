# MCP v3 第二批「原始字节导出」红线复评报告（B-1 / B-2 返工）

- 复评对象：`fulmar` 分支 HEAD `f9a39c5`（返工提交 `a435fa2` fix、`f9a39c5` docs）；原评审 HEAD `1c02cfe`，merge-base `main` = `b17f8d5`
- 复评分支：`review/mcp-v3-raw`（本工作区 toadfish）。按任务卡把两个返工提交合入本分支（cherry-pick 等价提交 `520a40e`、`8e82b48`）；除本分支已有的评审报告与本复评报告外，`git diff f9a39c5..HEAD -- host test "deliverables/MCP-v3-第二批-raw-自测记录.md"` 为空，被检内容与 fulmar HEAD 一致
- 范围：只复核 B-1、B-2 及对应变异/测试，不做全量重审；未改动 fulmar、未 push/merge、未碰 owner 桌面端与 Host、未碰真实串口
- 环境：WSL2，Node v24.15.0

## 1. 结论

**通过**。B-1、B-2 均按红线要求修复：读失败对外只剩固定文案 + errno，动作结果与 MCP 回包不含宿主绝对路径；写失败的丢失记账覆盖写 IO 窗口内新入队的字节，`streamBytes = persistedBytes + lostBytes` 成立。R-B1 / R-B2 两条变异独立复跑均先红、后 `cmp` 还原且 sha256 与开发自报一致；全量 `npm test` 1620 / 1600 / 10 / 10，失败名单与基线逐条一致；N-3/N-4 更正属实，N-1/N-2/N-5 仅登记且相应代码未动；接口形状未变。

## 2. 复核清单与实测

### 2.1 B-1 `logs/read-failed` 泄露宿主绝对路径——已修复

**修复点**：新增 `rawReadFailureMessage()`（`host/log-archive.js:458`），对外固定为 `Raw byte read failed (<errno>)`；三处读失败统一替换，错误码仍为 `logs/read-failed`：

- `host/log-archive.js:1600` 读前 `lstat` 的非 ENOENT 失败
- `host/log-archive.js:1615` 读前 `repairRawFiles` 失败
- `host/log-archive.js:1668` 分页 `read` IO 失败

**上轮真实复现重跑**（真实临时目录 + 真实归档 + `chmod 000 raw.bin`，`/tmp/raw-review-mutations/repro-path-leak.mjs`）：

```
action result = {"ok":false,"error":{"code":"logs/read-failed","message":"Raw byte read failed (EACCES)"}}
mcp payload    = {"ok":false,"error":{"code":"logs/read-failed","message":"Raw byte read failed (EACCES)"}}
abs path in mcp payload = false
```

对照上轮：同一脚本在 `1c02cfe` 上输出 `EACCES: permission denied, open '/tmp/raw-leak-…/…/raw.bin'`，`abs path in mcp payload = true`。修复后动作结果与 MCP `content[0].text` 全文都不含日志根目录；`errorDetails`（`host/operation-result.js:106`）对这些构造错误返回 `undefined`，`details` 里也没有路径。

**三处路径覆盖**：

- 仓库新增用例 `B-1 安全：…（lstat/修复/分页读三处）`（`test/raw-bytes.test.mjs:1187`）用 fs 注入分别打三处，独立重跑：`2 pass / 0 fail`；断言固定文案、错误码，以及 `JSON.stringify(actionResult)` 与 `mcp.content[0].text` 不含日志根目录/绝对路径。
- 真实 EACCES 用例（`test/raw-bytes.test.mjs:1234`）本机未 skip，独立重跑通过；我另用 `/tmp/raw-review-mutations/repro-path-leak-sites.mjs` 以真实 fs 再打三处：读前修复（`chmod 000 raw.index.ndjson`）与分页读（`chmod 000 raw.bin`）都输出 `Raw byte read failed (EACCES)`、无路径。lstat 处在真实 fs 上无法以非 root 单独制造 EACCES（目录去掉 `x` 会先让会话发现失败退化为 `session/not-found`，自指链接 `lstat` 又只看链接本身），该分支由注入用例覆盖并核对代码路径（`:1597-1601`），结论一致。

### 2.2 B-2 写失败时 IO 窗口入队字节漏记丢失——已修复

**修复点**：`host/raw-log.js:435-446` `#fail` 先对 `pendingBatch` 记丢失，再摘下 `#queue`、清空并把其中每块记丢失，最后释放回压、写 meta；两批在 `#drainLoop` 取批时已不相交，不会重复计数。`#syncNow` 的 fsync 失败路径（`#fail(error, [])`）也走同一段，当时队列里的字节同样计入。

**上轮 gated 复现重跑**（`/tmp/raw-review-mutations/repro-loss-race.mjs`）：

```
streamBytes   = 8
persistedBytes= 0
lostBytes     = 8 (诚实值应为 8)
lostChunks    = 2
gaps          = [{"streamOffset":0,"bytes":8}]
invariant streamBytes === persistedBytes + lostBytes -> true
```

对照上轮 `1c02cfe`：`lostBytes = 4`、`lostChunks = 1`、`gaps = [{0,4}]`、恒等式 `false`；本轮把 IO 窗口内新入队的 4B 一并计入，gaps 覆盖 `[0,8)`。

仓库新增用例 `B-2 写失败：IO 窗口内新入队的字节也计入丢失，计数关系自洽`（`test/raw-bytes.test.mjs:1358`）独立重跑通过；两条 M3-9 保持绿。

### 2.3 变异 R-B1 / R-B2 独立复跑

源文件先备份到 `/tmp/raw-review-mutations/rework`；最小变异 → `node --test --test-name-pattern=…` 确认转红 → `cp` 还原 → `cmp` 字节一致 → `sha256sum` 对照开发自报。

| 变异 | 改了什么 | 实际转红输出 | 还原 |
| --- | --- | --- | --- |
| R-B1 | `host/log-archive.js` 三处 `rawReadFailureMessage(error)` 恢复为 `errorMessageOf(error)` | `✖ B-1 安全…三处`：actual `"EACCES: permission denied, open '/tmp/dsh-raw-read-leak-…/secret-raw.bin'"` vs expected `'Raw byte read failed (EACCES)'`；`✖ B-1 安全…真实 EACCES` 同样回显 `/tmp/dsh-raw-read-leak-real-…/raw.bin`（2 fail / 0 pass） | `cmp` OK；sha256 `6c82bf49e999ad8f78353dc6b6638b1a6e30c9046e72a2ec9a57b43202a2f062` |
| R-B2 | `host/raw-log.js:442` `const queued = this.#queue;` → `const queued = [];`（等价于旧行为：清空队列、只记 pendingBatch） | `✖ B-2 写失败…`：`lostBytes` actual `4` / expected `8`；同跑 M3-9 两条仍 ✔（1 fail / 2 pass） | `cmp` OK；sha256 `4e27f0a53b91f4fc364bdd37b891e31be729dc74c0ab039b3b386fa19739b41d` |

两个 sha256 与开发自报的 `6c82bf49…` / `4e27f0a5…` 完全一致（即还原后的文件就是返工 HEAD 的内容）。还原后 `git status --short` 为空，`grep -rn MUTATED host/` 无输出。

### 2.4 全量测试

`npm test`（评审分支、还原后工作树）：

```
exit=1（仅由基线 10 条环境失败导致）
ℹ tests 1620
ℹ pass 1600
ℹ fail 10
ℹ skipped 10
ℹ duration_ms 283323.361714
```

失败名单与基线（`b17f8d5` 的 10 条）逐条一致，无新增：`ensure-electron` 4（版本一致 / dist/version 缺失 / 已装 45.7.0 / 重装后版本仍不对）、`host-composition` 2（每个动作接到真实依赖 / profiles 与日志设置为真实文件）、`serial-cli-launcher` 2（TEMP/TMP unit 与 host）、`intermittent-tools` 1、`ssh-profile-client` 1。

定向补充：`node --test test/raw-bytes.test.mjs` → 25 pass / 0 fail；raw + MCP/编码/架构共 9 个测试文件 → 189 pass / 0 fail；`node scripts/build-client.mjs` → `client.js generated regions already up to date`（零 diff）。

### 2.5 记录更正与遗留登记

- **N-3 更正属实**：自测记录 §6.1 改为「`index.js` 会创建归档（`index.js:61-77`）但未传 `rawEnabled`/`rawMaxBytesPerSession`，旧入口不采集 raw」；核对 `index.js:61-77` 确为构造 `SerialLogArchive` 并 `setLogArchive`、未传 raw 参数。
- **N-4 更正属实**：§5 明确原 M3-7 只对成功回包做 JSON 全文断言、错误分支只断言码；返工补了 B-1 两条并做了 R-B1 变异，与本次实测一致。
- **N-1 / N-2 / N-5 仅登记、代码未动**：`rawSummary` 仍在 `host/log-archive.js:1521`，生产无调用方（仅 `test/raw-bytes.test.mjs:531,1041`）；`host/mcp-face.js:312-314,460` 的上限字面量未动；`RawLogWriter.dispose()`（`host/raw-log.js:294-298`）仍清队列不记丢失。三项已列入自测记录 §6 第 6–8 条。
- **改动范围**：`1c02cfe..f9a39c5` 只涉及 `host/log-archive.js`、`host/raw-log.js`、`test/raw-bytes.test.mjs`、自测记录 4 个文件；`host/mcp-face.js`、`host/actions.js`、`host/protocol.js` 未动，工具/动作形状与错误码未变，符合「契约冻结、只修 B-1/B-2」。

## 3. 交回

复评结论 **通过**，无新增阻塞项。本报告与返工提交（cherry-pick 等价）落在 `review/mcp-v3-raw` 分支；复评报告自身的提交 sha 见 `worker_done`（文件内无法自引）。评审期间未改动 fulmar 分支、未 push/merge，未触碰 owner 桌面端/Host、真实串口与其他工作区。
