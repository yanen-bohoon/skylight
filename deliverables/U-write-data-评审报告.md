# 评审报告 · U-XXX item 33 串口/SSH 写入的「data → 字节」解码统一

- 结论：🟢 **通过**（阻塞项 0 条）
- 评审对象：分支 `write-data`，提交 `1b1732a`（基于 `serial-scope-funnel` / `8ed5f9f`），9 文件 +398/−121
- 评审范围（逐文件读完 + 全仓 grep + 自跑全量用例）：
  - 新增：`host/write-data.js`（79 行）、`test/write-data.test.mjs`（275 行）
  - 修改：`host/rpc.js`、`host/session-tool.js`、`host/serial-cli-bridge.js`、`test/architecture.test.mjs`、`test/host-rpc.test.mjs`、`test/serial-cli-bridge.test.mjs`、`test/ssh-terminal-rpc.test.mjs`
  - 交叉核对（只读，未列入改动）：`host/serial-worker.js`、`host/serial-transport.js`、`host/serial-session.js`、`host/ssh-terminal-session.js`、`host/ssh-tool.js`、`client-src/model/serial-log-model.js`、`test/manifest.test.mjs`
- 评审人：严过关；本次评审只读，未改代码、未 push、未开 PR。

---

## 一、阻塞项（必须修复才能通过）

**无。**

判断依据：本次提交的七条冻结决定逐条落地；三份重复解码与两处重复常量确已删除且全仓无第二份 `MAX_WRITE_BYTES`／第二份 hex/base64 解码；五个落点只把解码器的 `message` 包进各自既有响应形状，错误码与返回字段零改动；`bytesWritten` 语义未变；范围严格等于申报的 9 个文件。用例我自跑一遍 954/954 全绿，三组定点变异我用只读的临时副本独立复现，全部真红。

---

## 二、非阻塞建议（可选优化，不阻塞合并）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `host/rpc.js:546` vs `host/rpc.js:611`；`host/serial-cli-bridge.js:470,486` vs `host/session-tool.js:181` | 「默认值」还留在各入口，没进解码器：`session/write` 与 `serial_session` 用 `?? 'utf8'`（`encoding:null` → 当 utf8），`ssh/terminal/input` 用 `=== undefined ?`、CLI 直接把 `payload.encoding` 交给解码器（`encoding:null` → `write/invalid-encoding`）。建议统一成「null 与 undefined 同义」，或在解码器里收 `null` | 同一句 `{data:'AT', encoding:null}` 现在五入口结论不同（ok / ok / 拒 / 拒 / 拒）。这正是本卡要消灭的「在哪会被拒」分歧，只是藏在 null 这一个缝里；`serial_session` 的 null 还从「拒」变成了「当 utf8 静默接受」 |
| 2 | `host/write-data.js:39`（`maxBytes` 入参）、`:77`（上限判断） | `maxBytes` 目前只有测试传值，生产四个入口全走默认；建议要么删掉该入参、要么在 JSDoc 里写明「仅供测试，生产禁传」，并给一条注释说明为何不调用方可配 | 冻结决定 #3 是「全仓一个值」。一个可选覆盖参数是最容易长出第二个上限的入口；而且模块头注释写「上限是这次调用的硬边界」，但判断在 `Buffer.from` **之后**（`:53/:62/:67/:69` 先分配再比长度），超限输入仍会先分配一次内存 |
| 3 | `host/session-tool.js:79-82`（`data: { type: 'string' }`）vs `host/write-data.js:46-53`（解码器接受字节数组） | 要么把 `data` 的 schema 放宽成 `['string','array']`（items 整数 0–255），要么在工具描述里明确「`serial_session` 只收字符串」 | 现在工具声明 `data` 只能是字符串，但入口已经按字节数组解码；`test/write-data.test.mjs:99` 的字节数组用例是直调 `execute()` 穿过 schema 才绿的，真实工具面上数组不可达。声明面与实际面不一致，agent 也读不到「数组可用」 |
| 4 | `host/write-data.js:41-42,50,60,65,72,76-77` | 解码器返回的 `code`（`write/invalid-encoding` / `write/invalid-data` / `write/too-large`）目前没有生产消费者：五个入口一律换成自己的码，`decoded.code` 只在测试里被断言。建议在注释里写明「code 供诊断/测试，不对外」，或让 CLI 把它放进 `details` | 避免后来人误以为调用方能看到这三个码而去做兼容；也让「三类错误码」这条设计有明确的消费者说明 |
| 5 | 自测记录「行为变化清单」 | 补两条漏申报：①`serial_session write` 以前 `typeof args.data !== 'string'` 直接拒，现在**接受字节数组**（旧 `session-tool.js` `parseArgs`）；②CLI `write`/`ssh-write` 的拒绝面新增三类：**空 data**（以前 `write ''` 回 ok、`bytesWritten:0`）、`data` 非字符串且非数组、`encoding:null`（以前原样透传） | 冻结决定 #7 要求「行为变化必须申报」。这两类都是解码统一的正当代价，但不写进申报表，下一卡做兼容性判断时会漏账 |
| 6 | `test/write-data.test.mjs:260` | 入口一致性用例目前只断言 `typeof result.error?.code === 'string'`；建议按入口断言具体码（`session/validation-failed` / `ssh/validation-failed` / `cli/validation-failed`） | 全仓 grep `cli/validation-failed` 在测试里**一次都没有**（我查了 `test/` 全部文件）。冻结决定 #5 最该被钉住的就是「码不变」，现在任何一个入口把码改错都不会红 |
| 7 | `test/write-data.test.mjs:73-85` | 上限「按字节不按字符」只由 hex/base64 两条证明（`:31`、`:84-85`）；建议补一条 utf8 多字节用例（如 `'欢'` + `maxBytes:2` → `write/too-large`），以及一条孤立代理项（`'\ud800'`）的现状钉死 | 四种编码里只有 utf8 没有任何「字节数≠字符数」的用例；这是本卡上限语义最容易被后人改坏的一格 |
| 8 | `host/serial-worker.js:28` | 保留合理（子进程 IPC 信封：把 `{type:'Buffer',data:[]}` / 旧 base64 串还原成 Buffer，不认 hex、不管上限、不 export，属另一层，父进程在 `serial-transport.js:827-831` 已把字节展开成数组）。建议后续卡把它改名 `decodeWriteMessage` | 全仓 `decodeWriteData` 现在有两处定义，语义/签名都不同；grep 时会误导后来人以为它就是那个唯一解码器 |
| 9 | `host/serial-cli-bridge.js:68`(`MAX_BODY_BYTES = 2 MiB`) 与 `host/write-data.js:12` | 记一笔算术：CLI 走 hex 写 1 MiB 字节需要 2 MiB 十六进制串 + JSON 外壳，会先撞 `cli/body-too-large`（`serial-cli-bridge.js:265-266`）而不是 `cli/validation-failed`。建议在 CLI 文档/文案里说明「hex 经 CLI 的有效上限受请求体限制」，或让两个常量互相推导 | 不是本卡引入的回归（以前 CLI 零上限也是同样的 body cap），但它让「同一份输入五入口同结论」在极限处不成立，属于要留档的口径 |
| 10 | `docs/ARCHITECTURE.md`（`.gitignore:26` 忽略 `/docs/*`） | 本次 L0 表那一行只存在于本地副本，`test/architecture.test.mjs:298-304` 的「文档 L0 清单」守卫强依赖这个被忽略的文件。建议由开发机主仓同步（自测记录 §六.1 已列为遗留），并考虑把 L0 表迁到受版本管理的文件 | 既有问题，不是本次引入；但本次向这张表加了一个名字，等于把这个隐性依赖又加深了一层。全新 clone 里该守卫必然红 |

补充一条（不单列为建议，供下一卡参考）：CLI `ssh-write` 用 `encoding=hex` 时，转录里记的是调用方原句（如 `41 0d 0a`）而不是解出来的文字，与「实际发出去的字节」不呼应。自测记录已声明该行为与改前逐字一致（`host/serial-cli-bridge.js:493`；`host/ssh-terminal-session.js:1396-1400` 确认 `''` 与 `undefined` 走同一兜底，所以传数组时的 `undefined` 也是等价改动，无副作用），属可接受的冻结内选择。

---

## 三、检查项核对

### 3.1 任务清单九项

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | L0 纯度 | ✅ | `host/write-data.js` 全文 79 行，无 `import`/`require`/动态 `import()`（按 `test/architecture.test.mjs:58-72` 的三个正则自查亦为空）；不出现 `fs`/`net`/`child_process`/`Date.now`。`L0_MODULES`：`test/architecture.test.mjs:32` 真登记了 `host/write-data.js`，不是只改名字；`architecture: the L0 core imports only other L0 modules` 与 `documented L0 list matches the real core` 我自跑均绿。注意该守卫只查 import 图，查不到 `Date.now()`/`process.*` 这类全局（L0 里 `Buffer` 有先例：`host/terminal-keys.js`），已人工逐行确认无违规 |
| 2 | 解码正确性 | ✅（两处建议） | 空串 `:55`、空数组/空字节 `:76`、奇数位 hex `:59`、非法 base64 `:64`（`%4` + `^[A-Za-z0-9+/]+={0,2}$`，`====` 之类被拒）、字节数组越界/非整数/非数字 `:48-51`、非法类型 `:71-72`；hex 去空白后判偶 `:58-61`。上限按**解码后字节数**（`:77` 用 `bytes.length`），hex/base64 两条用例证明不是字符数。上限码与文案唯一：`write/too-large` + `data exceeds N bytes` 只在 `:77` 一处，N 由同一个常量派生。utf8 多字节截断无专用用例（见建议 7），但 `Buffer.from(…,'utf8')` 的行为与改前逐字相同 |
| 3 | 入口一致性 | ✅（一处建议） | 五个落点都只做 code 映射：`rpc.js:611-613`（`session/validation-failed` 由 `:1092` 补码）、`rpc.js:546-549`（`ssh/validation-failed`）、`session-tool.js:181-182`（`session/validation-failed`）、`serial-cli-bridge.js:470-471,486-487`（`cli/validation-failed`，该码在改动前已存在于 `:480` 的 ssh-write 分支）。无入口吞掉 error、无入口改码（我逐行确认）；顺序也保持「先验 data 再找会话」（`session-tool.js:180` 注释与旧实现一致）。唯一缝是 `encoding:null`（建议 1） |
| 4 | 重复实现 | ✅ | `git grep MAX_WRITE_BYTES` 只剩 `write-data.js:12`（定义）与测试；`WRITE_ENCODINGS` 只剩解码器定义 + `session-tool.js:85` 引用；`git grep "Buffer.from(…'hex')"` 全仓唯一一处 `write-data.js:62`。`serial-worker.js:28` 的 base64/utf8 分支属子进程 IPC 信封还原（只服务 JSON 化的 Buffer，父进程已发字节数组、无 hex、无上限、不 export），判定为**另一层**，保留合理；仅建议后续改名（建议 8）。`client-src/model/serial-log-model.js:4293-4302` 的 hex 预检是界面即时提示（规则与解码器逐条相同：去空白、偶数位、十六进制），不做解码，且 `client-src/` 属本卡禁动范围 |
| 5 | 契约 | ✅ | RPC 路径名、`{ok:true,value:{bytesWritten}}`、`{ok:false,error:{code,message}}` 形状逐条比对未变（`rpc.js:1103-1110`、`:1107-1109` 的 `bytesWritten` 回退仍是 `data.length`）；`session/write` 的 `bytesWritten` 语义未变；`ssh/terminal/input` 回退仍是 `validation.value.data.length`（`:872`）。`dropped`/统计未触及 |
| 6 | 行为变化申报 | ✅（补两条，见建议 5） | 逐条核对：CLI 上限 ✅、CLI hex 校验 ✅、`serial_session` 上限 ✅、`ssh` 支持 hex ✅、`session/write` hex 容忍空白 ✅、message 统一 ✅。漏项：`serial_session` 开始收字节数组；CLI 空 data / null encoding / 非字符串非数组的拒绝面。`ssh_terminal write/type` 无 `encoding`（`git grep encoding host/ssh-tool.js` 为空），只做纯文本——符合冻结范围（冻结只点了 5 个落点，明令禁给 SSH 工具写入加新编码），自测记录 §六.2 已如实写明「没做」 |
| 7 | 测试质量 | ✅（三处建议） | 表驱动：`ACCEPTED` 11 行 / `REJECTED` 16 行，覆盖四编码 × 合法/非法 × 上限边界 + 三类错误；一致性用例真穿过入口（真 `createSerialLogRpcHandler`、真 `createSerialSessionTool`、真 `createSerialCliBridge` + 真 HTTP `fetch` + 真 discovery 文件），不是复制解码逻辑的镜像。缺口：per-entry code 未断言（建议 6）、utf8 字节 vs 字符（建议 7）、工具入口数组用例绕过 schema（建议 3） |
| 8 | 范围合规 | ✅ | `git show --name-only 1b1732a` 正好 9 个文件：3 个 host 源 + 1 新模块 + 5 个测试；无 `client-src/`、`scripts/`、`locale/`、`client.js`、`docs/` 改动；无夹带重构、无改名噪声；`git status` 干净（只有未跟踪的 `deliverables/`） |
| 9 | 自跑 `npm test` | ✅ | 见 §四。954 例 / 954 绿 / 0 红，与协调者给的数字一致 |

### 3.2 七条冻结决定逐条对照

| # | 冻结决定 | 是否偏离 | 证据 |
|---|---|---|---|
| 1 | 一个 L0 纯解码器 `host/write-data.js`、零 import | **未偏离** | 79 行、零 import、无 fs/net/child_process/Date.now；已登记 L0 清单（`test/architecture.test.mjs:32`） |
| 2 | 四种编码统一：utf8（兼容 text）/hex/base64/字节数组 | **未偏离** | `write-data.js:18-24` 一份别名表，`:46-70` 四分支；五个落点全走它 |
| 3 | 单一上限 `MAX_WRITE_BYTES`，全仓一个值 | **未偏离** | 定义唯一 `write-data.js:12`；`rpc.js` 的常量已删；全仓 grep 无第二处写入上限（其余 `1024*1024` 分属日志/缓冲/CLI body，非写入上限） |
| 4 | hex 容忍空白，去空白后须偶数位 | **未偏离** | `write-data.js:58-61`；RPC 空白 hex 新用例（`test/host-rpc.test.mjs`）与表驱动 `' 41\t0A\n'` 钉住 |
| 5 | 错误形状不变，各入口回自己既有的码，文案由解码器唯一给出 | **未偏离** | 四个码映射逐行确认；`write/*` 三码不外泄；文案只在解码器（`grep 'must be an even number'` 全仓仅 `:60`） |
| 6 | 只做解码统一；open 入参、默认值、CLI 参数、UI 都不动 | **未偏离** | diff 无 `session/open`、无 `scripts/serial-cli.mjs`、无 `client-src/`；`session-tool.js` 只改了 write 的 `data`/`encoding` 两条描述与 `encoding` 枚举来源（默认值由 `text` 写成等价 `utf8`）；`open` 参数、`timeoutMs`、CLI 参数表未动 |
| 7 | 行为变化必须申报 | **未偏离（但有 2 条漏申报）** | §二建议 5。七条中的 6 条申报项与实际一致；遗漏的两条是解码统一的直接后果，不构成越界 |

**明确回答：没有偏离七条冻结决定（7/7 满足）。** 确实存在两处「行为变化申报表不全」（`serial_session` 收字节数组、CLI 的边角拒绝面），属申报完整性问题，已在非阻塞建议里列明补法，不改变范围合规结论。

---

## 四、我方独立验证（不采信自测记录，全部重跑）

1. **全量用例**：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）
   ```
   ℹ tests 954  ℹ pass 954  ℹ fail 0  ℹ duration_ms 97989.5754
   ```
   与协调者给的「954 例全绿」一致。自测记录的 `952/2 红` 也自洽：那两条红来自 `test/manifest.test.mjs:91,118-123`（`locale` 元数据指向 `docs/DETAIL.md` + 该文件存在性），只因全新 worktree 缺被 `/docs/*` 忽略的 `docs/DETAIL.md`；本工作区补了该文件，故全绿。新增 5 条用例，`949 → 954` 的账对得上。
2. **三组定点变异**（为不污染被评审工作区，在 `%TEMP%` 下建 `host/`+`test/`+`package.json` 副本、Junction 复用 `node_modules`，跑单文件后整目录删除；被评审工作区 `git status` 复核仍只有未跟踪的 `deliverables/`）：
   - A `hex 不去空白`（`:58` 换成 `data`）→ **2 红**：`hex 容忍空白`、`session/write 拒绝了 hex 带空格`。与记录一致。
   - B `删掉上限判断`（`:77` 置 `if (false)`）→ **3 红**：`超过上限一个字节`、`默认上限是唯一一份 MAX_WRITE_BYTES`、`session/write 接受了非法输入（超上限）: bytesWritten 1048577`。与记录一致。
   - C `CLI 改回透传`：口径要说清——整段 `decodeWriteData` 删掉（`serial-cli-bridge.js:470-472` 合成一次 `service.write(sessionId, payload.data)`）→ **2 红**，与记录一致；若只把 `decoded.bytes` 换回 `payload.data`（解码仍保留）→ 只有 **1 红**（拒绝用例因解码器仍在而仍绿）。记录的表述建议补一句口径，结论本身成立。
   - 还原后 5/5 绿。
3. **红-绿叙事自洽性**：`红 1 模块缺失（950/947/3）`、`红 2 入口未接（5/3/2，CLI 透传 + 奇数位 hex 被接受）` 与代码时序对得上——只加模块不改入口时，旧 `serial_session`（无 base64/数组、编码枚举 text/hex）与旧 `ssh/terminal/input`（无 hex）会是更早的失败点，最终表现仍是「入口一致性」两条红，量级一致。

---

## 五、复评要求

- 本次结论 🟢 通过，**不要求复评**，合并前无需再走一轮评审。
- 若采纳以下非阻塞项，只需**抽查复评**（不必全量再评）：建议 1（`encoding` 默认值统一收口）、建议 5（补两条行为变化申报）、建议 6（per-entry 错误码断言）。复评时请提供「`{data, encoding:null}` 五入口结论表」与「`cli/validation-failed` 的断言位置」两项证据即可。
- 合并/交接时必须带走的两件事（缺一即环境红灯）：
  1. `docs/ARCHITECTURE.md` 的 L0 表补 `` `write-data` `` 那一行（`.gitignore:26` 忽略了 `/docs/*`，提交里带不走，需开发机主仓同步）；
  2. 确认开发机/CI 上有 `docs/DETAIL.md`，否则 `test/manifest.test.mjs` 的既有两条红会与本次改动混在一起，难分因果。
- 遗留到下一卡（不属本次返工）：`host/serial-worker.js:28` 的同名 `decodeWriteData` 改名；`ssh_terminal write/type` 是否要接 encoding（本卡明令禁止，已在自测记录 §六.2 挂账）；`session-tool.js` 的 `data` schema 是否放宽到数组。
