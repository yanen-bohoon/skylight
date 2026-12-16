# 评审报告 · U-cards-loading 卡片种类与加载态（item 39）

- 结论：**🟡 有条件通过**（1 条阻塞项，1 行修复；其余检查项全绿）
- 评审对象：分支 `cards-loading`，commit `4744eb6`（base `c8c248c`，12 个文件）
- 评审方式：只读评审。逐文件对照 diff + 全仓 grep 残留 + 复跑构建/测试 + 用 `test/client-harness.mjs` 在「main `c8c248c`」与「`4744eb6`」两棵树跑同一批界面场景做逐字节对照
- 评审边界：只看本提交。串口视口（item 40）、小散项（item 42）、抖动修复（item 44）不在本次范围

---

## 〇、三个必答问题的结论（先给答案）

**1. 种类是不是真自带？——是，成立。**
四种投影都带 `kind`：`#cardForSession`（`session`，串口/SSH 共用）、`#cardForDraft`（`draft`）、`#cardForSshDraft`（`ssh-draft`）、`#cardForNewSession`（`new-session`）。原串口端口种类已改名 `portKind`，`kind` 让位给卡片种类。
`client-src/ui/cards.js` 里已无任何按字段嗅探种类的分支（`keyStatus === undefined`、`.draft`、`hasOwnProperty` 全部清零，本次 grep 只剩 6 处 `card.kind === ...` 的显式分支，见 `cards.js:83,569-574`）。按种类收窄后逐字段核对，没有在错误种类上读字段：新增会话卡不再读数据位/校验位等（`renderNewSessionCard` 只读 `stage/path/baudRate/presencePolicy/state/error/active`，`submitNewSession` 从 `#newSessionDraft` 取全量），SSH 会话卡不读 `name/path/keyFingerprint/projectKey`（它读 `label`），SSH 草稿不读会话字段。**运行时不会出现因收窄而读成 `undefined` 的字段**——这一点另外用 32 个场景的 DOM 属性对照复核过（见 §四）。

**2. 加载态四处判断是否与改前等价？——等价，且判序差异不产生可见差异。**
三个模型的状态值互斥且覆盖完整：
- `ArchiveViewerModel`：`idle / loading / ready-empty / ready / error`（`archive-viewer-model.js:270`）；
- `HistoryBrowserModel`：`error / loading / ready / idle`（`history-browser-model.js:235`，按设计不引入 `ready-empty`，因为 SSH 归档为空时仍渲染归档组件，见自测记录 §九）；
- 会话记录面板：`loading / error / ready / ready-empty`（`serial-log-model.js:99` 的 `archiveViewStatusOf` + 三个显式分支）。
`sheets.js` 四处判断（记录面板 573–579、历史右栏 813–819、查看器错误/空态 1019–1023、查看器翻页与按钮 920/1043）确实都改读了 `status`。
**关于「先判 error 还是先判 empty」的顺序差异**：改前记录面板与日志查看器是 `loading → error → 内容`，改后统一成 `error → loading → 内容`。这个顺序差异**不可能产生可见差异**，因为两个模型在 `#loading = true` 之前都会先把 `#error` 置 `null`（`archive-viewer-model.js:375-376`、`history-browser-model.js:599-601`、`serial-log-model.js:3291` 的 loading 分支 `error: null`），所以「loading 且 error 非空」不是可达状态；而「error 且 loading」在两个模型里也都以 `loading=false` 收尾（`archive-viewer-model:391-395`、`history-browser-model:621-630`）。换句话说：判序不同，但两个判据在同一份状态机里互斥，结果一致。32 场景对照也印证了这一点（四种场景文本逐字相同）。

**3. 可见行为有没有变？——没有，逐字节相同。**
取 `c8c248c` 的完整仓库到独立目录，与 `4744eb6` 用同一份脚本、同一套假 Host、同一份存储各自 `boot → 操作 → renderPanel`，共 32 个场景（4 类卡片 × 各状态、记录面板 4 态、历史右栏 3 态、日志查看器 4 态 × 落定前后、项目切换前/瞬间/后）：**渲染文本 + DOM 属性（含 value/placeholder/disabled/aria/data-*）序列化结果完全一致（两份 JSON 各 345,202 字节，`-ceq` 字节相等）**。文案、布局、按钮禁用与文案（「已到末尾」/「查看更多」）零改动。

---

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| 1 | `client-src/model/serial-log-model.js:511`（`#publishLight` 调用体 `500–513`） | 切项目那一下的轻量快照仍往 `historyBrowser` 里写 `loading: true`，且不重算 `status`（`...(prev)` 会把上一个 scope 的 `status`/`error` 原样带出来），于是同一份快照同时对外给出「`status`」与「`loading`」两个加载事实，且二者可能互相矛盾（例如 `status:'ready'` + `archive:null` + `loading:true`） | ① 冻结决定是「各自只对外给一个状态」「删掉没人读的布尔」，提交信息也写明「删除 `loading` … 等死布尔」；② 全仓已无 `historyBrowser.loading` 的读者（grep 只命中这一处**写入**）；③ 自测记录 §四.3 的「删除的布尔」清单漏了这一处 | 删掉 `loading: true`（需要表达「切换中」就写 `status: 'loading'` 并同时把 `error` 清空），再补一条断言：`setDshSessionId()` 之后的快照里 `Object.prototype.hasOwnProperty.call(historyBrowser,'loading') === false`，且 `status` 属于允许值集合 |

**影响评估（供协调者判断优先级）**：本项**没有可见影响**。该轻量快照同时把 `entries`、`selectedKey` 清空、`archive` 置 `null`，而 `renderHistoryBrowser` 在 `selected === null` 时直接走空态文案、根本不看 `status`/`loading`；我把「切项目前 / 切换瞬间 / 切换后」三个时点都做了双树对照（S5a/S5b，前态分别是 `ready` 与 `error`），两棵树渲染逐字节相同。所以这是**契约残留**（与卡片自己的交付声明不一致、留了一个以后可能被误读的字段），不是行为缺陷；修复成本 1 行。

---

## 二、非阻塞建议（可选优化，不挡本次通过）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `client-src/ui/cards.js:194`、`client-src/ui/cards.js:199` | `authMode` 与 `profileId` 两个下拉的字段名仍硬编码在 UI；`card.fields` 只覆盖 `name/host/user/port/identityFile/password` 五个文本输入 | 「draft 表单字段清单从 UI 移进模型」只做了一半：字段**值**和**选项**确实来自模型（`authMode`、`card.sshProfiles`），但字段名与控件类型这两处还在 UI。若卡片原意是「所有字段名」，应把这两个也纳入 `fields`（带 `widget: 'select'`）；若有意只迁文本输入，请在 `#cardForSshDraft` 的注释里写明边界，免得下一位评审当成漏项 |
| 2 | `client-src/ui/cards.js:53-78`（`sshDraftFieldCopy`）与 `:202-205` | 未知字段名静默 `return null` → 模型新增字段、UI 忘了补文案时会**悄悄不渲染**，且不报错 | `test/card-kinds-unit.test.mjs` 的 `fields` 名单能挡住「模型侧乱加」，但挡不住「UI 侧少一个 case」。建议给 `default` 加一条断言/`console.warn`，或加一个「模型 fields 的每个 name 都有文案」的用例 |
| 3 | `test/loading-status-unit.test.mjs:180-210` | 会话记录面板只测了 `lines` 有/无，**没测「只有 `ansi`、没有 `lines`」**的归档 | `archiveViewStatusOf` 有两个条件（`lines.length > 0` 或 `ansi.length > 0`），SSH 终端归档恰恰常是 ansi 形态；这是本次唯一新增的判定逻辑，值得钉一条 `{lines:[], ansi:'...'} → 'ready'` |
| 4 | `test/log-viewer-ui.test.mjs`、`test/client.test.mjs` | `sheets.js` 被改的四处分支（记录面板 `loading/error/ready-empty`、历史右栏三态、查看器 `error`/空态/`…`、翻页按钮 disabled 与「已到末尾」文案）**目前没有任何 UI 用例** | 我这轮用双树对照证明了等价，但仓库里没有回归守卫；下一次动 `sheets.js` 时这四处无声可坏。建议把对照固化成 4–6 条断言（就是「…」、错误码原文、空态文案、`disabled` 与按钮文案） |
| 5 | `deliverables/U-cards-loading-自测记录.md:144` | 「其余 UI 用例（含空态、错误、加载中、SSH 开关…）零改动通过」与事实不符：空态/错误/加载中这三类**此前就没有 UI 用例**（`grep 'dsl-archive-empty|dsl-log-viewer-error|recordEmpty'` 在 test/ 下无命中）。SSH 开关、串口卡片交互、历史列表的用例确实存在 | 建议改成「这四处分支无既有 UI 用例，本次以 harness 双树对照验证（结论见评审报告 §四）」。复评时若照这句话以为有覆盖，容易误判 |
| 6 | `client-src/model/serial-log-model.js:99` vs `archive-viewer-model.js:270` vs `history-browser-model.js:235` | 三处状态推导形态不一致（一个模块函数 + 两个私有方法），且代码里没有解释「为什么面板模型/历史模型没有 `idle`、`ready-empty`」 | 自测记录 §九 解释了，但代码里没有留下这句「为什么」。建议在 `archiveViewStatusOf` 与 `HistoryBrowserModel#statusOf` 上各加一行理由注释（前者不区分 idle 是因为只有被 open 的路径会调它；后者不要 `ready-empty` 是为了不改空态文案） |

---

## 三、检查项核对

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 种类自带、无嗅探、按种类收窄不读错字段 | ✅ | 四投影均带 `kind`；`cards.js` 仅剩显式 `card.kind === ...` 分支（83/569-574）；`keyStatus === undefined`、`.draft`、`hasOwnProperty` 均已清零；逐字段核对 + 32 场景 DOM 对照无字段丢失（唯一 `=== undefined` 是 `draftField` 的取值兜底 `card[name]`，不是种类判断） |
| 2 | draft 字段清单只在模型一处 | 🟡 部分 | 5 个文本输入由 `card.fields` 驱动（`serial-log-model.js:2741-2748` → `cards.js:202-205`）；`authMode`/`profileId` 两个下拉字段名仍在 UI（`cards.js:194,199`）。见非阻塞 §1 |
| 3 | 三个模型状态互斥/覆盖，`sheets.js` 四处等价 | ✅（含 1 条契约残留） | `archive-viewer-model.js:270-275`（5 态）、`history-browser-model.js:235-240`（4 态）、`serial-log-model.js:99-103`（4 态）+ 三个显式 error 分支；判序差异不可达（loading 前 error 必置空）；四处改读点见 `sheets.js:573,813,920,1023,1043`。残留：`serial-log-model.js:511` 的 `loading:true` → 阻塞项 1 |
| 4 | 可见行为（空态/错误/加载中/列表）逐字对比 | ✅ | 32 场景双树对照，渲染文本 + DOM 属性序列化**字节相等**；四种场景的实际文本（如加载中 `…`、错误 `没有找到这次会话的记录` / `serialLog/log-read-failed: io`、空态 `这次会话没有留下可显示的内容。`、列表 `hello`）均与 main 一致 |
| 5 | 生成物（`client.js` 由构建重写、连跑两次幂等） | ✅ | 内存里连跑两次 `buildClient`：`changed` 均为空；第二次输出 === 第一次输出；重建结果 === 已提交的 `client.js`；seam violations 0；`test/client-src-drift.test.mjs` **7/7**（150 ms）。构建前后工作区无差异（`git status` 除本报告外无输出） |
| 6 | 测试质量（形状不变量而非复制实现；迁移断言未放宽） | ✅ 有补强空间 | `card-kinds-unit` 用「必需字段存在 + 他种专属字段禁止出现」的表驱动，是形状不变量；`loading-status-unit` 覆盖各模型五态/四态并显式断言 `loading` 等键已消失。迁移的 6 条断言等价或更严（旧 `draft === true` 在新建会话卡上同样为 true，新断言 `kind === 'ssh-draft'` 反而更窄）。补强见非阻塞 §2/§3/§4 |
| 7 | 范围（host / session-view 形状 / 滚动几何） | ✅ | `git diff --name-only c8c248c 4744eb6` 恰好 12 个文件，无 `host/`、无 `client-src/model/session-view.js`、无滚动/视口代码、无 `package.json`（未新增依赖）、无 `index.js` |
| 8 | `npm test` 全量 | ✅ 978/978 | 见 §四 |

---

## 四、实测记录（我自己跑的）

**1) `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）**

```
ℹ tests 978
ℹ pass 978
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 97312.4023
```

- **已知抖动**：`test/dropped-ledger.test.mjs` 的「暂停溢出：真实会话停摆到安全窗口上限…」**本次通过**。它是负载敏感的真实计时用例，通过这一次不能反证抖动不存在，也不影响本卡结论（该文件不在本次 diff 内）。
- 自测记录 §七 报的 3 条失败（2 条 `serial-cli … TEMP/TMP 稳定目录`、1 条暂停溢出）在我这台机器上**没有复现**：那 2 条是 WSL 下没有 `LOCALAPPDATA\Temp` 的环境差异（Windows 上不存在），所以 975/978 与 978/978 的差异源于运行环境，不是本卡改动。
- 基线一致性：本卡 diff 未触碰 host 与任何计时用例，因此我没有对 main 跑全量做对照（双树对照只做界面层，见下）。

**2) 可见行为双树对照（自建脚本，只读，不写仓库）**

```
$ node visible-compare.mjs <tree> <out.json>
branch(4744eb6): wrote 32 scenarios
main(c8c248c)  : wrote 32 scenarios
$ compare: IDENTICAL (byte-for-byte, 两份 345,202 字节)
```

- main 树来源：`git archive c8c248c` 解到独立临时目录（不改工作区）。
- 驱动方式：每棵树各自的 `test/client-harness.mjs` 的 `boot/prepare/renderPanel`，经真实模型 + 假 Host router（`serialLog/session/list`、`ssh/terminal/archive`、`logs/sessions|prune|settings|read`）+ 真 localStorage 历史条目；同一份脚本，只换 tree 根。
- 场景清单（32 条，每条渲染「文本」与「DOM 属性序列化」两份）：
  - S1 卡片 12 条：串口草稿（首屏表单展开 / 点一次收起）、串口会话（默认 / 展开）、SSH 草稿（legacy / managed / 已填 host·user·port·name）、SSH 会话（默认 / 展开）、新建会话（choose / com / 选中端口）；
  - S2 记录面板 4 条：加载中 / 出错 / 空记录 / 有数据；
  - S3 历史右栏 3 条：加载中 / 出错 / 有数据；
  - S4 日志查看器 8 条：加载中、出错、空文件、有数据 ×（落定前 / 落定后）；
  - S5 项目切换 6 条：前态 `ready` 与 `error` 各 ×（切换前 / 切换瞬间 / 切换后）。
- 关键状态确实被命中（不是空跑）：S2a 文本含 `…`、S2b 含 `没有找到这次会话的记录`、S2c 含空态文案、S4a 含 `…`、S4b 落定后含 `serialLog/log-read-failed: io`、S4d 含 `hello` 且按钮 `disabled=true` 文案「已到末尾」；S1e/S1f 对照显示 legacy 有 `identityFile` 输入、managed 无，且密码文案分别为「密码（可选）」/「一次性密码（仅用于安装密钥）」。

**3) 构建幂等**

```
build#1 changed regions: (none)
build#2 (on build#1 output) changed regions: (none)
build#2 output === build#1 output: true
build#1 output === committed client.js: true
seam violations: 0
$ node --test test/client-src-drift.test.mjs → 7 pass / 0 fail
```

---

## 五、复评要求

1. 只修阻塞项 1：删掉 `serial-log-model.js:511` 的 `loading: true`（或改成 `status: 'loading'` 并清 `error`），并补一条「切项目后快照不再有 `loading` 键、`status` 合法」的用例。
2. 复评只需给我三样：该文件的新 diff、`npm test` 结果、`node --test test/client-src-drift.test.mjs` 结果（改了源文件就要重新生成 `client.js`）。
3. 由于改动预计不出 `sheets.js`/`cards.js`，我**不需要**重跑 32 场景对照；若修复时连带动了 `#publishLight` 以外的投影/快照字段，请说明，我再补跑。
4. 非阻塞项不要求本次修；其中 **§二.4（四处 sheets 分支无 UI 用例）** 建议单独立卡补测，因为它守的是「可见行为不变」这条冻结线。
5. 若团队认为「`authMode`/`profileId` 也必须进 `fields`」才算达成卡片的字段迁移，那属于扩大契约面，建议另开小卡，不在本次复评里做。

---

### 附：本次评审没有发现的问题（避免误传）

- 没有重复实现：`archiveViewStatusOf` 是 4 行常量级映射，`#statusOf` 两处各自读私有字段，不构成「重复造轮子」；卡片投影继续复用 `#portFor`/`#offlineDurationMs`/`#sshProfileModel`。
- 没有过度封装：没有为新状态引入枚举/类/事件总线，只在一个 `getSnapshot` 出口上加了派生。
- 没有安全性问题：本次改动不涉及路径拼接、命令执行、凭据读写（`password` 仍只在草稿投影里，既有脱敏策略未动）。
- 滚动几何、会话视图形状、host、RPC、文案表（`i18n.js`）均未被改动。
