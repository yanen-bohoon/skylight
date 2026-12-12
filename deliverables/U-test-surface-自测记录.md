# 自测记录 · U-test-surface 测试穿过真接口（item 41）

## 〇、结论与提交

- 分支：`test-surface`，从 `main`（`b8ebce2`）切出。
- 提交：`08ae8dc422a98ebae5db2d67501950962bbc34b3`（中文 commit，未 push、未开 PR）。
- 五件事全部落地：归档挂接服务/测试共用、流路径单一来源 + 漂移守卫、三处源码正则改行为断言、最新会话守卫改语法结构判定、item 38 两条遗留订正。
- 全量：Windows Node v24.15.0 **1014/1014 全绿**；WSL 下 1011 过 / 3 条既有环境项（与改动前基线逐条相同，见 §三）。

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 归档挂接不再由测试手抄，覆盖 `open-failed` | 服务与测试同调 `host/log-persister.js`；打坏该分支跑新旧测试 | 通过 | §二.1、§四 M1 |
| 2 | 跨半常量/路径字符串单一来源 + 漂移守卫 | 生成区登记 + 字面量扫描 + 生成副本比对 + 两侧改坏 | 通过 | §二.2、§四 M2 |
| 3 | 三处源码正则断言改行为断言，删真调用会红 | 真实 layout effect / 渲染树 / 模块文案表；逐条删调用 | 通过 | §二.3、§四 M3 |
| 4 | 守卫四条结构缺口 + 债务名单两句文案 | 结构解析器 + 6 条变异用例 + 真实 Host 探针 + 债务扫描 | 通过 | §二.4、§四 M4 |
| 5 | item 38 遗留：992 订正、键集合不变量 | 改记录基线说明；删一个视图键验证键集断言 | 通过 | §二.5、§四 M5 |
| — | `npm test` 全绿（按实际加减） | 全量两轮（改动前/后） | 1011 过 / 3 条既有环境项 | §三 |

## 二、五件事各自怎么落

### 1. 归档挂接收成一段共用代码

- 新增 `host/log-persister.js` 的 `attachLogPersister({ archive, session, sessionId, projectKey, path, baudRate, createdAt })`。回压（`holdReading`/`releaseReading`）、失败上报（`onFailure`）、打开失败吞下并报 `logs/open-failed`、`setLinePersister` 全部只此一份。
- `host/serial-service.js` 删除私有 `#attachLogPersister`，改为调用它；打开前的 meta 先算一份，`projectKey` 仍由服务用 `resolveProjectKey` 解析后传下去（作用域规则不搬家）。
- `test/log-persist.test.mjs` 删除手抄的 `attachPersister`，6 处全部改调共用函数；“日志目录不可写”用例不再手工 `notePersistFailure`，而是让共享挂接真的打开失败 → 断言返回 `null`、dropped 帧 `logs/open-failed`、消息含 `EACCES`。

### 2. 跨半常量单一来源 + 漂移守卫

- 选**生成区**通道（两条路径只需要逻辑一致，不需要字节级复制；既有 `REGIONS` + seam guard + client-src-drift 可直接复用）。
- 新增 L0 模块 `host/stream-paths.js`，导出 `SERIAL_LOG_STREAM_PATH`、`SSH_TERMINAL_STREAM_PATH`。
- `host/stream.js`、`host/ssh-terminal-stream.js` 改为 import 后 re-export；`client-src/model/serial-log-model.js` 直接 import；删除 `client-src/lib/model-constants.js` 里的第二份 SSH 常量；串口模型里内联的 `'/serialLog/stream'` 改用常量；两个 bench 脚本也不再写死路径。
- 登记：`scripts/build-client.mjs` 的 `REGIONS`（44 个生成区）、`test/architecture.test.mjs` 的 `SHARED_KERNEL` 与 `L0_MODULES`、`docs/ARCHITECTURE.md`（L0 清单、生成区计数、通道示例）。
- 新增 `test/stream-path-drift.test.mjs`（3 条）：
  1. `host/`、`client-src/` 里出现任何流路径字面量（`/serialLog/stream`、`/serialLog/ssh/terminal/stream`）即红，只允许在 `host/stream-paths.js`；
  2. `client.js` 的生成副本与源文件逐字一致，且每个值只出现一次；
  3. 两个 Host 流模块导出的就是共享常量。

### 3. 三处源码正则断言改行为断言

- **面板接线（`test/log-render-budget.test.mjs`）**：新增只跑 layout effect 的 React 替身（`boot({ react })`，`test/client-harness.mjs` 支持注入），渲染面板后真的执行 effect，断言 `logModel.syncLogViewport` 收到挂载元素；同时用带 setter 的元素钉住“面板自己不许写 `scrollTop`”。旧断言的漏洞可直接复现：把真调用改成注释后，旧正则仍然匹配注释文本（`true`），新测试红。
- **动作按钮分组（`test/client.test.mjs`）**：删掉对 `terminal-view.js` 的源码切片与 `actionButton(` 正则；保留的渲染树断言已经要求 `dsl-pane-action-group` 唯一、且三个 `data-dsl-action` 都在该组内。CSS 换行阈值仍读 `panel-css` 源码（CSS 不在测试里求值）。
- **SSH 错误码（`test/ssh-failure.test.mjs`）**：改为从 `client-src/lib/error-copy.js` import `CONNECTION_ERROR_INFO`，逐个 `hasOwnProperty` 比对；不再读 `client.js` 文本找 `'code': {`。

### 4. 守卫缺口（item 42 复评 5 条）

新增 `test/architecture-guards.mjs`（纯解析器）与 `test/architecture-guard-mutations.test.mjs`（6 条自动化变异用例），`architecture.test.mjs` 改用解析器：

1. **括号包一层**：先向前跨过成员访问得到根表达式，再吃掉分组括号；`(this.#registry.byKind(…)).at(-1)` 变红。
2. **拆成两条语句**：识别赋值左侧变量名，在所在 `{}` 块内追踪该变量的后缀链；`const list = byKind(…); list.at(-1)` 变红。
3. **`.at (-1)` 带空格**：方法名与 `(` 之间允许空白（`?.` / `at?.(…)` 也认）。
4. **`length - 1` 误伤面**：只在**用作下标**时算（`list[list.length - 1]`），`slice(0, n - 1)`、`n.length - 1`、`Math.min(3, n.length - 1)` 不再误伤。
5. **债务名单两句逐字文案**：`KNOWN_OPEN_RULE_COPIES` 补登 `reconnectDelaysMs` 的两句；并新增“词汇表反向发现”——从 `serial-open-options.js` 抽取 `session/open …` 固定文案，别处逐字出现且未登记就红（此前名单驱动扫描看不见“名单里没有的新句子”）。

结构边界（做不到的已写明）：无分号 ASI 的跨语句写法不覆盖（仓库统一分号）；`const i = list.length - 1; list[i]` 需要数据流分析，不覆盖，最近的 `list[list.length - 1]` 已拦；债务自动发现只认逐字 `session/open …`，改前缀/改写措辞的副本仍靠既有 needle 登记。

### 5. item 38 两条遗留

- `deliverables/U-session-view-自测记录.md`：文首与 §八加订正说明——992 是 item 38 当时的运行口径，当前 `main` 已是 1005；历史原始输出保留并标注为历史，不再冒充当前基线。
- `test/session-view-shape.test.mjs`：`getSnapshot` 用例不再抽查 5 个键，改为「会话视图与空视图键集完全一致」+「快照顶层覆盖视图全部键且逐键同值」；空态用例同样断言快照展开整份空视图。

## 三、测试尾部

> 这里是 item 41 交付时的运行记录；评审修复（B1/N1–N6）后的数字见 §七。

改动前基线（同一 worktree、同一命令）：

```
ℹ tests 1005  ℹ pass 1002  ℹ fail 3
```

改动后全量：

```
$ npm test
ℹ tests 1014
ℹ pass 1011
ℹ fail 3
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 107375.71
```

新增 9 条 = `test/stream-path-drift.test.mjs` 3 条 + `test/architecture-guard-mutations.test.mjs` 6 条。

3 条失败与基线逐条相同，均为仓库既有 WSL 环境项，不是本次引入：

1. `serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录…`
2. `serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录`
3. `断流判据: 3 秒收不到任何帧就报「中断 N 秒」…`（WSL 计时抖动）

同一份代码换仓库测试的目标语义（Windows Node）：

```
$ "C:\Program Files\nodejs\node.exe" --test --test-isolation=none "test/*.test.mjs"   （v24.15.0）
ℹ tests 1014
ℹ pass 1014
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 97330.22
```

上述 3 条在 Windows 下所属的两个文件单跑 60/60 通过（`serial-cli-launcher` + `stream-gap-client`）。

分项复跑：`log-persist` 33/33；`architecture + guard-mutations` 27/27；`stream-path-drift` 3/3；`session-view-shape` 4/4；`log-render-budget` 26/26；`encoding + client-src-drift + client-src-isolation` 17/17。

## 四、变异证据（模拟改坏 → 红）

| # | 变异 | 结果 |
|---|---|---|
| M1a | `serial-service.js` 里删掉对 `attachLogPersister` 的真实调用 | `log-persist` 红：`服务端到端：打开瞬间的 boot log 也落盘…`（32/33） |
| M1b | `log-persister.js` 的 `open-failed` 分支改为 `throw` | `log-persist` 红：`日志目录不可写…`（32/33） |
| M1c | 用 HEAD 版旧测试 + M1b 的坏分支 | 旧测试 **33/33 绿**——证明改前测试没穿过接口；新测试才能红 |
| M2a | `host/stream.js` 路由重新内联 `'/serialLog/stream'` | `stream-path-drift` 红：字面量出现在 `host/stream-paths.js` 之外 |
| M2b | 只改 `host/stream-paths.js` 的值、不重建 `client.js` | `stream-path-drift` 红：生成副本与源不一致 |
| M3a | 注释掉 `panel.js` 的 `logModel.syncLogViewport(...)` 后重建 | 新行为测试红（calls 为空）；旧正则对注释文本仍匹配（`true`） |
| M3b | `terminal-view.js` 的分组类名改掉后重建 | `client.test` 窄面板用例红：`expected exactly one pane action group, found 0` |
| M3c | 从 `CONNECTION_ERROR_INFO` 删掉 `'ssh/auth-failed'` | `ssh-failure` 红：该码没有 Client 文案 |
| M4a | `host/` 放入含四种取最新写法的探针文件 | 守卫红：直接链 + 变量中转两类都报 |
| M4b | 债务名单撤掉两句、但副本仍在 | 守卫红（新增的词汇表反向发现生效） |
| M4c | 别处新抄一句未登记的词汇表文案 | 守卫红：`未登记 … session/open dataBits must be 5, 6, 7, or 8` |
| M5 | 空视图删掉 `copyStatus` 键 | `session-view-shape` 红两条：键集不一致、快照键集不一致 |

## 五、涉及文件清单

新增：

- `host/log-persister.js`（服务/测试共用的归档挂接）
- `host/stream-paths.js`（L0，两个流路径的唯一来源）
- `test/architecture-guards.mjs`（结构判定解析器，测试辅助，不被 `test/*.test.mjs` 直接执行）
- `test/architecture-guard-mutations.test.mjs`（6 条变异红证）
- `test/stream-path-drift.test.mjs`（跨半流路径漂移守卫）

修改：

- 生产/构建：`host/serial-service.js`、`host/stream.js`、`host/ssh-terminal-stream.js`、`client-src/lib/model-constants.js`、`client-src/model/serial-log-model.js`、`client.js`（重建生成区）、`scripts/build-client.mjs`、`scripts/bench-serial-read-backpressure.mjs`、`scripts/bench-stream-backpressure.mjs`
- 测试：`test/log-persist.test.mjs`、`test/log-render-budget.test.mjs`、`test/client.test.mjs`、`test/client-harness.mjs`、`test/ssh-failure.test.mjs`、`test/architecture.test.mjs`、`test/session-view-shape.test.mjs`
- 文档：`docs/ARCHITECTURE.md`（L0 清单、44 个生成区、共享通道示例）、`deliverables/U-session-view-自测记录.md`（基线订正）

未新增依赖；未改错误码、文案、RPC 形状；未碰 command-guard。

## 六、未覆盖项 / 遗留

1. WSL 下既有环境失败：本次复跑为 2 条（§七），Windows Node 1018/1018 全绿。
2. 最新会话守卫的结构边界（与 `test/architecture-guards.mjs` 文件头同步维护）：
   - **已覆盖**：直接链/跨行链/括号内联/变量中转；`.at(-1)`、`.at(- 1)`、`?.at?.(-1)`；`.at(x.length - 1)`（同语句或经变量）；`.slice(-1)`、单参数 `.slice(x.length - 1)`；`arr[arr.length - 1]` 下标；`.pop()`、`.findLast(...)`、`.reverse()[0]` / `.toReversed()[0]` / `.reverse().at(0)`。
   - **未覆盖**：无分号 ASI 的跨语句写法（仓库统一分号）；先算下标 `const i = n.length - 1; arr[i]`（需要数据流，最近的 `arr[arr.length - 1]` 已拦）；`[...byKind(…)].at(-1)`、`Array.from(byKind(…)).at(-1)`（后缀链在容器边界断开）；`.at(getList().length - 1)`（参数里再套函数调用）；`.slice(0).at(-1)` 这类多绕一步的链。
3. 打开规则债务的自动发现只认逐字 `session/open …`；改前缀或措辞的副本仍依赖既有 needle 登记（`presencePolicy…`、`Number.isInteger(dataBits)` 等）。另外 `serial-open-options.js:98/113` 是模板串（`session/open ${name} …`），反向发现的正则抓不到，属已知边界。
4. `deliverables/U-session-view-自测记录.md` 中的历史测试输出保留为历史，仅订正“当前基线”表述，不改写旧运行记录。

## 七、复评修复（B1 + N1–N6）

- 代码提交：`7a2f582ef7b857f359c6cad84ca43db06d6e16f3`（中文 commit，未 push、未开 PR）。
- **B1（阻塞）**：`test/architecture-guards.mjs` 不再让一条判据同时管“下标”和“at 参数”，拆成每种写法一条判据（at 参数 / slice 单参数 / `[]` 下标 / pop / findLast / reverse 分开）。收紧下标后，`.at(x.length - 1)` 仍必须红。
- B1 红证（同一段源码，改前 `08ae8dc` vs 修复后）：

  ```
  const src = 'class Demo { run(scope, list) { return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(list.length - 1); } }';
  before(08ae8dc): 0   // 绿——评审实测的回退
  after(fix):      1   // 红——恢复覆盖
  ```

  自动化红证在 `test/architecture-guard-mutations.test.mjs` 的 B1 用例（同语句 `.at(list.length - 1)`、变量中转、单参数 `.slice(list.length - 1)` 三条都必须报 1）。
- **N1**：`- 1`（减号后有空白）已覆盖；`.at(- 1)`、`.at( - 1 )`、`.slice(- 1)[0]` 三条用例。
- **N2**：`pop()`、`findLast(...)`、`reverse()[0]` 已纳入判定，另覆盖 `toReversed()[0]`、`reverse().at(0)`；同时钉住 `findLastIndex` 不误伤（它返回下标，不是会话）。
- **N3**：边界清单补全，见 §六第 2 条；`test/architecture-guards.mjs` 文件头同文维护。
- **N4**：`docs/ARCHITECTURE.md` 的 L3 行补登 `log-persister`（依赖方向本就合规，这次让文档与代码一致）。
- **N5**：漂移守卫扫描目录从 `host/ client-src/` 扩到 `host/ client-src/ scripts/`，并把 `listSource` 扩到 `.js`/`.mjs`（原实现只收 `.js`，只加目录仍扫不到两个 bench 的 `.mjs`）。红证：临时放 `scripts/probe-review-n5.mjs` 写一个 `'/serialLog/stream'` → 守卫红 1 条；探针已删。
- **N6**：`attachLogPersister` 增加可注入的 `now` 兜底时钟；服务改为传 `createdAt: sessionMeta.createdAt` + `now: this.#now`，兜底逻辑只留共享模块一处。新增聚焦用例（`test/log-persist.test.mjs` 最后一条）断言：
  - 队列满 → `holdReading('log-persist')`，排空 → `releaseReading('log-persist')`；
  - `onFailure` 的 `lostLines` 原样上报，缺省补 0；
  - `setLinePersister` 的 `appendLines`/`stats` 确实委托给 writer；
  - 未传 `createdAt` 时使用注入时钟（`FIXED_NOW`），不读墙钟。
  另：100k 行用例原本就通过真归档触发过回压（断言 `getReadBackpressure().holds` 与排空后 `holdCount === 0`），这次补的是共享函数分支本身的聚焦用例。
- 复跑（同一 worktree）：
  - WSL `npm test`：`tests 1018 / pass 1016 / fail 2`，2 条均为既有 serial-cli TEMP/TMP 环境项（上一轮的断流计时抖动本轮通过）。
  - Windows Node v24.15.0 全量：`tests 1018 / pass 1018 / fail 0`，`duration_ms 95310.43`。
  - 分项：`architecture + guard-mutations` 30/30；`stream-path-drift` 3/3；`log-persist` 34/34。
- 新增 4 条用例 = 变异守卫 3 条（B1/N1/N2）+ 共享挂接聚焦 1 条；原 1014 → 1018。
- 涉及文件：`test/architecture-guards.mjs`、`test/architecture-guard-mutations.test.mjs`、`test/stream-path-drift.test.mjs`、`test/log-persist.test.mjs`、`host/log-persister.js`、`host/serial-service.js`、`docs/ARCHITECTURE.md`。
