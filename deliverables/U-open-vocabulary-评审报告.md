# 评审报告 · U-open-vocabulary 串口打开入参词汇统一（item 34）

- 结论：**🟡 有条件通过**（代码本身无阻塞缺陷；2 条阻塞项都在交付物申报文本上，改文档即可，不动代码）
- 评审范围：commit `9f4a97b`（= rebase 后的 `22a524b`，基于 main `5beb343`；`dadb270` 为 rebase 前原始提交）
  13 个文件：`host/serial-open-options.js`、`host/rpc.js`、`host/session-tool.js`、`host/serial-cli-bridge.js`、
  `host/serial-session.js`、`host/serial-transport.js`、`host/serial-worker.js`、`host/serial-service.js`、
  `host/flash-tool.js`、`host/read-backpressure.js`、`test/architecture.test.mjs`、
  `test/serial-open-vocabulary.test.mjs`、`deliverables/U-open-vocabulary-自测记录.md`
- 评审方式：只读。逐文件对照改前（`5beb343`）与改后；全仓 grep；自跑 `npm test`；单文件按压/加载复跑；
  对架构守卫的正则做非破坏性变异探针；对工具入口做边界行为探针。
- 边界声明：未评审 client 视图（item 38）、未评审传输支路（item 36）、未评审 SSH 打开。

## 三个必答问题（先给结论）

1. **词汇是不是只剩一处？**——**入口层是，全仓不是。**
   四个打开入口（RPC `session/open`、工具 `action=open`、工具 `wait-online` 建会话、CLI 桥 `open`）全部只调
   `parseSerialOpenOptions`，没有一个自带默认值、自带枚举或二次加工；`115200` 默认值在 `host/` 与 `index.js` 里
   确实只剩 `serial-open-options.js:12` 一处。但往下两层还有**三处同规则的副本**（都非本次引入、也都从四入口不可达）：
   `host/serial-service.js:419-437` 仍是 path / presencePolicy / intermittent+stableId / absence / reconnect 的第二份
   判定（文案还与词汇表不同）、`host/serial-transport.js:636` 是第二份 baud 校验（`TypeError`）、
   `host/flash-tool.js:125` 是 esptool 自己那份 baud 校验。所以模块头注释「only place that validates and normalizes
   a request」与自测记录 §一#1 的说法**过强**，需按「入口层唯一」表述。

2. **四入口的结论是否真的一致？**——**是，逐字一致。**
   `test/serial-open-vocabulary.test.mjs:201-236` 对 17 字段 × {合法/非法/缺省} × 4 入口断言了 `ok`、
   拒绝码集合必须是 `['session/validation-failed']`、文案集合 size 必须为 1；我另用一次性探针复核了
   `status+baudRate:0`、`wait-online 仅 sessionId`、`wait-online+presencePolicy:'strict' 无 path`、
   `open portPath:42` 四条边角，四处结论与文案同源、无分叉。四入口之所以一致，是因为真正的裁决只在
   一个函数里跑一次（`serial-open-options.js:39-158`），入口只负责把自己的字段名映射进去（`portPath→path`）。

3. **有没有未申报的行为变化？**——**没有未申报的；但有 1 条申报不精确、1 条与冻结口径冲突、1 条边角漏报。**
   - 不精确：自测记录 §三#4 写「拒绝文案统一（RPC 原有文案为准）」。实测 RPC 旧 `validateOpenPayload` 的 20 句
     与词汇表逐字相同，**唯一例外就是 baudRate**：旧 RPC 是「requires a positive integer baudRate」，新文案是
     「baudRate must be a positive integer」——后者其实是**工具旧措辞**。即 RPC 侧这句文案改了，且有客户端可能
     按字符串匹配。这不违反冻结决定 5（文案由词汇表唯一给出），但申报句需要改成「除 baudRate 一句外与 RPC 逐字相同」。
   - 与冻结冲突：冻结决定 4 是「严格度按**最严那套**」，实现在 `serial-open-options.js:102-109` 对
     `reconnectDelaysMs` 选了 **RPC 的规则**（非负有限数，含小数），而工具旧规则更严（只收整数）。
     结果是工具**放宽**了（`session-tool.js:71-74` 的 items 由 `integer` 改成 `number`）。记录 §一#7 把验收口径
     直接改写成了「严格度按 RPC 规则」——这是把冻结文本悄悄换掉，必须由协调者裁定后统一，见阻塞项 B1。
   - 漏报边角：`{action:'wait-online', presencePolicy:'strict'}`（无 path）改前是 `session/not-found`，
     改后是 `session/validation-failed`（`session-tool.js:181-182` 的 `validatesOpen` 只看 presencePolicy 是否给过）。
     方向上是变严、且比改前合理，但记录 §三#8 只写了「纯 sessionId 查询保持 not-found」，没覆盖这条。

## 一、阻塞项（必须修复才能通过）

> 两条都不是代码缺陷：代码的校验、契约、范围、rebase 解冲突我都核过并通过。它们是**交付物申报文本**的问题，
> 不修就会把「最严那套」这个冻结口径和全量测试证据一起带错。

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| B1 | `deliverables/U-open-vocabulary-自测记录.md:24`（§一#7）、`:93`（§三#6）；实现见 `host/serial-open-options.js:102-109`、`host/session-tool.js:71-74` | 冻结决定 4 要求「严格度按最严那套」，实现对 `reconnectDelaysMs` 选了 RPC 的较松规则，工具的 `[10, 1.5]` 由拒变收。记录没有申明「与冻结文本不同」，而是把验收口径改写成「严格度按 RPC 规则」 | 冻结决定 4；`serial-open-options.js:106` `typeof delay === 'number'`；工具旧规则 `Number.isInteger(delay)` | 二选一并落到文本：①承认实现口径为「按 RPC 那套」，把记录 §一#7 与冻结决定 4 的措辞一起订正为「按 RPC 字段集与其规则（含 reconnectDelaysMs 收非负有限数）」；②或把 `serial-open-options.js:106` 收紧成 `Number.isInteger` 并把 `session-tool.js:71-74` 改回 `integer`。**不要两处口径并存。** |
| B2 | `deliverables/U-open-vocabulary-自测记录.md:3`、`:157-164`、`:174-175` | 交付物证据与被评审的树脱节：记录写「从 main `979fe7a` 切出」，全量数字是 `976 tests / 971 pass / 5 fail`；而本次送审的 `9f4a97b` 基于是 `5beb343`，我实测 `992 tests / 992 pass / 0 fail`。§五「受影响既有用例 148/148」与 §一#14「18/18」也需要按 rebase 后的树重取 | 我实测（见第五节）；`git log --format='%h parents=%p'` 显示 `9f4a97b` 的父提交是 `5beb343`，`22a524b` 的父提交才是 `5beb343`——记录对应的是 rebase **前**那棵树 | 补一节「rebase 后复测」：基线改成 `5beb343`，全量改成 `992 / 992 / 0`（可直接引用本报告的实测），并说明 rebase 只多一处 `import {`（见第四节）。原 `976/971/5` 保留为「rebase 前在 WSL 的实测」，不要混用。 |

## 二、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `host/flash-tool.js:5, 41-42, 146`；守卫在 `test/architecture.test.mjs:404-411` | esptool 的烧写波特率默认值不要复用 `DEFAULT_BAUD_RATE`：给 flash-tool 自己的常量（如 `DEFAULT_ESPTOOL_BAUD = 115200`），并在守卫里对 flash-tool 单独豁免或按「会话打开默认值」白名单放行 | 这是**为了过 grep 守卫而做错耦合**：`DEFAULT_BAUD_RATE` 的语义是「打开会话的波特率默认」，esptool `--baud` 是另一个旋钮。今天两者同值所以无行为变化（记录 §三#10 已申明「无行为变化」），但将来把会话默认改成 9600 会静默把烧写降到 9600，是埋雷。守卫不该反向塑造语义。 |
| N2 | `host/serial-service.js:419-437` | 明确 `service.open()` 的这份校验定位为「直接调用者的不变量」并加注释说明「入口校验在 `serial-open-options.js`，此处只保护直调」；或进一步让它复用词汇表 | 现状是**第二份 open 规则**且文案不同（如 `:437` 「must be a non-empty array of non-negative numbers」对 `serial-open-options.js:104/107` 的两句分开文案）。从四入口不可达（词汇表先拒），所以不是缺陷；但它是未来漂移点，且守卫只盯字面量默认值/枚举，盯不到这类规则副本。 |
| N3 | `host/serial-open-options.js:6-7`（模块头注释）、`deliverables/U-open-vocabulary-自测记录.md:18` | 把「the only place that validates and normalizes a request」改成「the only place that **adjudicates an open request coming from an entry point**」 | 与 N2 呼应。现在的表述经不起「那 `serial-service.js:419` 在干什么」这一问。 |
| N4 | `test/architecture.test.mjs:404-411` | 反向扫描改成「剥注释 + 归一化引号与空白、把枚举数组先排序 + 再匹配」，或直接比对取出的 token 集合 | 我做了非破坏性探针（9 个变体）：能红的是扁平 `[ 5, 6, 7, 8 ]`、无空格的 `['none','even','odd']`、`new Set(['none','even','odd'])`、模板串里的 `115200`、不带尾逗号的多行数组；**漏检**的是 `115_200`、双引号枚举 `["none","even","odd"]`、顺序被打乱的枚举 `['bridge','native','unknown']`、内联比较 `v === 'even' \|\| v === 'odd'`、以及带尾逗号的多行数组 `[\n 5,\n 6,\n 7,\n 8,\n]`（正好是 prettier 默认风格）。守卫是按字面写法匹配的，别把「18/18 绿」当成「不可能有第二份规则」。 |
| N5 | `test/architecture.test.mjs:393-401` | 正向断言 `source.includes('parseSerialOpenOptions(')` 也应作用在剥注释后的源码上 | 现在用未剥注释的原文，一行 `// parseSerialOpenOptions(` 注释就能满足「必须调用词汇表」。变异证明（记录 §六）只证了反向那一半真红。 |
| N6 | `host/serial-open-options.js:44-62` | 可选：加一条用例钉住「17 字段之外的键被忽略」 | 现在未知键静默忽略（与改前四入口一致，属既有语义），但没有用例把这个语义锁住，将来想加 `additionalProperties:false` 时会不知道这是不是有意为之。 |
| N7 | `host/session-tool.js:181-182` | `validatesOpen` 对 `wait-online` 的触发条件可与执行路径对齐：只有「会按 stableId 查/建会话」时才校验 | 见「三个必答问题」第 3 条的边角漏报。现在 `presencePolicy:'strict'` 单独出现也会触发校验并要求 path，看起来像拿错理由拒。 |
| N8 | `host/session-tool.js:163` | `portPath` 传非字符串时，文案现在是「session/open requires a non-empty path」，不如旧工具的「portPath must be a string」精确 | 行为是拒（对），只是归因不准；给 AI 调用方的自纠提示变弱了。可接受，故非阻塞。 |
| N9 | `test/dropped-ledger.test.mjs:272, 276-277` | 建议加固（结论：**要加固，但非阻塞，且与本提交无关**）：把 `frames.find(...)` 换成 `frames.filter(...).at(-1)`，或把 `assert.equal(health.droppedLines, warning.total)` 改成 `>=`；或把 `baudRate` 从 5 000 000 降到 1 000 000 | 见下面「6. 已知抖动」的定量分析。 |

## 三、检查项核对（对照任务书 9 条必查）

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 词汇表真的只有一处 | 🟡 入口层成立、全仓不成立 | `host/serial-open-options.js` 零 import（L0，已在 `test/architecture.test.mjs:17-32` 的 `L0_MODULES` 内，本模块在 `:31`）；`grep 115200 host/ index.js` 只剩 `:12`（其余是注释/测试/CLI 脚本）；framing/parity/flow 枚举数组只剩 `:18-23`；**但** `serial-service.js:419-437`、`serial-transport.js:636`、`flash-tool.js:125` 各有一份同规则副本（见 N1/N2，均从四入口不可达） |
| 2 | 四入口都走它、无绕过 | ✅ | `rpc.js:710`、`session-tool.js:188` 与 `:232`、`serial-cli-bridge.js:400` 都只调 `parseSerialOpenOptions` 并直接展开其 `options`（`rpc.js:716`、`session-tool.js:340`、`serial-cli-bridge.js:421`）。**没有**「先默认再校验」，**没有**吞错误改码：四处拒绝都原样用 `validation.message`，码各回自己的（RPC/工具/桥都仍是 `session/validation-failed`） |
| 3 | 行为变化申报准确 | 🟡 | 10 条申报逐条对得上代码（RPC 不传 baud 成功 ✅、工具收 framing ✅ 且链路通到 transport（`serial-session.js:351-356`，`flow` 在 `:356`）✅、CLI 非法值被拒且 400（`serial-cli-bridge.js:350`）✅、`stableId:''` 收严 ✅、`reconnectDelaysMs` 放宽 ✅、非 open 动作不再校验 ✅）；差异见 B1、B2 与第 3 问的「不精确/边角」 |
| 4 | 契约零改动 | ✅ | RPC 路由表、`session/validation-failed`、`{ok,value:{session}}` 形状未动（`rpc.js` diff 只有 `session/open` 一个 case）；RPC 旧文案 20 句里 19 句逐字保留，仅 baud 一句改了（见上）；`kind/stableId/presencePolicy/intermittent` 语义保持：`serial-open-options.js:88-90` 仍强制「intermittent 必须有 stableId」，且校验顺序与旧 RPC 完全一致（presencePolicy → path → baud → kind → stableId → intermittent），多错入参的首句报错不变 |
| 5 | rebase 冲突解决 | ✅ | `22a524b` 与 `9f4a97b` 的树差**只有 +1 行**：`serial-session.js` 补了 `import {`（丢行账本 `:4-8` 与词汇表常量 `:9-21` 两段都在，未互相覆盖）。`node --check` 通过、`import()` 装载成功、导出 `SerialSession/SerialSessionError` 不变；13 个导入标识符全部有使用（计数 ≥2）；未出现「导入后本地又声明同名」的语法冲突 |
| 6 | 测试质量 | 🟢 合格（有可加深处） | 17 字段 × 3 形态 × 4 入口齐；拒绝侧断言**比到码与文案**（`codes === ['session/validation-failed']`、`messages.size === 1`），不是只比 `ok=false`；合法侧还比了归一后的值与「缺省字段必须不出现」（`:220-226`）。守卫变异真红（记录 §六），我用探针复核了它的红/盲区（N4/N5）。可加深处：N6 未知键、N9 抖动 |
| 7 | 已知抖动 | 🟡 建议加固（非阻塞） | 见下节 |
| 8 | 范围合规 | ✅ | `git diff --name-only 5beb343 9f4a97b` 正好 13 个文件，与申报一致；`client-src/`、`scripts/`（含 `serial-cli.mjs`）、`host/ssh-*`、`write-data.js`、`index.js`、`client.js` 全部零改动 |
| 9 | 自跑 `npm test` | ✅ 992/992 | 见第五节 |

## 四、rebase 冲突解决专项（逐条复核）

- 树差证据：`git diff 22a524b 9f4a97b` → `host/serial-session.js | 1 +`，内容就是补上 `import {`。
- 两边都在：`:4-8` 丢行账本（`DroppedLineLedger / DROPPED_LEDGER_ARCHIVED / DROPPED_LEDGER_LOST`），
  `:9-21` 打开词汇（`DATA_BITS_VALUES … STOP_BITS_VALUES`）。没有互相覆盖、没有少一行。
- 逻辑未丢：`DROPPED_LEDGER_ARCHIVED` 用 2 次、`DROPPED_LEDGER_LOST` 用 3 次，账本语义仍在；11 个词汇常量也都有使用。
- L0/语法：`node --check host/serial-session.js` 退出 0；`import('./host/serial-session.js')` 成功。
- **顺带指出一个等价改写**（不是冲突引入，是本次提交自身）：`serial-session.js:62` 的
  `normalizeStopBits` 由 `value === 2 ? 2 : DEFAULT_STOP_BITS` 改成 `STOP_BITS_VALUES.includes(value) ? value : DEFAULT_STOP_BITS`。
  我逐值验算了 `1 / 2 / '1' / '2' / true / 1.5 / undefined`：两者结果完全相同，属安全等价改写，无需处理。

## 五、我自己跑的验证（可复现）

```text
$ node --version
v24.15.0

$ npm test            # 脚本实为 node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 992
ℹ suites 0
ℹ pass 992
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 99000.3725
exit code 0
```

- 与协调者全量跑的 `992/992` 一致；与自测记录的 `976/971/5` 不一致，原因是记录对应 rebase 前那棵树（阻塞项 B2）。
- 注：`node --test <单文件>`（逐文件开子进程）在本沙箱会 `spawn EPERM`，属环境限制；单文件复跑必须带
  `--test-isolation=none`，与 `npm test` 同口径。

## 六、已知抖动：`test/dropped-ledger.test.mjs` 的「暂停溢出」用例

**判定：余量偏紧，建议加固；但与本提交无关（该文件不在本次 diff 里），列非阻塞。**

定量：

- `safeReadPauseMs(5 000 000)` = `round(68 KiB ÷ 500 000 B/s × 1000)` = **139 ms**
  （`host/read-backpressure.js:67-71`，容量 `PAUSED_READ_CAPACITY_BYTES = 68 KiB`）。
- 一次溢出后**先放行 100 ms**（`READ_SAFE_WINDOW_RELEASE_MS`），再按回去，下一段安全窗口 139 ms →
  第二段溢出的告警在**第一段之后约 239 ms** 就发出来（`read-backpressure.js:283-330`、`:339-359`）。
- 用例的断言里 `assert.equal(health.droppedLines, warning.total)`（`:277`）拿的是 `frames.find(...)`
  ＝**第一条**溢出帧，而 `warning.total` 是该帧发出时的**累计**真丢数（`serial-session.js:1156`
  `total: figure.droppedLines`）。**只有「恰好一段溢出」时这两个数才相等**。
- 也就是说：`waitFor(..., 4000)`（`:272`）的余量很足（4000 ms ≈ 28 个窗口），**真正紧的不是等待，而是
  「帧发出 → 读 `getStats()`」之间只有 ~239 ms 的容差**。而 `npm test` 用 `--test-isolation=none`，
  40+ 个测试文件并发跑在这个进程里，长用例（编码类、CLI 启动器、渲染预算）造成 200 ms 以上的事件循环停顿
  完全可能——这一停，第二段溢出就进账，`droppedLines > warning.total` 当场红。
- 与「协调者全量跑偶发失败一次、单跑 10/10、第二次全量 992/992」的现象吻合。我这边单文件 16 次全绿
  （10 次常态 + 6 次 8 进程压载，32 核机器压载不够，未能复现）。

加固建议（任选其一，改动都只在测试里）：

1. 用最后一条溢出帧：`const warning = [...frames].reverse().find(...)` 或 `frames.filter(...).at(-1)`；
2. 或把等式放宽成 `assert.ok(health.droppedLines >= warning.total)`，并另加一条「累计单调」断言；
3. 或把 `baudRate` 降到 `1 000 000`（窗口 ≈700 ms、段周期 ≈800 ms），把容差放大 3 倍以上；
4. 更彻底：给 `ReadBackpressureGate` 注入假时钟（`now` 已是构造参数，`read-backpressure.js:130`），
   让窗口与振铃都可确定，不再依赖真实定时器。

## 七、复评要求

复评只需跑一遍文本与门禁，不需要重读实现：

1. B1 已裁定并落到文本：`U-open-vocabulary-自测记录.md:24`（§一#7）与冻结决定 4 的措辞一致；若选择收紧实现，
   则 `host/serial-open-options.js:106` 为 `Number.isInteger`、`host/session-tool.js:71-74` 回 `integer`，
   并新增/改一条 `reconnectDelaysMs: [10, 1.5]` 的拒绝用例（四入口一并）。
2. B2 已补「rebase 后复测」：基线 `5beb343`、全量 `992 / 992 / 0`，且 §五 与 §一#14 的数字与新基线自洽。
3. §三#4 的文案表述改成「除 baudRate 一句外与 RPC 逐字相同」，并补一句「RPC 侧 baudRate 文案随之变化」。
4. 复评时我会重跑 `npm test` 确认仍是 992/992，并抽查 B1/B2 涉及的两处文本与（若改动）那两条用例的拒绝面。
5. N1/N2/N4/N5 属"要不要现在做"的取舍，不阻塞合入；若接受，建议单独一张卡（守卫与耦合修正），不要塞进本提交。

---

## 复评

- 复评对象：`847b136`（父提交 `9f4a97b`），只核 `9f4a97b..847b136` 的差异与两条阻塞闭环，未重审已通过部分。
- **结论：🟢 通过。**
- 复评依据：`git diff 9f4a97b 847b136` 逐行核对 + 四入口探针实测 + 自跑 `npm test` + 独立复核自测记录里的分数。

### 一、B1（`reconnectDelaysMs` 收紧为非负整数）— 已闭环

改动只有两行代码 + 一处 schema + 两处用例：

- `host/serial-open-options.js:106`：`!Number.isInteger(delay) || delay < 0`，拒绝文案改为
  `session/open reconnectDelaysMs must contain non-negative integers`（`:107`）。
- `host/session-tool.js:74`：`items` 由 `number` 改回 `integer`（与 main `5beb343` 的原状一致，
  即对 AI 调用方的 schema 净变化为零）。
- `test/serial-open-vocabulary.test.mjs:148` 把矩阵非法行由 `[]` 换成 `[10, 1.5]`；`:276-277` 同步了
  整数文案并新增 `[10, 1.5]` 的拒绝断言。

**方向核对（关键）**：这是**纯收紧**、没有夹带放宽。逐个取值验算：旧判据拒「非数字 / 非有限 / 负数」，
新判据 `Number.isInteger` 拒「非数字（`Number.isInteger('5')` 为 false）/ 非有限（`NaN`、`Infinity` 为 false）/
小数 / 负数」，可见 `新拒绝集 ⊇ 旧拒绝集`；`-0` 两边都放行。不存在「原来该拒的现在放过」。

**四入口同步（我自己的探针，不是读用例）**：

| 输入 | RPC `session/open` | 工具 `open` | 工具 `wait-online` | CLI 桥 `open` | 一致 |
|---|---|---|---|---|---|
| `[10, 1.5]` | `validation-failed` / integers 文案 | 同左 | 同左 | 同左 + HTTP 400 | ✅ |
| `[10, -1]` | 同上 | 同左 | 同左 | 同左 | ✅ |
| `[]` | `validation-failed` / non-empty array 文案 | 同左 | 同左 | 同左 | ✅ |
| `[10, 20]` | 成功 | 成功 | 成功 | 成功 + HTTP 200 | ✅ |

四行里每个入口的 `ok/code/message` 三元组完全相同（探针按 `ok|code|message` 去重后 size=1）。

**申报已到位**：记录 §一#7 改成「严格度按最严那套：字段集取 RPC，`reconnectDelaysMs` 取工具旧规则（非负整数）」，
与协调者裁定一致；§二 字段矩阵该行改为「非空数组，元素为非负整数（RPC 旧规则收小数，现收紧）」；
§三#6 明确写成「**RPC 侧**收紧、不是放宽」；§四 新增一条异常场景自测；拒绝文案清单同步为 integers。
记录里已无残留的「按 RPC 规则」旧口径（grep 确认）。

### 二、B2（基线数字订正）— 已闭环

- 记录 `:3` 改为「基于 main `5beb343`；分支最初切自 `979fe7a`，评审后已 rebase」，历史与现状都交代了。
- 新增「rebase 后复测（main `5beb343`）」一节：canonical `992 / 992 / 0`，并把 WSL 侧
  `992/986/6`（rebase 后基线）与 `992/985/7`（修复后最终轮）并列说明，7 条失败逐条归因
  （3 条 `encoding` 的 worktree `.git` 指针、2 条 `serial-cli-launcher` 的 Windows-only TEMP/TMP、
  `断流判据` 与 `暂停溢出` 两条时序抖动），并注明「两套环境数字并列，不混用」。
- 原 `976/971/5` 保留但**已明确标注**「rebase 前，WSL 实测」，不会再被当成本次送审树的证据。

我独立复核了记录里的分组分数，全部对得上（不是抄的；全量 `992/992/0` 见第五节）：

```text
# 记录 §五「受影响既有用例（rebase 后重取）」的 8 个文件
ℹ tests 148   ℹ pass 148   ℹ fail 0

# 记录声称的「词汇表 3/3 + 架构守卫 18/18」
ℹ tests 21    ℹ pass 21    ℹ fail 0      # test/serial-open-vocabulary 3 + test/architecture 18
```

### 三、补写的两条未申报变化 — 已到位且我复核过

- §三#12：`baudRate` 文案由「requires a positive integer baudRate」改为「baudRate must be a positive integer」，
  并点明是「文案统一的唯一例外、采用了工具旧措辞、有按字符串匹配的客户端要注意」。与我上次的判断一致。
- §三#11：`wait-online + presencePolicy:'strict'` 无 path 的错误码由 `session/not-found` 变为
  `session/validation-failed`，**保留并申报**为「错误码变化，不只是文案」。我重跑探针实测：
  `{"action":"wait-online","timeoutMs":1000,"presencePolicy":"strict"}` →
  `code=session/validation-failed`、`message=session/open requires a non-empty path`，与申报吻合；
  §四 也补了对应的异常场景行。
- §三#4 的表述已改为「除 baudRate 一句外与 RPC 旧文案逐字相同」，与我上次给出的订正口径一致。

### 四、范围合规 — 未借机改别的

- `git diff --name-only 9f4a97b 847b136` = 4 个文件：`host/serial-open-options.js`、`host/session-tool.js`、
  `test/serial-open-vocabulary.test.mjs`、`deliverables/U-open-vocabulary-自测记录.md`。四者都是闭环 B1/B2
  所必需的最小集，没有顺手重构、没有新增抽象、没有碰 `serial-service.js` 那份第二规则副本。
- 累计 `git diff --name-only 5beb343 847b136` 仍是**同样的 13 个文件**，与 item 34 申报范围一致；
  `client-src/`、`scripts/`、`host/ssh-*`、`write-data.js`、`index.js`、`client.js` 仍为零改动。

### 五、我自己跑的门禁

```text
$ npm test        # node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 992
ℹ pass 992
ℹ fail 0
ℹ duration_ms 93552.6463
exit code 0
```

与协调者 Windows 侧结果一致（`992/992/0`）。记录里 WSL 的 `985/7` 是环境项与抖动，本环境不复现；
其中 `暂停溢出` 的余量问题已在我的 §六/N9 定量说明，仍属本卡之外。

### 六、剩余问题（都不阻塞通过，不要求再改）

| # | 位置 | 说明 | 建议 |
|---|---|---|---|
| R1 | `host/serial-service.js:437` | 服务层那份第二规则仍写「non-empty array of non-negative numbers」（收小数），与词汇表新口径「integers」措辞不一致。从四入口不可达（词汇表先拒），本卡按裁定未动 | 归到协调者已同意的「守卫盲区」卡里一并收口，别在本卡追加 |
| R2 | `test/serial-open-vocabulary.test.mjs:148` | 矩阵把 `reconnectDelaysMs` 的非法行由 `[]` 换成 `[10,1.5]` 后，四入口对「空数组」这一支不再逐入口覆盖（词汇表单测 `:275` 仍覆盖，且我探针实测四入口对 `[]` 也同拒同文案） | 可选：在矩阵里再加一行 `reconnectDelaysMs(空数组)`；不加也不算缺口 |
| R3 | `deliverables/U-open-vocabulary-自测记录.md:219-233` | 「修复后全量」先给 WSL 的 `992/985/7`，canonical `992/992/0` 在其后段落里 | 可选：给 canonical 那行加一句「以这条为准」，避免只读到 7 条失败的人误判 |

### 七、复评结论

两条阻塞项都已按协调者裁定闭环，两条未申报变化已补写且与代码实测吻合，范围未扩散，门禁 `992/992` 全绿。
**🟢 通过，可以合入。** 上述 R1–R3 均为可选整理项，不影响本卡验收。
