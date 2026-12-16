# 评审报告 · item 35 Host 死代码清理 + SSH 存储装配收成一处

- **结论：🟢 通过**
- **阻塞项：0 条**
- **实测：`npm test` 954 / 954 通过，0 失败**（我自己在 worktree 里跑的，node v24.15.0，`duration_ms` 98 427）
- 评审对象：`host-cleanup` 分支提交 `44725d0`（父提交 `bf212a3`，16 文件 +305/−431）
- 评审范围：`host/*.js`（7 个）、`index.js`、`test/*.mjs`（7 个，含删除与新增）
- 证据基线：工作树只有未跟踪的 `deliverables/`，`git status` 干净，即测试跑的就是 `44725d0` 的代码

---

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| — | — | 无 | — | — |

没有发现行为回退、范围夹带或契约破坏。以下逐条列出我核对过的证据。

---

## 二、非阻塞建议（可选优化，不拦合入）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `test/architecture.test.mjs:366` | 守卫目前只匹配 `\bdataDir\b`、`new JsonFile(Document\|Secret)Store` 与一条错误消息原文。建议**再加两条与变量名无关**的规则：①其它文件不得 `import` `JsonFileDocumentStore` / `JsonFileSecretStore`；②其它文件不得出现 `'ssh-profiles.json'`、`'ssh-host-keys.json'`、`'ssh-audit.json'`、`'terminal-archives.json'`、`'ssh-key-secrets.json'`、`'command-guard.json'` 任一文件名。 | 守卫是**命名匹配的绊线**，不是沙箱。我实测的绕过写法见第六节 probe B：`const Store = JsonFileDocumentStore; new Store(...)` + `join(...)` 全绿。还有 4 种：参数改名 `dir` 后 `join(dir, 'ssh-profiles.json')`；`new (JsonFileDocumentStore)({...})`；`import { JsonFileDocumentStore as D }`；把同样代码放进 `scripts/`（守卫只扫 `host/` + `index.js`）。上面两条补丁能堵掉前三种与改名写法，剩下最后一种要扩扫描面，成本更高，可以暂不做。 |
| 2 | `host/ssh-storage.js:490`、`:496-498` | `documents` 是字符串键的映射（`'profiles'` / `'hostKeys'` / …），拼错键名**静默**变成一个真目录存储，不报错。且生产代码从不用它（只有 `test/ssh-storage.test.mjs:24` 用）。 | 新入口的唯一注入面是给测试的，却对拼写错误无保护；`createSshStorage({ documents: { profile: x } })` 不会抛，profile 会真的落到 `dataDir` 下。建议改成具名 `profiles` / `hostKeys` / `audit` / `archives`，或在入口里校验 `Object.keys(documents)`，未知键抛 TypeError。 |
| 3 | `host/ssh-command-guard.js:703` 与 `test/ssh-storage.test.mjs:16` | 状态文件路径的等价只在读代码时成立：测试断言了装配产出的 `guardFile` 字符串，但**没有一条用例**证明 `SshCommandGuard` 用它落盘（原有测试一律只传 `state`，改动前后都是这个缺口）。 | 「路径没变」是卡片的硬要求，却没有任何自动断言；将来入口改文件名不会红。建议补一条：`createSshStorage({dataDir: 假fs})` 的 `guardFile` 交给 `SshCommandGuard`，并把 guard 实际读/写的那个路径断言一次。 |
| 4 | `deliverables/U-host-cleanup-storage-自测记录.md:68` | 原文说「`host/**` + `index.js` 共 46 个文件参与扫描」，实测是**46 个总文件、45 个被扫**（`host/ssh-storage.js` 被 `continue` 跳过）。 | 这是自测记录的准确性，不是代码问题；但它恰是我们据以判断守卫扫描面的那句话，措辞应改成「46 个文件参与遍历，其中 1 个被跳过」。 |
| 5 | `host/log-archive.js:199` | 仍用 `join(dirname(resolveSshDataDirectory()), 'logs')` 自推路径。本卡没让它改（不在五个模块里，也不存 SSH 状态），但它是仓库里**另一个认识自家目录**的地方。 | 守卫的失败文案说「只有一个地方把 dataDir 变成存储」——对 SSH 状态成立，对 `logs` 不成立。建议在守卫注释里写明它只管 SSH 存储，否则后来的人会以为日志根也被钉住了。 |
| 6 | `docs/ARCHITECTURE.md:18`（主检出的被忽略副本） | L1 模块清单仍列 `ssh-askpass`。同文件在 `44725d0` 里根本没进版本库（`.gitignore:26 /docs/*`，`git ls-files docs` 只有两张 png），所以**不是本提交的缺陷**。 | 需要有人在主检出补删这个 token（自测记录第 8.1 条已经报备）。建议开发顺手提一张 chore，别让它长期挂在文档里。 |
| 7 | `host/ssh-storage.js:499-507` | 返回值一半是 store 对象（`profiles` … `secrets`），一半是裸路径（`guardFile`）。 | `command-guard` 要的确实只是路径；但入口混了两种抽象，未来若要给它注入 `fileSystem`（测试想彻底不碰磁盘）就无位可插。非阻塞，记录待观察。 |

---

## 三、检查项核对

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 删除是否真安全 | ✅ | 在父提交 `bf212a3` 上 `git grep 'ssh-askpass\|createSshAskpass\|SSH_ASKPASS'`（排除被删的两文件）**0 命中**；`FakeSshChild\|FakeSshStdin\|createFakeSpawn` 排除 `test/ssh-harness.mjs` 后同样 **0 命中**。当前树全仓（含 `test/`、`scripts/`、`docs/`、未跟踪文件）只剩自测记录与 `docs/ARCHITECTURE.md:18` 提到 `ssh-askpass`，无代码引用。`waitFor` 仍被 `test/ssh-terminal-rpc.test.mjs:7` 使用，保留正确。没有测试被删后留下悬空断言。 |
| 2 | 装配是否真收成一处 | ✅ | 当前树 `git grep dataDir` 在 `host/` + `index.js` 里**只剩 `host/ssh-storage.js`**（464/467/471/488/495 行，均为入口自身）；六个文件名的字符串只存在于 `host/ssh-storage.js:460,501-505`。五个模块的 `dataDir` / `credentials` / `fileSystem` / `scope` 分支与 `join` 全部消失（`join(` 在这五个文件里为 0）。`index.js:79` 只调一次 `createSshStorage`，:80-86 六个构造只从 `storage` 取依赖。各模块收到的仍是原本那一个依赖（`documentStore` ×4、`secretStore` ×1、`file` ×1）。 |
| 3 | 行为等价性 | ✅ | 逐文件对照：文件名 6 个全部一致（`ssh-profiles` / `ssh-host-keys` / `ssh-audit` / `terminal-archives` / `ssh-key-secrets` / `command-guard`）；`SshCommandGuard` 路径仍是 `<dataDir>/command-guard.json`；`scope` 默认值仍是 `io-workbench`（`const DEFAULT_SCOPE` → `DEFAULT_SECRET_SCOPE`，值未变）；`DshCredentialSecretStore` 类体逐字搬移，`<scope>/<id>` 键形与 `grant` 记录形状未变。`SshTerminalArchiveStore` 原先自建 `JsonFileDocumentStore({path})` 无 `fs`，现在由入口传 `fs: undefined` —— `ssh-storage.js` 的构造是 `fs = DEFAULT_FILE_SYSTEM` 解构默认，`undefined` 同样落默认值，等价。错误码（`ssh/storage-corrupt` 等）与 `SshStorageError` 映射一行未改。写入时机：各模块仍按调用读写，构造期无 I/O。 |
| 4 | 依赖方向 | ✅ | `host/ssh-storage.js` 只 import `node:os` / `node:path` / `node:fs/promises`，无 `client-src/`、无 L2/L3 模块；新增的 `DshCredentialSecretStore` 也只依赖同文件的 `SshStorageError`，未反向依赖 `ssh-key-store.js`（无环）。`index.js` 仍是唯一的 `new` 点（全仓 grep 六个构造器，生产侧只命中 `index.js:80-86`）。 |
| 5 | 守卫质量 | ⚠️ 拦截有效、但可绕过 | 命中面：`host/**` 45 个 + `index.js`，跳过 `host/ssh-storage.js`。**我自己的变异**（第六节）：在另一个 host 文件里写回 `dataDir` → 红，报 `host/zz-review-probe.js: dataDir`，`pass 13 fail 1`；删掉后复跑 `pass 14 fail 0`，一红一绿成立。但它**是命名匹配**：别名 `new Store(...)` + `join(process.env.DSH_HOME, 'ssh-profiles.json')` 全绿（probe B 原文）。详见第二节建议 1 的 5 种写法。 |
| 6 | 测试账目 | ✅ | 我自己数：`test/` 目录下以 `test(` 起头的字面量用例，旧 `bf212a3` 944 → 新 946，净 +2；文件级：`architecture.test.mjs` 13→14（+1 守卫）、`ssh-storage.test.mjs` 0→3（+3）、`ssh-askpass.test.mjs` 2→0（−2）、其余测试文件条数未减。**954 = 952 − 2 + 3 + 1** 对得上。新增 3 条并非“只调一次函数”：第 1 条把 5 个 `.path` 与 `guardFile` 逐一断言到 `<dataDir>/<文件名>`，第 2 条断言注入优先，第 3 条先断言凭据服务成为后端、再造一个缺方法的凭据服务证明退文件兜底——覆盖的是入口的分派结果，不是入口被调用过。 |
| 7 | 范围合规 | ✅ | `git diff --name-status bf212a3 44725d0` 只有 15 M/D + 1 A，全部围绕存储与死代码；未动 `client-src/`、`client.js`、`scripts/`、`rpc.js`、`serial-service.js`、`ssh-tool.js`。`ssh-command-guard.js` 在卡片五模块之外，但它是仓库第五处「dataDir + join」，不改守卫无法成立，改动仅 8 行且路径不变——属于必要，不是夹带。`git diff --check` 无空白错误，`node --check` 9 个改动文件全部通过。 |
| 8 | 自己跑 `npm test` | ✅ | 954 条逐条 `✔`，`pass 954 / fail 0 / skipped 0 / todo 0 / duration_ms 98427`，退出码 0（第三次运行的原文见第六节）。 |
| 附 | 契约（接口/职责不变） | ✅ 认可 | 五个模块的构造参数收窄（`documentStore` 必填、`secretStore` 必填、`SshCommandGuard` 只认 `file`）：没有生产调用方，`index.js` 已同步；测试改走 `createSshStorage`。这是卡片第 2 条要求的结果，不算破坏契约。 |
| 附 | 注释与可读性 | ✅ | `createSecretStore` 的「形状不对退文件」与 `createSshStorage` 的模块头都写了**为什么**，不是逐行废话；`DshCredentialSecretStore` 搬进 `ssh-storage.js` 时补了一句「因为选哪一个就是 `createSshStorage` 干的事」，理由成立。 |
| 附 | 安全面 | ✅ | `SshKeyStore` 仍只经 `secretStore` 拿密文，`withPrivateKey` 仍是唯一出私钥的口；`DshCredentialSecretStore` 只是搬家，未新增任何返回私钥的路径。 |

---

## 四、复评要求

本卡 **0 阻塞项，无需复评即可合入**。若要合入后跟进，按下面三条复看：

1. **（建议 1）守卫补两条命名无关规则后复跑** `node --test --test-isolation=none test/architecture.test.mjs`：必须仍然是 14 pass；再用我第六节的 probe B 写法试一次，必须变红。做不到就别在提交信息里把这条守卫说成「只允许一处」。
2. **（建议 3）补 `SshCommandGuard` 路径用例**：新增后总例数会从 954 变成 955 左右，届时重算账目，别把新用例算进「原有断言不变」。
3. **（建议 6）主检出补删 `docs/ARCHITECTURE.md:18` 的 `ssh-askpass`**：这是文档事实，不随本提交的代码变化而变化；补完后 `docs` 不需要重跑测试（该文件被 gitignore，CI 里本就没有）。

我这边**不需要**开发返工。若有人按建议 1 改了守卫，请把改动单独提一次，我会按新守卫再走一遍变异。

---

## 五、两个关键问题的明确回答

### Q1：删掉的每一处是否都有 grep 证据？

**是，而且我自己重做过一遍，不是在自测记录上打勾。**

- `host/ssh-askpass.js` + `test/ssh-askpass.test.mjs`：在父提交 `bf212a3` 上，排除这两个文件后搜 `ssh-askpass|createSshAskpass|SSH_ASKPASS` → **0 命中**；当前树同样 0 命中（只剩被忽略的 `docs/ARCHITECTURE.md:18` 与交付文档自己的记录）。
- `FakeSshStdin` / `FakeSshChild` / `createFakeSpawn`：父提交排除 `test/ssh-harness.mjs` 后 → **0 命中**；当前树 → 0 命中。
- `waitFor`：保留，且 `git grep waitFor -- test` 命中 `test/ssh-terminal-rpc.test.mjs:7` 的 import，删掉它才会红。
- 没有删掉仍被断言的行为：16 个文件里，除 `ssh-askpass` 两条用例随模块整体删除外，没有第二条断言被放宽或删除（文件级用例计数见检查项 6）。

### Q2：装配是否真的只剩一处？

**是——「dataDir / 文件名 / join」这一组事实在 `host/` 与 `index.js` 里只剩 `host/ssh-storage.js` 一处**，具体：

- `dataDir` 这个词在 `host/` + `index.js` 里只出现在 `host/ssh-storage.js`（464/467/471/488/495）。
- 六个文件名只出现在 `host/ssh-storage.js:460,501-505`。
- 五个模块不再有 `join` / `join` import / `credentials` 选择；`ssh-command-guard.js` 不再有 `dataDir` 分支。
- `index.js:79` 只调一次 `createSshStorage`，六个 `new` 从它取依赖；`index.js` 里已无 `dataDir` 与 `resolveSshDataDirectory`。

**但有两条边界必须说清**（不构成本提交的阻塞）：

1. `host/log-archive.js:199` 仍然自己 `dirname(resolveSshDataDirectory())` 推日志根。它不存 SSH 状态，本卡也没让它改；但「仓库里只有一个地方认识那个目录」这句话对 `logs` 不成立。
2. 守卫只匹配名字。装配在**代码里**确实只有一处，在**守卫的能力范围内**也只有一处；换个人写，这个名字守卫拦不住（见第二节建议 1）。

---

## 六、附录：我自己的变异与测试原文

### 6.1 变异方式

`.git` 目录在本沙箱不可写（`git checkout -- host/...` 报 `index.lock: Permission denied`），所以我不让既有文件变脏；我用一个**临时新增的未跟踪文件** `host/zz-review-probe.js` 复刻守卫的扫描对象——守卫遍历 `host/**` 全部文件，不关心是哪一个，逻辑等价。跑完在 `finally` 里删除，最终 `git status` 只有 `?? deliverables/`。

probe A（应当红）：

```js
export const legacyDir = dataDir;
```

```text
✖ architecture: only ssh-storage.js turns a dataDir into stored state (16.7275ms)
ℹ pass 13
ℹ fail 1
✖ failing tests:
✖ architecture: only ssh-storage.js turns a dataDir into stored state (16.7275ms)
  +   'host/zz-review-probe.js: dataDir'
```

删除后复跑：`ℹ pass 14 / ℹ fail 0`，一红一绿成立。

probe B（绕过，实测全绿）：

```js
const Store = JsonFileDocumentStore;
export const legacy = new Store({ path: join(process.env.DSH_HOME, 'ssh-profiles.json') });
```

```text
ℹ pass 14
ℹ fail 0
```

——这就是第二节建议 1 的由来：`Store` 别名让 `new JsonFileDocumentStore` 这条规则看不见，`dataDir` 也没出现。

### 6.2 我自己跑的 `npm test`（工作树 = `44725d0`，`git status` 只有未跟踪 `deliverables/`）

```text
✔ TerminalScreen: snapshot after dispose fails with a stable screen error (0.7558ms)
✔ xterm assets: registers exact Host routes for xterm.mjs, addon-fit.mjs, addon-search.mjs and xterm.css (1.7813ms)
✔ xterm assets: missing assets return 404 and an old webServer without register is tolerated (0.4231ms)
✔ xterm assets: the packaged ES modules really load and export Terminal/FitAddon/SearchAddon (45.5655ms)
ℹ tests 954
ℹ suites 0
ℹ pass 954
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 98427.1634
```

### 6.3 引用的行号出处

| 位置 | 本次核对的内容 |
|---|---|
| `host/ssh-storage.js:451` | `createSecretStore`：凭据服务优先、形状不对退文件（与旧 `index.js` 两段式兜底同义） |
| `host/ssh-storage.js:487-508` | `createSshStorage`：`dataDir` 默认值 → `assertPath` → 6 个产物 |
| `index.js:79-86` | 组合根唯一装配点，六个依赖分发 |
| `host/ssh-command-guard.js:703` | 只认 `file`，不再有 `dataDir` 分支 |
| `test/architecture.test.mjs:364-381` | 守卫用例与三条匹配规则 |
| `test/ssh-storage.test.mjs:14/24/38` | 新增三条用例（产物路径 / 注入优先 / 凭据与退文件） |
| `host/log-archive.js:199` | 仍在自推日志根（第二处认识目录） |
| `docs/ARCHITECTURE.md:18` | 仍列 `ssh-askpass`（被忽略，未入库，不在本提交内） |
| 父提交 `bf212a3` 上的旧构造器 | `ssh-profile-store:282`、`host-key-verifier:165`、`ssh-terminal-archive:77`、`ssh-profile-service:109` 均含 `dataDir`，本次一并清掉 |
