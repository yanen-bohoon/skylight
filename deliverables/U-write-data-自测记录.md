# 自测记录 · U-XXX item 33 串口/SSH 写入的「data → 字节」解码统一

- 分支：`write-data`（从 `8ed5f9f` 切出，评审后 rebase 到 `main` 的 `bf212a3`）
- 提交 1：`1b1732a` → rebase 后为 `cb97cde` refactor(write):「data → 字节」收进一个 L0 解码器，四个写入入口不再各写一份
- 提交 2（评审返工，追加不 amend）：`e4f3a66` fix(write): `encoding:null` 五入口收成一种语义，CLI 拒绝面写进申报
- 未 push、未开 PR。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 新建 L0 纯模块作为唯一解码器，输入 `{ data, encoding, maxBytes }` → `{ ok, bytes }` / `{ ok:false, code, message }` | 读 `host/write-data.js`；`test/write-data.test.mjs` 表驱动 | 通过 | 模块 82 行、零 import；表驱动 13 条合法 + 17 条非法行全绿 |
| 2 | 四种编码统一：utf8（兼容 `text`）、hex、base64、字节数组（0–255 整数） | 表驱动 `ACCEPTED` 11 行，覆盖四种编码 + `text` 别名 + 数组 | 通过 | `write-data: 四种编码的合法输入解出同一份字节` 绿 |
| 3 | `MAX_WRITE_BYTES` 从 rpc 搬进该模块并导出，四个入口同一值 | 全仓 grep `MAX_WRITE_BYTES` | 通过 | 定义只剩 `host/write-data.js:12`；`host/rpc.js` 里的常量与 `WRITE_ENCODINGS` 已删 |
| 4 | hex 容忍空白（去空白后须偶数位十六进制） | 表驱动 `' 41\t0A\n'`、`'41 0D 0A'`、`'   '` 三种 | 通过 | 前两条解出 `410a`；只有空白按 `write/invalid-data` 拒 |
| 5 | 错误形状不变：RPC 仍回既有 code，文案唯一 | 逐入口断言 code，不匹配文案前缀 | 通过 | `session/write`、`serial_session`：`session/validation-failed`；`ssh/terminal/input`：`ssh/validation-failed`；CLI：`cli/validation-failed` |
| 6 | 只做解码统一，不动 open 入参/默认值/CLI 参数/UI | 读 diff：无 `session/open`、`scripts/serial-cli.mjs`、`client-src/`、`client.js` 改动 | 通过 | `git show --stat 1b1732a` 只有 3 个 host 文件 + 1 个新模块 + 5 个测试文件 |
| 7 | 盘点全仓「data → 字节」落点并分类 | 见第二节盘点表 | 通过 | 统一 5 个落点（4 个入口），不动 7 个落点，逐条给原因 |
| 8 | L0 纯度守卫继续绿 | `node --test test/architecture.test.mjs` | 通过 | 13/13 绿，含「L0 core imports only other L0 modules」与「documented L0 list matches the real core」 |
| 9 | 四个入口改为调用它，各自只保留 code 映射 | 读 diff；`write-data: 同一份 data 在四个入口解出同一份字节` | 通过 | 5 条写路径（含 CLI 两个动作）都拿到同一份字节 `410d0a` |
| 10 | 删除重复解码分支与重复常量，grep 不得再有第二处 hex/base64 解码 | 全仓 grep | 通过 | `Buffer.from(…,'hex'\|'base64')` 只剩 `host/write-data.js:65,70`；其余命中是 SSH 密钥材料与 worker 读侧 IPC 帧（见盘点表） |
| 11 | 表驱动用例：编码 × 合法/非法 × 上限边界，覆盖四种编码与三种错误 | `test/write-data.test.mjs` | 通过 | 13 合法 + 17 非法；三种错误码 `write/invalid-encoding`、`write/invalid-data`、`write/too-large` 各有用例 |
| 12 | 各入口一条「同一份 data 结果一致」的用例 | 参数化两张表：6 条合法 payload、5 条非法 payload × 5 个写路径 | 通过 | `同一份 data 在四个入口解出同一份字节` / `同一份非法 data 在四个入口同样被拒` |
| 13 | 旧测试断言宽松行为的逐条说明并迁移 | 见第三节行为变化清单第 6–8 条 | 通过 | 改了 3 个测试文件（`ssh-terminal-rpc`、`host-rpc`、`serial-cli-bridge`） |
| 14 | 红-绿 | 见第五节 | 通过 | 两段红（模块缺失 → 入口未统一），实现后全绿 |
| 15 | 评审返工①：`encoding: null` 五入口一种语义 | 解码器一处归一；表驱动 + 五入口一致性各加 null 行 | 通过 | null/undefined 都按默认 utf8；`encoding: ''` 在五入口一致按 `write/invalid-encoding` 拒（见第七节） |
| 16 | 评审返工②：补齐行为变化申报 + CLI 拒绝面精确断言 | 第三节第 9–11 条；`write-data: CLI 的非法写入精确回 cli/validation-failed` | 通过 | 四种非法输入 × CLI 两个动作，断言 code 精确等于 `cli/validation-failed` 且文案来自解码器 |
| 17 | 评审返工③：rebase 到新 main（`bf212a3`） | `git rebase main` + 全量 `npm test` | 通过 | 无冲突落地；main 侧的 CLI 读通道作用域与 `requireScope` 收口保留（见第七节） |

## 二、盘点表：全仓「data → 字节」落点

### 2.1 统一了（带 encoding 的数据解码，全部改调 `decodeWriteData`）

| 落点 | 位置 | 原状（漂移点） | 现在 |
|---|---|---|---|
| RPC `session/write` | `host/rpc.js` `validateWritePayload`（解码在 :610） | utf8/hex/base64/字节数组；1 MiB；hex **不许空白**；`encoding:null` 被 `?? 'utf8'` 收下 | 调解码器，只把 message 包进 `session/validation-failed` |
| RPC `ssh/terminal/input` | `host/rpc.js` `validateTerminalInputPayload`（解码在 :546） | utf8/base64/字节数组；1 MiB；**没有 hex**；`encoding:null` **被拒**（与上一行相反） | 同上，码是 `ssh/validation-failed` |
| 工具 `serial_session write` | `host/session-tool.js` `parseArgs`（:181）+ dispatch（:350） | text/hex；**无上限**；hex 去空白后校验；**无 base64**；`encoding:null` 被 `?? 'utf8'` 收下 | 解码在 `parseArgs`（保持「先验 data、再找会话」的报错顺序），码 `session/validation-failed` |
| CLI `write` | `host/serial-cli-bridge.js`（:470） | **零校验、无上限、原样透传**；`encoding:null` 被拒 | 调解码器，码 `cli/validation-failed` |
| CLI `ssh-write` | `host/serial-cli-bridge.js`（:486） | **零校验**，非字符串一律当空串；`encoding:null` 被拒 | 调解码器，码 `cli/validation-failed`；`transcriptText` 仍是调用方原句 |

### 2.2 没动：命名键编码（卡片明确不动）

| 落点 | 原因 |
|---|---|
| `host/ssh-tool.js` `keysToBytes`（`ssh_terminal keys`）+ `host/terminal-keys.js` `KEY_DEFINITIONS` | 按键名 → 字节，不是 `data + encoding`；已有唯一实现在 L0 |

### 2.3 没动：不是「调用方编码」，是 IPC 信封或「下游已归一成字节」

| 落点 | 原因 |
|---|---|
| `host/serial-worker.js` `decodeWriteData(message)`（:28） | 子进程收 IPC 的 write 消息：父进程本来就把 Buffer 展开成字节数组（`serial-transport.js:801-815`），那个 base64 分支只服务「序列化 Buffer」的旧形状。**与 L0 解码器同名但不同层**（模块私有、不 export）；本卡不顺手合并或改名，按「不做超范围整理」留在原地 |
| `host/serial-session.js` `normalizeWriteData`（:120） | 入口之后的字节形状归一（Buffer/Uint8Array/ArrayBuffer/string），不认识 hex/base64、不管上限 |
| `host/ssh-terminal-session.js` `normalizeBytes`（:70）、`host/ssh-pty.js`（:47）、`host/terminal-screen.js`（:49） | 同上 |
| `host/serial-transport.js` `#handleMessage` 的 base64（:904-907） | 读侧：worker 数据帧解码，不是写入 |

### 2.4 没动：纯文本写入 / 客户端即时校验

| 落点 | 原因 |
|---|---|
| `host/ssh-tool.js` `write` / `type`（:947-1038） | 只有 `text`（`data` 是别名）+ `lineEnding`，没有 encoding 参数；**卡片禁止给写入加新编码**，故不接解码器 |
| `client-src/model/serial-log-model.js` 的 hex 输入预检（:4293-4302） | 是界面的即时提示，不做解码（只把字符串 + encoding 名发给 RPC）。规则已与解码器逐条相同（去空白、偶数位、`utf8/hex/base64` 三名），不会出现「界面放行、Host 拒绝」的分岔；`client-src/` 属本卡禁动范围 |
| `scripts/serial-cli.mjs` `write` / `ssh-write` | CLI 参数与通道不改；它发的是普通字符串 → 走解码器默认 utf8 路径 |

## 三、行为变化清单（解码统一的直接后果）

1. **CLI 写入开始有上限**：`write` / `ssh-write` 超过 1 MiB 回 `cli/validation-failed`（以前零校验透传）。
2. **CLI 写入的 hex 开始校验**：`'abc'`（奇数位）、`'0g'` 不再发出去；以前原样当文本写出（红阶段实测 `bytesWritten: 3`）。
3. **`serial_session write` 开始有上限**（1 MiB）；以前没有。
4. **`ssh/terminal/input` 开始支持 hex**（以前只有 utf8/base64）；`text` 也成了 `utf8` 的合法别名。
5. **`session/write` 的 hex 开始容忍空白**：`'41 0A'` 与 `'410a'` 同义（沿用工具侧更宽的那一份）。
6. **`serial_session write` 的 encoding 收齐**：`encoding` 枚举由 `WRITE_ENCODINGS` 生成（`utf8`/`text`/`hex`/`base64`），默认值由 `text` 改写成等价的 `utf8`；`base64` 以前被工具自己拒。
7. **校验失败的 message 由解码器统一给出**，不再带 `session/write …`／`ssh/terminal/input …` 入口前缀；**错误码与响应形状不变**。
8. **CLI `ssh-write` 交给终端会话的是字节**（`session.write` 本来两种都收）；`transcriptText` 仍是调用方原句 data，逐字不变。
9. **`serial_session write` 现在接受字节数组**（`data: [0x41, 0x0d, 0x0a]`）：以前工具只收字符串 + `text`/`hex`，非字符串直接被 `typeof args.data !== 'string'` 挡掉；现在与 RPC 两个入口一样走 `decodeWriteData` 的数组分支（`test/write-data.test.mjs` 的「字节数组」一行在工具入口也断言 `ok: true`）。工具 schema 里 `data` 仍声明为 `string`（不给模型多一种写法），接受面只是不再比 schema 更窄。
10. **CLI `write` / `ssh-write` 的拒绝面变了**（以前零校验透传，什么都写出去）：
    - 空 data（`data: ''` 或没给）→ `cli/validation-failed`，文案 `data must not be empty`；以前 `write` 直接把空串交给 `session.write`、`ssh-write` 把非字符串当空串「成功地」写 0 字节。
    - 非法 encoding（`utf16`、空串、数字）→ `cli/validation-failed`，文案 `encoding must be one of …`；以前完全忽略 `encoding` 字段。
    - 超 1 MiB → `cli/validation-failed`（见第 1 条）。
    - CLI 脚本本身（`scripts/serial-cli.mjs`）没变，`write --data` 发的仍是普通字符串 → 走默认 utf8，正常写入行为不变。
11. **`encoding: null` 五入口收成一种语义**：`null` 与 `undefined` 同义（「没给 encoding」），按默认 utf8 处理。改前 `session/write` 与 `serial_session write` 用 `?? 'utf8'` 收下、`ssh/terminal/input` 与 CLI 两个动作直接拒（评审点位），同一条请求换个入口结论相反。

旧用例迁移（逐条）：

| 用例 | 旧断言 | 处理 |
|---|---|---|
| `test/ssh-terminal-rpc.test.mjs`「decodes utf8 and base64…」 | `{ data:'x', encoding:'hex' }` 在非法列表里 | 换成 `'0g'`（真非法 hex），并新增一条 hex 成功用例（`'03 04'` → `[0x03,0x04]`），标题补 hex |
| `test/host-rpc.test.mjs`「decodes utf8, hex, base64…」 | 只有无空白 hex | 新增 `'41 0A'` → `410a`，钉住空白容忍 |
| `test/serial-cli-bridge.test.mjs`「ssh-write records agent input…」 | `sshWrites[0].data === 'uname -a\r'`（字符串） | 改成 `Buffer.from('uname -a\r')`，并加断言 `transcriptText` 仍是原句 |

## 四、涉及文件

新增：

- `host/write-data.js`（L0 解码器，82 行，零 import）
- `test/write-data.test.mjs`（表驱动 + 入口一致性 + CLI 精确断言，3 张表，310 行）

修改：

- `host/rpc.js`：两个校验器改调解码器；删 `MAX_WRITE_BYTES`、`WRITE_ENCODINGS`；`ssh/terminal/input` 的值对象不再带没人读的 `encoding` 字段（`null` 归一后它没有第二个用途）
- `host/session-tool.js`：写分支解码收口；`encoding` 枚举由 `WRITE_ENCODINGS` 生成
- `host/serial-cli-bridge.js`：`write` / `ssh-write` 改调解码器
- `test/architecture.test.mjs`：`L0_MODULES` 加 `host/write-data.js`
- `test/host-rpc.test.mjs`、`test/serial-cli-bridge.test.mjs`、`test/ssh-terminal-rpc.test.mjs`：迁移/补用例

本地未入库（`/docs/*` 被 `.gitignore` 忽略）：

- `docs/ARCHITECTURE.md`：L0 表加 `` `write-data` ``（否则 architecture 的「文档 L0 清单」守卫会红）。**开发机主仓库那份需要同步这一处**，否则那边会红。
- `docs/DETAIL.md`：协调者补进工作区的被忽略文件，rebase 未动它，两条 manifest 基线失败据此转绿。

## 五、红-绿证据

### 红 1：只有用例、没有模块

```
✖ test\write-data.test.mjs (0.086ms)
ℹ tests 950 / pass 947 / fail 3        ← 3 = 2 条基线 + 本文件加载失败
```
（基线，即本条用例之前：`tests 949 / pass 947 / fail 2`，两条都是缺被忽略的 `docs/DETAIL.md`。）

### 红 2：模块有了、四个入口还没接（这才是本卡真正要修的漂移）

```
✔ write-data: 四种编码的合法输入解出同一份字节
✔ write-data: 非法输入按三类错误拒绝，且文案只有一份
✔ write-data: 默认上限是唯一一份 MAX_WRITE_BYTES
✖ write-data: 同一份 data 在四个入口解出同一份字节
  AssertionError: CLI write 交给会话的应当是字节（utf8）
✖ write-data: 同一份非法 data 在四个入口同样被拒
  AssertionError: CLI write 接受了非法输入（hex 奇数位）: {"ok":true,"action":"write","sessionId":"s1","bytesWritten":3}
ℹ tests 5 / pass 3 / fail 2
```

### 绿：实现后

```
✔ write-data: 四种编码的合法输入解出同一份字节
✔ write-data: 非法输入按三类错误拒绝，且文案只有一份
✔ write-data: 默认上限是唯一一份 MAX_WRITE_BYTES
✔ write-data: 同一份 data 在四个入口解出同一份字节
✔ write-data: 同一份非法 data 在四个入口同样被拒
ℹ tests 5 / pass 5 / fail 0
```

### 定点变异（证明用例会叫）

| 变异 | 结果 |
|---|---|
| `decoded = data`（hex 不去空白） | 2 红：`hex 容忍空白`、`session/write 拒绝了 hex 带空格` |
| 删掉 `bytes.length > maxBytes` 判断 | 3 红：`超过上限一个字节`、`默认上限是唯一一份`、`session/write 接受了非法输入（超上限）: bytesWritten 1048577` |
| CLI `write` 改回 `payload.data` 透传 | 2 红：`CLI write 交给会话的应当是字节`、`CLI write 接受了非法输入（hex 奇数位）` |

三组变异均已还原，还原后 5/5 绿。

### 全量 `npm test` 尾部（轮 1，rebase 之前、`docs/DETAIL.md` 还没补进工作区）

```
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary
ℹ tests 954
ℹ pass 952
ℹ fail 2
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 95298.9279
```

两条失败与当时基线同名、同因：全新 worktree 没有 `docs/DETAIL.md`（`/docs/*` 被忽略，属既有环境伪影）。轮 1 新增 5 条用例，`949 → 954`。`build-client` 不需要跑（没碰 `client-src/`、`client.js`）。rebase 后的最终尾部见第七节。

## 六、未覆盖项 / 遗留

1. `docs/ARCHITECTURE.md` 的 L0 表改动只在 worktree 本地（`/docs/*` 被忽略），需开发机主仓库同步。
2. `ssh_terminal` 的 `write` / `type` 仍是纯文本、没有 `encoding`；给它们加编码属下一张卡的取舍，本卡被明确禁止加新编码。
3. `host/serial-worker.js` 里同名的 `decodeWriteData(message)`（IPC 信封解码）保留原名，未合并——不同层，且本卡禁止超范围整理。
4. 未做真机/真 CLI 脚本的手工联调：证据来自测试（含 `serial-cli-launcher` 的端到端用例与 `serial-cli-bridge` 的真 HTTP）。
5. `maxBytes` 目前只有测试传值（四个入口都用默认 1 MiB）；它在契约里是解码器入参的一部分，本轮不对外暴露成可配置项。
6. `encoding: ''`（空串）按「显式给了个非法值」拒，不按「没提供」收：`??` 只吞 `null`/`undefined`。五入口一致，语义写进了解码器注释；若 owner 认为空串也该落默认，改那一行即可。

## 七、评审返工轮（`encoding:null` 统一 + 申报补齐 + rebase）

### 7.1 `encoding: null`：定语义，且只在一处定

评审点位属实：`rpc.js` 两个端点结论相反（`session/write` 用 `?? 'utf8'` 收下，`ssh/terminal/input` 用 `=== undefined` 判断，`null` 漏到解码器按未知编码拒），CLI 两个动作与工具也各说一套。

定的是评审建议的那一条：**`null` 与 `undefined` 同义 = 「没给 encoding」，按默认 utf8 处理。**

理由（都可在代码里核对）：① panel 的输入框发的就是 `utf8`/`hex`，从没有「显式 null 表达别的意思」的调用方，收下它破坏面最小；② 五个入口里原本已有一半（`session/write`、`serial_session write`）是这么理解的，反着定要改掉它们；③ 「拒掉 null」不会让任何一方更安全——`null` 不是一种编码，拒它只会把「没给字段」误判成「给了个坏值」。

落点只有一处（`host/write-data.js:39-43`）：

```js
export function decodeWriteData({ data, encoding = null, maxBytes = MAX_WRITE_BYTES } = {}) {
  // `null` 与 `undefined` 同义：调用方「没给 encoding」，按默认 utf8 走。
  // 这句话只在这里说一次——入口里各写一遍 `?? 'utf8'` 正是同一份 data 在不同入口
  // 结论不一的老病（`{ data, encoding: null }` 曾在一半入口被拒、另一半被接受）。
  const canonical = CANONICAL_ENCODING[encoding ?? 'utf8'];
```

入口侧因此删掉三处各写一遍的默认值（`rpc.js` 的 `=== undefined ? 'utf8' : …` 与 `?? 'utf8'`、`session-tool.js` 的 `?? 'utf8'`），全部改成原样透传 `payload.encoding` / `args.encoding`。grep 结果：`?? 'utf8'` 现在全仓只剩解码器里那一处。

边界：`encoding: ''` 仍是非法值（`??` 只吞 `null`/`undefined`），五入口一致按 `write/invalid-encoding` 拒，已加进两张表钉住。

### 7.2 五入口一致性用例的结果

两张表各加了一行，跑的是同一套五条写路径（`session/write`、`ssh/terminal/input`、`serial_session write`、CLI `write`、CLI `ssh-write`）：

- `SHARED_CASES` 加 `{ data: 'AT\r\n', encoding: null }` → 6 条合法 payload × 5 条路径，**全部接受，且解出的字节都是 `41540d0a`**（每条路径都断言「恰好写一次」「交给会话的是 Buffer」「hex 与其它入口相同」）。
- `SHARED_REJECTS` 加 `{ data: 'x', encoding: '' }` → 5 条非法 payload × 5 条路径，**全部拒绝且没有一条写到会话**。
- 解码器表里另加了 `encoding: null` 与 `encoding: undefined` 两行，以及 `encoding: ''` 一行。

### 7.3 CLI 拒绝面的精确断言

评审指出 `write-data.test.mjs` 里只断言「code 是字符串」等于没断言。新增 `write-data: CLI 的非法写入精确回 cli/validation-failed`：4 种非法输入（空 data、奇数位 hex、非法 encoding、超上限）× CLI 两个动作，逐条断言

```js
assert.equal(body.error.code, 'cli/validation-failed');
assert.match(body.error.message, /must not be empty|even number of hexadecimal digits|encoding must be one of|exceeds \d+ bytes/);
```

外加「被拒后 `cliWrite` / `cliSshWrite` 一个字节都没写出去」。文案断言同时钉住「文案只有解码器那一份」（改文案必须回到表里改）。

### 7.4 红-绿（本轮）

红：只加用例、不改实现时，正好命中评审点位的两条——

```
✖ write-data: 四种编码的合法输入解出同一份字节
  AssertionError: encoding:null 等于没给: {"ok":false,"code":"write/invalid-encoding", …}
✖ write-data: 同一份 data 在四个入口解出同一份字节
  AssertionError: ssh/terminal/input 拒绝了 encoding:null: {"ok":false,"error":{"code":"ssh/validation-failed", …}}
ℹ tests 6 / pass 4 / fail 2
```

绿：解码器里加上 `?? 'utf8'` 并删掉入口三处默认值后 `6/6 绿`。

定点变异：把解码器改回修前形状（默认值 `encoding = 'utf8'`、不做 `??` 归一）→

```
✖ write-data: 四种编码的合法输入解出同一份字节
  AssertionError: encoding:null 等于没给: {"ok":false,"code":"write/invalid-encoding", …}
✖ write-data: 同一份 data 在四个入口解出同一份字节
  AssertionError: session/write 拒绝了 encoding:null: {"ok":false,"error":{"code":"session/validation-failed", …}}
ℹ tests 6 / pass 4 / fail 2
```

已还原，还原后 6/6 绿。（中途还试过「只留 `encoding = null` 默认、不加 `??`」，那是更狠的变异：五条用例红，因为所有不传 encoding 的正常写入都会挂。）

### 7.5 rebase 到新 main

```
$ git rebase main
Successfully rebased and updated refs/heads/write-data.

cb97cde refactor(write): 「data → 字节」收进一个 L0 解码器，四个写入入口不再各写一份
bf212a3 fix(serial): 补上 CLI 读通道与 wait-online 落点，作用域规则收成一份
8ed5f9f fix(serial): 串口会话查找按项目收口，读写关与烧录走同一个作用域漏斗
```

无冲突（main 的改动落在我改动之外的区域）。逐条复核 main 侧没有被回退：

- `host/rpc.js` 的 `import { GLOBAL_SCOPE, entryVisible, resolveScope }` 仍在，`GLOBAL_SCOPE` 用了 3 处；
- `host/project-scope.js` 的 `requireScope` 仍在并被 registry / service 调用；
- `host/serial-cli-bridge.js` 的 `GET /stream` 作用域门禁（`resolveCallerScope` → `resolveScope` → `findSerialSession` 404）原样保留，我的改动只在 `/rpc` 的 `write` / `ssh-write` 两个分支；
- `host/session-tool.js` 的 `waitOnline` 补的 `projectKey` / `dshSessionId` 原样保留。

### 7.6 rebase 后的全量测试

```
ℹ tests 958
ℹ pass 958
ℹ fail 0
ℹ duration_ms 97934.5549
```

`docs/DETAIL.md` 补齐后两条 manifest 基线失败也转绿，全量 958/958/0（main 是 952，轮 1 的 5 条 → 957，本轮新增 1 条 → 958）。`build-client` 仍不需要跑：没碰 `client-src/` 与 `client.js`。
