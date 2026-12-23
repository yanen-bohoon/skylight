# 评审报告 · U-test-surface 测试穿过真接口（item 41）

- 结论：**🟡 有条件通过**（1 条阻塞项，6 条非阻塞建议）
- 评审对象：分支 `test-surface`，代码提交 `08ae8dc`（基于 main `b8ebce2`），记录提交 `3ec4f36`、`7db5023`
- 评审范围（23 文件）：
  - 生产/构建：`host/log-persister.js`（新）、`host/serial-service.js`、`host/stream-paths.js`（新）、`host/stream.js`、`host/ssh-terminal-stream.js`、`client-src/lib/model-constants.js`、`client-src/model/serial-log-model.js`、`client.js`（重建）、`scripts/build-client.mjs`、两个 bench 脚本
  - 测试：`test/log-persist.test.mjs`、`test/log-render-budget.test.mjs`、`test/client.test.mjs`、`test/client-harness.mjs`、`test/ssh-failure.test.mjs`、`test/architecture.test.mjs`、`test/architecture-guards.mjs`（新）、`test/architecture-guard-mutations.test.mjs`（新）、`test/stream-path-drift.test.mjs`（新）、`test/session-view-shape.test.mjs`
  - 文档/记录：`docs/ARCHITECTURE.md`、`deliverables/U-session-view-自测记录.md`、`deliverables/U-test-surface-自测记录.md`
- 评审方式：只读逐文件对照 + 全量跑测 + **变异复跑**。变异全部在 worktree 的一次性副本（`.review-tmp/m`）上做，做完还原并删除，被评审的工作树与 `git status` 保持干净；未改代码、未 push、未开 PR。

---

## 零点、三个必答问题

### 1「归档挂接是否真共用」——是，且是等价抽取而非改写

- 服务侧 `host/serial-service.js:510-518` 与测试侧 `test/log-persist.test.mjs:416/693/739/790/1750/1788` 现在调用**同一个** `attachLogPersister`；私有 `#attachLogPersister` 已删，全仓只有一份挂接过程（`test/dropped-ledger.test.mjs:132` 的 `setLinePersister` 是会话单元测试自己塞的假写入器，不是挂接副本）。
- 与 `08ae8dc^` 的原挂接**逐项等价**：

| 原 `#attachLogPersister` | 现 `host/log-persister.js` | 判定 |
|---|---|---|
| `this.#logArchive === null \|\| typeof session.setLinePersister !== 'function'` 早退 | `:32` `archive === null \|\| archive === undefined \|\| typeof session?.setLinePersister !== 'function'` | 等价（放宽只多拦 `undefined`；`serial-service.js:149` 是 `archive ?? null`，服务路径上不可能出现 `undefined`） |
| `projectKey: resolveProjectKey(meta.projectKey)` | 由服务在 `:514` 解析好再传 `projectKey` | 等价：作用域规则仍留在服务层，未搬进模块 |
| `createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : this.#now()` | 服务在 `:517` 先算好，模块 `:42` 只保留兜底 | 服务路径等价（见非阻塞 N6 的时钟说明） |
| `path: typeof path === 'string' ? path : ''`、`kind: 'serial'`、`baudRate` | `:40-41` 同 | 等价 |
| `onBackpressure → holdReading/releaseReading('log-persist')` | `:44-47` 同 | 等价 |
| `onFailure → notePersistFailure(failure, failure?.lostLines ?? 0)` | `:48-50` 同 | 等价 |
| `catch → notePersistFailure({ code: 'logs/open-failed', message: … }, 0); return null` | `:52-57` 同 | 等价，**未**改成抛出 |
| `setLinePersister({ appendLines, stats })` 后 `return writer` | `:59-63` 同 | 等价 |

- 关键的一致性还在于：原实现从 `this.#registry.get(sessionId, { scope: GLOBAL_SCOPE })?.meta ?? {}` 取 meta，现在改为把 `sessionMeta` 局部变量（`serial-service.js:494-500`）直接复用，且**先 `registry.add` 再挂接的顺序未变**；`SessionRegistry.add` 只做 `Object.freeze({…, meta})`、不复制不改写 meta（`host/session-registry.js:39-47`），两条路径读到的是同一个对象，语义一致。
- 层次与依赖合规：`host/log-persister.js` **零 import**，归档与会话都由调用方注入；不属于 L0（它认识"会话/归档"这两个外部形状），应算 L3 服务侧的共用装配。依赖没有反向（host 未 import client-src，`architecture: host/ never imports client-src/` 通过）。
- 失败清理顺序未变：`serial-service.js:528-533`（先 `registry.remove`，再 `closeLogPersister`，最后抛）与改前一致；模块自身在打开失败时只上报、返回 `null`，会话照常可用。
- `logs/open-failed` 分支**真的被跑到了**：`test/log-persist.test.mjs:772-808` 用 `deniedFs` 让共享挂接自己打开失败，断言返回 `null`、`dropped.code === 'logs/open-failed'`、`message` 含 `EACCES`、`getPersistenceStats().failure.code` 一致、会话仍 `connected`。变异 M1b（该分支改 `throw`）→ 该用例红；**M1c（同一条坏分支 + `08ae8dc^` 的旧测试）33/33 全绿**，直接证明改前测试确实没穿过这个接口。

### 2「三处断言删掉真调用会不会红」——三处都会红，且不是换成另一份实现镜像

| # | 改后断言落点 | 我的变异复跑 | 结论 |
|---|---|---|---|
| 1 面板接线 | `test/log-render-budget.test.mjs:1158-1215`：注入带 layout effect 的 React 替身，真的执行 effect，断言 `syncLogViewport` 收到**挂载元素**且面板自己不写 `scrollTop` | M3a：把 `client-src/ui/panel.js:470` 的调用注释掉并重建 → 1/1 红（calls 为空）；同时旧正则对注释文本**仍然匹配**（实测 `True`） | 真行为断言，删调用必红 |
| 2 动作按钮分组 | `test/client.test.mjs:916-927`：渲染树里 `dsl-pane-action-group` 唯一，组内三个 `data-dsl-action` 恰为 `['copy-log','pause','clear']` | M3b：`terminal-view.js:869` 类名改掉并重建 → 窄面板用例红 | 真渲染树断言；源码切片删除后语义未削弱（三按钮**且**同组**且**唯一） |
| 3 SSH 错误码 | `test/ssh-failure.test.mjs:44-52`：从 `client-src/lib/error-copy.js` import `CONNECTION_ERROR_INFO` 逐个 `hasOwnProperty` | M3c：删掉 `'ssh/auth-failed'` 项 → 1 红 | 真表比对；`client.js:1445` 就是该模块的生成副本（`@client-src` 区），不会比错对象 |

没有发现「把断言换成另一份实现镜像」：三处都不再读源码文本，而是走模块导出/SQL 之外的公开行为（渲染树、真实 effect、文案表）。旧断言的漏洞可复现（注释掉真调用旧正则仍绿），说明这次换法不是形式主义。

### 3「守卫还剩哪些写法能绕过」——4 类还能过，1 类是相对改前的回退（即阻塞项 B1）

实测（`latestSerialSessionViolations` 直接调用 + 在 `host/` 放假探针跑真 `architecture.test.mjs`，两路一致）：

| 写法 | 改前守卫 | 现守卫 | 说明 |
|---|---|---|---|
| `(…byKind(…)).at(-1)` | 漏 | **红** | 残留 1 已补 |
| `const l = byKind(…); l.at(-1)` | 漏 | **红** | 残留 2 已补 |
| `.at (-1)` / `.at( -1 )` | 漏 | **红** | 残留 3 的"方法名与 `(` 之间空格"已补 |
| `l[l.length - 1]` | 红 | **红** | 残留 4 保留 |
| `slice(0, n - 1)`、`Math.min(3, n - 1)`、`n.length - 1` | 误伤 | 不误伤 | 残留 4 的误伤面已收 |
| **`byKind(…).at(- 1)`（减号后空格）** | 漏 | **漏** | 与残留 3 同族；探针放进 `host/` 后 `architecture.test.mjs` **仍绿** |
| **`byKind(…).pop()` / `.findLast(x => x)` / `.reverse()[0]`** | 漏 | **漏** | 都返回"最后一条"；`.pop()` 探针放进 `host/` 后仍绿 |
| **`const last = [...byKind(…)].at(-1)`** | 漏 | **漏** | 改前也漏（`statementEnd` 在 `]` 处提前收住），不是回退，但属未写明的边界 |
| **`byKind(…).at(list.length - 1)`（同一条语句）** | **红** | **漏** | **相对改前的覆盖回退** → 见阻塞项 B1 |
| `const i = l.length - 1; l[i]` | 漏 | 漏 | 自测记录 §六 已如实写明 |
| 无分号 ASI 跨语句 | 漏 | 漏 | 自测记录 §六 已如实写明 |

（`.at(-1)` 换行、`?.at?.(-1)`、`.filter(...).at(-1)`、跨行 `.sort(...).slice(-1)[0]` 均仍为红，改前改后一致。）

---

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| **B1** | `test/architecture-guards.mjs:127`（`isLatestIdiom` 的 at/slice 分支）＋ `test/architecture-guards.mjs:129`（`length - 1` 收紧） | 把 `length - 1` 收紧成"只在 `[…]` 下标里才算"时，把「作为 `.at()` 参数」这种同样是"取最新"的写法一起漏掉了：`return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(list.length - 1);` 在改前**红**、改后**绿**。这是既有守卫的覆盖回退，不是新形状。 | 我用 `08ae8dc^` 的旧判据（逐字照抄 diff 里的 `callArgsOf + statementEnd + /\.(?:at\|slice)\(\s*-1\s*\)\|length\s*-\s*1/`）与新判据对同一源码实测：同语句 `.at(list.length - 1)` → `oldGuard=1 / newGuard=0`；同语句 `[list.length - 1]` → 两边都 `1`；直接链 `.at(-1)` → 两边都 `1`。 | 一行补回：在 `isLatestIdiom` 里加 `/(?:\?\.\|\.)\s*(?:at\|slice)\s*\(\s*[^()]*\.length\s*-\s*1\s*\)/`，并给 `test/architecture-guard-mutations.test.mjs` 增一条"同语句 `.at(len-1)` 必须红"。若判定该形状超出本卡射程，则必须在 `test/architecture-guards.mjs` 文件头边界段与自测记录 §六 中**显式登记为未覆盖**，不能默认它会红——当前记录只说收紧了误伤面，没说连带丢了什么。 |

> 说明：B1 是**测试守卫**的回退，不影响生产行为。三处行为断言、归档挂接、流路径单一来源、38 两条遗留都没有阻塞问题。

## 二、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `test/architecture-guards.mjs:127` | 把 `\(\s*-1\s*\)` 放宽成 `\(\s*-\s*1\s*\)` | `.at(- 1)` 实测能过（`host/` 放假探针后 `architecture.test.mjs` 仍绿）。与残留 3 是同族的空白容忍，成本一行 |
| N2 | `test/architecture-guards.mjs:125-130` | idiom 集从 `at/slice/下标` 扩到 `pop/findLast/reverse()[0]`，或至少写进文件头边界段 | `byKind(…).pop()` 返回的就是最后一条，实测全绿；这是"什么写法会红"里唯一一类**语义相同却完全不同名**的缺口 |
| N3 | `deliverables/U-test-surface-自测记录.md:56`、`test/architecture-guards.mjs:10-16` | 边界清单补齐：`.at(- 1)`、`.pop()/findLast/reverse`、`[...x].at(-1)`、`.at(x.length - 1)` | 现在只登记了 ASI 与 `length-1` 经变量两条，读起来像"其余都已覆盖"，与被实测不符 |
| N4 | `docs/ARCHITECTURE.md:17-23` | 把 `log-persister` 登记进 L3 行（`serial-service` 旁边） | `stream-paths` 登记了 L0 与生成区清单，新模块 `log-persister` 在层表里完全没出现；依赖方向是对的，只是文档缺一笔 |
| N5 | `test/stream-path-drift.test.mjs:33` | 扫描目录从 `['host','client-src']` 扩到 `['host','client-src','scripts']`（`test/` 可继续豁免，测试里保留字面量是在断**线上契约**，合理） | 两个 bench 脚本这次刚把硬编码改成 import，但守卫不管 `scripts/`，将来又抄一份不会红 |
| N6 | `host/log-persister.js:42` | 兜底时钟改成参数注入（例如 `now` 形参），或把 `createdAt` 标成必传 | 原实现用的是可注入的 `this.#now()`；抽取后模块内写死 `Date.now()`。生产路径上不可达（服务 `serial-service.js:517` 已保证有限值），但这模块的存在理由就是"能被测试穿"，兜底用墙钟会让新用例偶然依赖真实时间。同理 `:44-47` 的 `onBackpressure` 分支目前没有任何用例真触发（`test/log-persist.test.mjs` 里无 `holdReading` 断言），建议补一条"队列打满 → 按住读取 → 排空放开"的用例，把共用函数的回压分支也穿到 |

## 三、检查项核对

| 检查项 | 结果 | 证据 |
|---|---|---|
| 契约一致性（错误码/文案/RPC 形状零变化） | ✅ | 提交只搬挂接、抽常量、改测试；`error-copy.js` 文案表未动（M3c 只是我临时删的）；`client.js` 的 diff 只有三处（新增 `host/stream-paths` 生成区、删掉 `lib/model-constants` 里重复的 SSH 常量、串口模型改用常量），路径值逐字不变 |
| 范围合规（只做 item 41，不夹带） | ✅ | 23 文件全部落在五件事上；未碰 command-guard，未改其它卡片 |
| 无重复实现 | ✅ | 挂接一份（`log-persister.js`）、流路径一份（`stream-paths.js` + 生成副本）、结构判据一份（`architecture-guards.mjs`，`architecture.test.mjs` 不再自带 `stripJsComments/callArgsOf/statementEnd` 副本） |
| 简洁无过度封装 | ✅ | `log-persister.js` 64 行、零依赖，只把已有的一段搬走；没引入新抽象层。`architecture-guards.mjs` 是测试专用解析器，不进产品 |
| 注释规范（说明"为什么"） | ✅ | `log-persister.js:1-9`（为什么必须在 `open()` 之前挂）、`stream-paths.js:1-6`（写错一侧只会静默连不上）、`architecture-guards.mjs:1-17`（为什么按结构而不按行扫）、`client.test.mjs:888-893`（为什么 ① 只能读 CSS 源码） |
| 边界/异常 | ✅ 生产；⚠️ 测试守卫见 B1/N1/N2 | 打开失败/回压/写入失败三条路径都在共享函数里，失败清理顺序未变 |
| 安全风险 | ✅ 无新增 | 未引入新的外部输入、路径拼接或进程调用；探针类文件只是我在副本里临时造的 |
| ① 归档挂接真共用 | ✅ | 见零点 1 |
| ② 流路径唯一来源 + 漂移守卫真能红 | ✅ | 全仓 grep `/serialLog/stream`、`/serialLog/ssh/terminal/stream`：只剩 `host/stream-paths.js` 与 `client.js` 的生成副本（1206/1208 行）；`REGIONS` 实测 44 条、`SHARED_KERNEL` 与 `L0_MODULES` 都加了 `host/stream-paths.js`、`docs/ARCHITECTURE.md` 的 L0 清单/生成区计数（43→44）/通道示例三处同步。M2a（`host/stream.js` 重新内联字面量）红 1 条；M2b（只改一侧值不重建）红 1 条 |
| ③ 三处行为断言删真调用必红 | ✅ | 见零点 2，M3a/M3b/M3c 全部复现 |
| ④ 守卫 5 条残留 + 6 条变异 | ⚠️ 5 条按枚举全过，另有未登记缺口 | `architecture-guard-mutations.test.mjs` 6 条我逐条跑过（27/27 通过）；5 条残留按写法逐条确认会红；边界另见 B1/N1/N2——**不是"假装覆盖"，但有 4 类仍未写明** |
| ⑤ 债务名单两句 + 反向发现 | ✅ | `architecture.test.mjs:487-530`：两句 `reconnectDelaysMs` 已登记，且新增"词汇表反向发现"。实测 M4b（撤登记、副本仍在）红、M4c（别处新抄一句 `session/open dataBits …` ）红。已知边界：词汇表里两条**模板串**文案（`session/open ${name} must be …`，`serial-open-options.js:98/113`）的正则抓不到，反查不覆盖——建议顺手写进记录 |
| ⑥ 38 遗留两条 | ✅ | `session-view-shape.test.mjs:131-141` 断言"会话视图键集 == `EMPTY_SESSION_VIEW` 键集"且快照顶层覆盖全部视图键并逐键同值（`EMPTY_SESSION_VIEW` 是 `session-view.js:213-303` 独立手写常量，与 `buildSessionView` 不同源，是真不变量，不是自我镜像）；`:154-160` 空态同样断言整份；M5（删 `copyStatus`）红 2 条，与记录一致。`U-session-view-自测记录.md` 首段与 §八都加了"992 是当时口径、当前 main 1005"的订正，历史输出保留并标注，未改写旧记录 |
| ⑦ `npm test` 全量 | ✅ | 见下 |
| 测试语义是否被削弱 | ⚠️ 仅 B1 一处 | 三处行为断言均强于旧正则；`length - 1` 的收紧是任务要求的去误伤，但连带丢了 `.at(len-1)`（B1）。没有为了通过而放宽其它断言 |

### 我自己的全量实测

```
$ npm test        （Windows，Node v24.15.0，worktree test-surface）
ℹ tests 1014
ℹ pass 1014
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 96260.15
```

分项复核（与自测记录 §三 数字逐条相符）：`architecture + guard-mutations` 27/27、`log-render-budget` 26/26、`log-persist` 33/33、`session-view-shape` 4/4、`stream-path-drift` 3/3。改动前基线 1005 + 新增 9（漂移 3 + 变异 6）= 1014，与记录自洽。

## 四、变异复跑附录（我在副本里做，逐条还原）

| 变异 | 我的实测 |
|---|---|
| M1a 删掉服务里的 `attachLogPersister` 调用 | `log-persist` 32/33，红 ✓ |
| M1b `open-failed` 分支改 `throw` | `日志目录不可写…` 红 ✓ |
| M1c 同一条坏分支 + `08ae8dc^` 的旧测试 | **33/33 绿** ✓（证明改前测试没穿过接口） |
| M2a `host/stream.js` 路由重新内联 `'/serialLog/stream'` | 漂移守卫 2/3，红 ✓ |
| M2b 只改 `stream-paths.js` 的值、不重建 `client.js` | 漂移守卫 2/3，红 ✓ |
| M3a 注释掉 `panel.js` 的 `syncLogViewport` + 重建 | 1/1 红 ✓；旧正则对注释文本仍 `True` ✓ |
| M3b `terminal-view.js` 分组类名改掉 + 重建 | 窄面板用例红 ✓ |
| M3c 从 `CONNECTION_ERROR_INFO` 删掉 `'ssh/auth-failed'` | `ssh-failure` 3/4，红 ✓ |
| M4a `host/` 放入五种"取最新"写法 | 守卫红 ✓（但 `.pop()` 那一种单放时**绿**，见 N2） |
| M4b 撤掉债务名单两句、副本仍在 | 红 ✓ |
| M4c 别处新抄一句未登记的词汇表文案 | 红 ✓ |
| M5 空视图删掉 `copyStatus` | `session-view-shape` 2/4 红 ✓ |

## 五、复评要求

1. **B1 必须处理**：修 `isLatestIdiom`（更短路径）或在 `architecture-guards.mjs` 边界段 + 自测记录 §六 显式登记"`.at(x.length - 1)` 不覆盖"（更诚实的路径）。二选一，不许沉默通过。
2. N1/N2 建议与 B1 同批改（都是同一个函数的几行正则），并在 `architecture-guard-mutations.test.mjs` 各加一条用例；若不做，请把它们写进边界段。
3. N4/N5 属文档与守卫扫描面，可与本卡同批或并入下一张"守卫补面"卡。
4. 复评时我只需要看三样：改后的 `test/architecture-guards.mjs` 判据段、`test/architecture-guard-mutations.test.mjs` 新增用例的红证、自测记录 §六 的边界表是否与实际一致。生产代码无须再看。
5. 复评基线仍用 `npm test`（1014 起；若新增用例则为 1016 上下），要求 0 fail。

---

## 复评

- 复评结论：**🟢 通过**（B1 已闭环；N1–N6 全部闭环；0 阻塞项，1 条文档级小瑕疵）
- 复评对象：`7a2f582`（修复）+ `e2ded05`（记录），基于 main `b8ebce2`；上轮已通过部分不重审，只核 B1 与 N1–N6
- 环境说明：`.git` 第一行是 `gitdir: C:/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/test-surface`，是 Windows 路径，**没有 `/mnt/` 问题**；未跑 `worktree repair/prune/remove`，未改 `.git`，`git status` 除本报告外干净
- 复评方式：只读对照 + 独立探针（直接调 `latestSerialSessionViolations`）+ 在一次性副本（`.recheck/m`）里**反向变异**（把新判据改回旧写法，看新用例会不会红），结束后副本已删

### 一、逐项闭环

| 项 | 要核的点 | 结果 | 我的实测 |
|---|---|---|---|
| **B1** | 是否把 at 参数 / slice 单参数 / `[]` 下标 / pop / findLast / reverse 拆成独立判据 | ✅ 6 条独立常量（`AT_LAST` `SLICE_LAST` `INDEX_LAST` `POP_LAST` `FIND_LAST` `REVERSE_FIRST`，`test/architecture-guards.mjs:140-158`），不再是"一条判据代管两种位置" | 逐条读判据 + 逐条跑样本，见下表 |
| B1 | `.at(x.length - 1)` 在同一源码样本下是否从"绿"变回"红" | ✅ **红**（上轮我实测 `0`，现在 `1`） | 同语句 `.at(list.length - 1)` → 1；变量中转 → 1；单参数 `.slice(list.length - 1)` → 1 |
| B1 | 是否有对应红证 | ✅ `architecture-guard-mutations.test.mjs` 新增「复评 B1」1 条（内含同语句/变量/单参数三种断言） | 把 `AT_LAST` 的 `length - 1` 分支删掉 → 该用例 **红**；只删 `SLICE_LAST` 的分支 → 也 **红**（说明三条断言各自独立生效，不是一条掩盖另一条） |
| **N1** | `.at(- 1)` 空格变体是否有变异 | ✅ 「复评 N1」1 条，覆盖 `.at(- 1)`、`.at( - 1 )`、`.slice(- 1)[0]` | 三个样本均 → 1；把 `AT_LAST` 的 `-\s*1` 改回 `-1` → 用例 **红** |
| **N2** | `pop()/findLast()/reverse()[0]` 是否各有变异 | ✅ 「复评 N2」1 条，含 `pop()`、`findLast(...)`、`reverse()[0]`、`toReversed()[0]`、`reverse().at(0)`、变量中转 `findLast`；并钉住 `findLastIndex` **不误伤** | 上述 6 种 → 全部 1；`findLastIndex` → 0。把 `POP_LAST/FIND_LAST/REVERSE_FIRST` 从 `isLatestIdiom` 摘掉 → 用例 **红** |
| N1/N2 | 做不到的写法是否如实登记，而非含糊带过 | ✅ `architecture-guards.mjs:17-30` 改成「已覆盖 / 未覆盖」两段显式清单，`自测记录 §六.2` 同文维护 | 我把「未覆盖」里 5 条逐条实测：`[...x].at(-1)`→0、`Array.from(x).at(-1)`→0、`.at(getList().length - 1)`→0、`const i = n.length-1; arr[i]`→0、无分号 ASI→0，**与登记一致**；只有第 6 条（`.slice(0).at(-1)`）实测为 **1（红）**，见下"剩余问题" |
| **N3** | 漏登记本身算缺陷 | ✅ 已补全（含上一轮我漏提的 `Array.from(…)`、`.at()` 参数里套函数调用、多绕一步的链），且与 `guards` 文件头同步 | 同上表逐条核对 |
| **N4** | `docs/ARCHITECTURE.md` 是否把 `log-persister` 写进 L3 | ✅ `docs/ARCHITECTURE.md:20` L3 行补登 `log-persister`，职责栏加了"串口会话的归档挂接" | 读文档确认；依赖方向本就是 host→host，合规 |
| **N5** | 漂移守卫是否扩到 `scripts/`（含 `.mjs`） | ✅ 扫描目录 `['host','client-src','scripts']`、`listSource` 改 `\.(?:js\|mjs)$`（只加目录不够，原来只收 `.js`） | 副本里放 `scripts/probe-review-n5.mjs`（含 `'/serialLog/stream'`）→ 漂移守卫 **2/3 红**；再放 `.js` 版本（含 SSH 路径）→ **红**；删掉探针 → 回 3/3 绿 |
| **N6** | 回压/失败聚焦是否补用例 | ✅ `test/log-persist.test.mjs` 末条新增：`onBackpressure(true/false)` → `holdReading/releaseReading('log-persist')`、`onFailure` 带 `lostLines` 与缺省补 0、`setLinePersister` 委托 `appendLines/stats` | 该用例实测通过；把 `now()` 兜底改回 `Date.now()` → `log-persist` **33/34 红**（说明时钟断言是真的，不是恒真） |
| N6 | 兜底时钟注入是否影响生产行为 | ✅ 无影响 | `serial-service.js:517-518` 改成 `createdAt: sessionMeta.createdAt, now: this.#now`；模块内仍是 `Number.isFinite(createdAt) ? createdAt : now()`。`normalizeSessionMeta` 只在有限值时才写 `createdAt`，两条分支与改前**逐分支等价**（有限 → 用调用方值；非有限 → 用注入时钟）。`this.#now` 是构造函数里存的函数值（`Date.now` 或注入函数），`log-archive.js:1356`、`ssh-terminal-session.js:315` 早就这么传，无 `this` 绑定问题 |
| 无新误伤 | 放宽判据会不会把合法写法判红 | ✅ | `slice(0, n-1)`、`Math.min(3, n-1)`、`length - 1` 裸值、`at(0)`、整表遍历、传给辅助函数、`map` 后对**另一个数组** `pop()` → 全部 0；仓库自身 `architecture.test.mjs` 21/21 绿 |

### 二、测试实测（我自己跑的）

```
$ npm test                                      （Windows，Node v24.15.0）
ℹ tests 1018
ℹ pass 1018
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 94056.73
```

分项：`test/architecture.test.mjs` **21/21**；`architecture + guard-mutations` **30/30**；`architecture-guard-mutations` 单跑 **9/9**（6 旧 + 3 新）；`log-persist` **34/34**；`stream-path-drift` **3/3**。与 `自测记录 §七` 的 1018、30/30、34/34 逐条相符；1014 + 新增 4（变异 3 + 挂接聚焦 1）= 1018，数字自洽。

### 三、剩余问题（均不阻塞，无一条需要再交复评）

1. **文档反了一处方向（唯一实质瑕疵）**：`test/architecture-guards.mjs:29` 与 `自测记录 §六.2` 把 `.slice(0).at(-1)` 列为"未覆盖"，但我实测它是**红**（`AT_LAST` 在整条后缀链上匹配，链中间多绕 `.slice(0)` 不影响）。方向上属于"低估了自己的覆盖"，不会放过违规，故不阻塞；建议下一张卡顺手把它从"未覆盖"挪到"已覆盖"，或直接删掉这一条，免得复评人按错误的边界表推断。
2. **白名单式判据的固有边界**：现在的判定是枚举（`at/slice/下标/pop/findLast/reverse`），任何不在枚举里的同语义写法都不会红。我另试了 `const [x] = byKind(…).reverse()`、`[].at.apply(byKind(…), [-1])`、`Array.from(list).at(-1)` 三种，实测均为 0——前者与后两者都落在"未覆盖：容器/间接调用"这段已登记的类别里，属如实边界，不需要改；只是提醒：以后新增"取最后一个"的写法（例如将来某天用 `list.reduceRight`）要记得同时加判据与用例。
3. 记录 §七 的 WSL 数字（1018/1016/2）我无法在当前环境复现（这里是 Windows），但 2 条都指名为既有 TEMP/TMP 环境项、且 Windows 侧 1018/1018 全绿，与上一轮基线逐条同源，采信。

### 四、复评要求

无。B1 阻塞已消除，N1–N6 均已按建议闭环且带独立可复现的红证；上面三条剩余问题都是文档/边界提醒，可在下一张卡顺手处理。分支可以进入合并流程（仍未 push、未开 PR，按流程由协调者推进）。
