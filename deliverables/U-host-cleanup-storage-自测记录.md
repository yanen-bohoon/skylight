# 自测记录 · item 35 Host 死代码清理 + SSH 存储装配收成一处

- 仓库：`C:\Users\Administrator\Documents\projects\dsh-io-workbench`（dsh-pane「明窗」）
- worktree：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\host-cleanup`
- 分支：`host-cleanup`（从 `serial-scope-funnel` 切出，起点 `bf212a3`）
- 提交：**`44725d0`** `refactor(ssh): 存储装配收成一处，删掉零引用的 askpass 与假进程工厂`
- 范围：只做「删死代码 + 装配收成一处 + 结构守卫」。**不改任何外部行为**：存储格式、文件名、加密方式、错误码、返回形状、依赖注入接口语义全部保持原样；未 push，未开 PR。

---

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 删除 `host/ssh-askpass.js` 与其测试 | 删除前全仓 grep `ssh-askpass|createSshAskpass|SSH_ASKPASS`（排除 `node_modules`），删除后再 grep | 通过 | 删前命中仅三类：模块自身 13 行、`test/ssh-askpass.test.mjs` 8 行、`docs/ARCHITECTURE.md:18`（本地文档，见「未删清单/遗留」）。生产代码零 import，故整模块 + 测试一并删除 |
| 2 | 删除 `test/ssh-harness.mjs` 里无人使用的假进程工厂 | grep `FakeSshChild|FakeSshStdin|createFakeSpawn` | 通过 | 删前命中全部在 `test/ssh-harness.mjs` 自身（32 / 68 / 75 行），唯一外部引用是 `test/ssh-terminal-rpc.test.mjs:7` 的 `waitFor`——**`waitFor` 保留**，只删 `FakeSshStdin` / `FakeSshChild` / `createFakeSpawn` 及随之无用的 `node:events` import |
| 3 | `host/ssh-storage.js` 增加一个装配入口，一次性产出各模块需要的文档存储/凭证读写能力 | 新增 `createSshStorage({ dataDir, fileSystem, documents, secretStore, credentials, scope })`，返回 `{ guardFile, profiles, hostKeys, audit, archives, secrets }` | 通过 | `host/ssh-storage.js:487`；新增 `test/ssh-storage.test.mjs` 三条用例锁住「一个 dataDir 产出全部文件存储」「已注入的存储优先」「凭据服务优先、形状不对时退文件」 |
| 4 | 五个模块不再各自做「三选一 + join」 | 逐文件 diff：`ssh-profile-store` / `host-key-verifier` / `ssh-terminal-archive` / `ssh-key-store` / `ssh-profile-service` | 通过 | 五个构造器现在只收**一个**依赖：`documentStore`（4 个）或 `secretStore`（1 个）；`join` 与 `dataDir` 全部从这五个文件消失（`ssh-key-store.js` 的 `scope` 参数随之失效也已删除） |
| 5 | 各模块接口与职责不变 | 现有用例不改断言即可全绿；注入依赖的形状（`read/write`、`readSecret/writeSecret/deleteSecret/listSecrets`）逐字保留 | 通过 | 见第五节：`npm test` 954/954，无一条断言被放宽 |
| 6 | 组合根 `index.js` 只调这一个装配入口 | 读 `index.js:79-86` | 通过 | `const storage = createSshStorage({ credentials: ctx.credentials });` 之后六个 `new` 只从 `storage` 取依赖；`index.js` 里不再出现 `dataDir` / `resolveSshDataDirectory` |
| 7 | 结构守卫：`dataDir` 拼路径与三选一只允许在 `host/ssh-storage.js` | 新增 `test/architecture.test.mjs` 用例 `only ssh-storage.js turns a dataDir into stored state` | 通过 | 扫 `host/**/*.js` + `index.js`，命中 `\bdataDir\b`、`new JsonFile(Document|Secret)Store`、`requires a documentStore or dataDir` 任一即失败（注释先剥离，不会误报文档） |
| 8 | 守卫变异红一次 | 把 `host/ssh-profile-store.js` 临时改回旧的 `dataDir + join` 分支 | 通过 | 红：`+ 'host/ssh-profile-store.js: dataDir'`、`+ 'host/ssh-profile-store.js: new JsonFileDocumentStore'`，`ℹ fail 1`（原文见第三节）；随后 `git checkout --` 复原，复跑 `ℹ pass 14 fail 0` |
| 9 | `npm test` 全绿，例数不减 | `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） | 通过 | 改动前 952 条；删 askpass 带走 **2** 条；新增 `test/ssh-storage.test.mjs` **3** 条 + 守卫 **1** 条 → **954 / 954 通过，0 失败**（尾部见第四节） |

根因层面的收获：`dataDir` 从「每个模块自己接一个目录、自己拼文件名、自己判断传目录还是传存储」变成「只有一个地方认识目录与文件名」。这不是行数收益，而是**文件名只在一个文件里存在**——以前改一个 JSON 文件名要记得改五处，现在只改一处（并已被守卫钉住）。

---

## 二、异常场景自测

| 场景 | 期望 | 结果 |
|---|---|---|
| `ctx.credentials` 为 `null` / 非对象（无 DSH 凭据服务） | 走受限 JSON 文件兜底，不抛 | 通过：`createSshStorage` 内 `credentials !== null && typeof credentials === 'object'` 判断，等价于原组合根里「先试 credentials 再退 dataDir」；`test/ssh-storage.test.mjs` 第三条覆盖 |
| `ctx.credentials` 是对象但缺方法（形状不对） | 捕获后同样退文件兜底（原逻辑是 try/catch 后 `keyStore = null` 再重建） | 通过：`createSecretStore` 内 try/catch + 中文注释说明为什么（避免每个入口各写一遍选择）；用例同上 |
| 传入已注入的 `documentStore` / `secretStore` | 优先使用注入的，不再碰 `dataDir` | 通过：`documents[slot] ?? ...`、`secretStore ?? ...`；用例「already-injected stores win over the dataDir」 |
| `dataDir` 为空串 / 非字符串 | 抛 `TypeError`（`assertPath`） | 通过；原先是各构造器各自抛，现在集中在装配入口 |
| 存储文件损坏、缺失、无权限 | 仍需得到原来的 `ssh/storage-corrupt`、`ssh/profile-store-unavailable` 等码 | 通过：`SshStorageError` → 各模块 `#storageError` 的映射一行未改；相关既有用例（`missing storage is empty and corrupt storage is an error`、`file fallback … rejects corrupt files`）全绿 |
| 密钥明文泄露面 | `SshKeyStore` 依旧只接受 `secretStore`，`withPrivateKey` 是唯一出私钥的口 | 通过：`DshCredentialSecretStore` 只是**换文件存放**（`ssh-key-store.js` → `ssh-storage.js`），实现逐字搬移，未新增任何返回私钥的路径 |
| worktree 里跑 `npm test` | 需要本地（.gitignore 的）`docs/*.md` | 见「未覆盖项 / 遗留」第 2 条 |

---

## 三、守卫变异证明（原文）

变异手法：把 `host/ssh-profile-store.js` 的构造器临时改回旧写法——重新接 `dataDir`、自己 `join(dataDir, 'ssh-profiles.json')`、自己 `new JsonFileDocumentStore`。

```text
$ node --test --test-isolation=none test/architecture.test.mjs
exit=1

✖ architecture: only ssh-storage.js turns a dataDir into stored state (31.5205ms)
ℹ pass 13
ℹ fail 1
✖ failing tests:
✖ architecture: only ssh-storage.js turns a dataDir into stored state (31.5205ms)
  +   'host/ssh-profile-store.js: dataDir',
  +   'host/ssh-profile-store.js: new JsonFileDocumentStore'
```

复原（`git checkout -- host/ssh-profile-store.js`）后复跑：

```text
✔ architecture: only ssh-storage.js turns a dataDir into stored state (47.01ms)
ℹ pass 14
ℹ fail 0
```

变异前也确认过守卫**不是靠没扫到文件而变绿**：`host/**` + `index.js` 共 46 个文件参与扫描，`host/ssh-storage.js` 被显式跳过（它才是允许的那一处）。

---

## 四、测试结果尾部

`npm test`（提交 `44725d0` 的工作树，完整输出共 954 条逐条 `✔`）：

```text
✔ TerminalScreen: snapshot after dispose fails with a stable screen error (1.7547ms)
✔ xterm assets: registers exact Host routes for xterm.mjs, addon-fit.mjs, addon-search.mjs and xterm.css (4.0747ms)
✔ xterm assets: missing assets return 404 and an old webServer without register is tolerated (0.8082ms)
✔ xterm assets: the packaged ES modules really load and export Terminal/FitAddon/SearchAddon (97.5134ms)
ℹ tests 954
ℹ suites 0
ℹ pass 954
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 95435.5489
```

例数账：改动前 **952** → 删 `test/ssh-askpass.test.mjs` 带走 **2**（该模块唯一测试：`files contain no secret and dispose removes the directory`、`rejects an empty password or executable`）→ 新增装配入口用例 **3** + 结构守卫 **1** → **954**。除这 2 条随死代码删除外，没有任何用例被删除或跳过。

---

## 五、改动文件清单

提交 `44725d0`：`16 files changed, 305 insertions(+), 431 deletions(-)`（净 −126 行）。

| 文件 | 增/删 | 改动 |
|---|---|---|
| `host/ssh-storage.js` | +167 / −1 | 新增 `createSshStorage` 装配入口与 `DEFAULT_SECRET_SCOPE`；`DshCredentialSecretStore` 从 `ssh-key-store.js` 搬入（逐字搬，仅补一句为什么放在这里）；模块头注释补一句「装配入口也在这里」 |
| `host/ssh-key-store.js` | +6 / −131 | 构造器只收 `secretStore`；删 `credentials` / `dataDir` / `fileSystem` / `scope` 三选一分支、`DshCredentialSecretStore` 类、`DEFAULT_SCOPE`、`node:path` import、末尾为测试服务的 re-export 行；类注释示例改成 `new SshKeyStore({ secretStore: createSshStorage().secrets })` |
| `host/ssh-profile-store.js` | +8 / −20 | 构造器只收 `documentStore`（+ `keyStore` 等原选项）；删 `dataDir`/`fileSystem` 分支与 `join` import |
| `host/host-key-verifier.js` | +8 / −20 | 同上 |
| `host/ssh-profile-service.js` | +6 / −16 | `SshAuditLog` 只收 `documentStore`；删 `join` import |
| `host/ssh-terminal-archive.js` | +5 / −15 | 只收 `documentStore`；两个 import 全部消失（文件现在零 import） |
| `host/ssh-command-guard.js` | +3 / −5 | 删 `dataDir` 一支，改收装配入口给的 `file`；`node:path` 只留 `dirname`。**说明**：它不在卡片的五个模块里，但它是仓库里第五处「dataDir + join 文件名」，不改它守卫就无法成立；文件路径与原来完全相同（`<dataDir>/command-guard.json`），行为零变化 |
| `index.js` | +8 / −19 | 只调 `createSshStorage({ credentials: ctx.credentials })`，六个 `new` 从 `storage` 取依赖；删掉 `sshDataDir` 与 `let keyStore` 的两段式兜底 |
| `test/architecture.test.mjs` | +24 / −0 | 新增结构守卫用例（含 4 行中文注释说明为什么这条守卫值得存在） |
| `test/ssh-storage.test.mjs` | +52 / −0 | **新增**：装配入口三条用例 |
| `test/ssh-key-store.test.mjs` | +10 / −6 | 三条 `dataDir` / `credentials` 用例改为经 `createSshStorage` 取依赖；`DshCredentialSecretStore` / `JsonFileSecretStore` / `resolveSshDataDirectory` 的 import 从 `ssh-key-store.js` 指向真实所在的 `ssh-storage.js` |
| `test/host-key-verifier.test.mjs` | +4 / −3 | 文件兜底用例改经装配入口 |
| `test/ssh-profile-store.test.mjs` | +4 / −4 | 同上 |
| `host/ssh-askpass.js` | −78 | **删除** |
| `test/ssh-askpass.test.mjs` | −31 | **删除** |
| `test/ssh-harness.mjs` | −82 | 只删无人使用的假进程工厂，保留 `waitFor` |

复用确认（未新建重复实现）：装配入口直接复用既有 `JsonFileDocumentStore`、`JsonFileSecretStore`、`DshCredentialSecretStore`、`resolveSshDataDirectory` 与 `assertPath`，没有第二份文件读写、原子替换或路径解析。

---

## 六、删除清单（含 grep 证据）

### 6.1 `host/ssh-askpass.js` + `test/ssh-askpass.test.mjs`

删前全仓 grep（`*.js *.mjs *.json *.md *.yml`，排除 `node_modules`）：

```text
host/ssh-askpass.js        Line 11,16,22,29,32,35,37,44,45,52,57,60   ← 模块自身
test/ssh-askpass.test.mjs  Line 5,7,8,14,15,16,18,24,28,29,30        ← 它唯一的测试
docs/ARCHITECTURE.md       Line 18                                  ← 本地文档的 L1 模块清单（见第八节）
```

生产代码（`index.js`、`host/**`、`client.js`、`scripts/**`）**零引用**：没有任何 `import ... from './ssh-askpass.js'`，`createSshAskpass` 在生产侧一次都没被调用。

删后 grep（同样范围）：

```text
（生产代码与测试均为 0 命中；仅 docs/ARCHITECTURE.md:18 仍列着这个模块名）
```

### 6.2 `test/ssh-harness.mjs` 的假进程工厂

删前 grep `FakeSshChild|FakeSshStdin|createFakeSpawn`：

```text
test/ssh-harness.mjs  Line 32  export class FakeSshChild extends EventEmitter
test/ssh-harness.mjs  Line 68  export function createFakeSpawn(...)
test/ssh-harness.mjs  Line 75  const child = new FakeSshChild(...)
```

只有自身命中——没有任何测试 `import { FakeSshChild }` 或 `createFakeSpawn`。同文件的 `waitFor` 被 `test/ssh-terminal-rpc.test.mjs:7` 使用，保留。

删后 grep：`(无)`；`test/ssh-harness.mjs` 只剩 7 行 `waitFor`。

---

## 七、未删清单

| 对象 | 为什么保留 |
|---|---|
| `test/ssh-harness.mjs` 的 `waitFor` | 仍被 `test/ssh-terminal-rpc.test.mjs` 使用（该文件删完假进程工厂后只剩这一个函数；要不要整个文件并进那一个测试属于另一张卡片的事，不在本卡范围） |
| `host/ssh-storage.js` 的 `writeFileAtomically` / `DEFAULT_FILE_MODE` / `JsonFileSecretStore` 的导出 | 均有生产或测试使用方（`serial-cli-bridge` 用原子写、`JsonFileSecretStore` 由装配入口使用、`DEFAULT_FILE_MODE` 仍导出） |
| `SshCommandGuard` 的 `file` 选项 | 生产仍需要（装配入口给的就是它），只是不再接受 `dataDir` |

---

## 八、未覆盖项 / 遗留问题

1. **`docs/ARCHITECTURE.md:18` 仍把 `ssh-askpass` 列为 L1 模块。** 这份文档被 `.gitignore` 的 `/docs/*` 忽略（属本地开发文档，不入库），我这一版工作区里的副本位于 `host-cleanup/docs/ARCHITECTURE.md`，未提交。需要有人把该行里的 `` `ssh-askpass` `` 删掉。建议改法（只动这一个 token）：

   ```diff
   - | **L1 适配器** | ... | `ssh-port-catalog` ... `ssh-pty` `ssh-askpass` `ssh-storage` `ssh-key-store` ...
   + | **L1 适配器** | ... | ... `ssh-pty` `ssh-storage` `ssh-key-store` ...
   ```

   （`test/architecture.test.mjs` 的 L0 清单核对只查 L0，故这条不会让测试变红，但它会让文档与代码不一致。）

2. **新 worktree 里直接 `npm test` 会红 2 条（改动前就是这样，与本卡无关）。** `test/architecture.test.mjs` 的「documented L0 list」要读 `docs/ARCHITECTURE.md`，而 `/docs/*` 被 gitignore、克隆/worktree 里不存在，于是 `ENOENT`。我这次从主检出把 `CONTEXT.md` / `AGENTS.md` / `PRD.md` / `docs/*.md` 拷进本 worktree（它们本来就被忽略，未进任何提交）后才跑的基线。复核者若在干净 worktree 复现，需要同样的拷贝。
3. **`test/encoding.test.mjs` 依赖 git 索引状态**：删文件后必须先 `git add -A`（或已提交）再跑，否则 `git ls-files` 仍列出已删文件而报 `ENOENT`。本次已在提交后跑最终一轮，954/954。
4. 本卡明确不做的事都未动：SSH 打开路径（`serial-service` / `ssh-tool` / `rpc`）、串口传输、丢行记账、写入解码、`client-src/`、`client.js`、`scripts/`。
5. 交付文档本体：`deliverables/` 在主检出里从未入库（`git ls-files deliverables` 为空），本报告按同一惯例留在磁盘上、**未提交**，路径：
   `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\host-cleanup\deliverables\U-host-cleanup-storage-自测记录.md`
