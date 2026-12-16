# U-host-stable-discovery · 评审报告

- 卡：根治「宿主把接头文件写到固定目录」，不再依赖系统临时目录
- 评审对象：worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/host-stable-discovery`（分支 `host-stable-discovery`，改动未提交）
- 基线：`01a056a`（`01a056a860aa5c984ede2e5cdc840877659ed68c`）
- 评审员：苟德拜（代码评审；只审不改）
- 日期：2026-12-10
- 复核环境：Windows 11 x64 · Node v24.15.0 · 由 Orca 派出的 `workspace-write` 沙箱；本会话 `os.tmpdir()` = `C:\Users\Administrator\AppData\Local\Temp\dsh-4SAPQv`（会话私有）
- 硬边界遵守：全程没有杀、关、重启、启动过真实桌面端。对桌面端只做过只读探测（`host status`、`GET /health`），且发现它**已经不在**（见 §三.9）。所有「宿主」一律是替身：直接调用仓库里真实的 `createSerialCliBridge`（新代码）+ `01a056a` 的 blob（老代码，放 `.review/baseline/`，`git hash-object` 已逐字比对），`service` 是最小假对象。

---

## 一、结论

**退回。**

机制层面的东西是对的，而且是我愿意签字的：接头文件确实搬到与 `TEMP` 无关的固定位置；命令行候选顺序「显式覆盖 → 固定位置 → 老临时目录」实测生效；老宿主照样能用；判活逻辑一行没退；`{url,token,pid}` 与 `DSH_SERIAL_CLI_DISCOVERY_FILE` 语义没变；43/43 绿；我独立做了 **8 组变异，8/8 变红**；全量回归与基线失败集合逐字一致；`client.js` 无 diff；改动范围没有越界。

退回来的原因是两件「本卡的目的被自己的实现反噬」的事，都有可复现的实测证据：

- **B1（多实例）**：第二个宿主的 token/url 无处安放（永远不写），而先到的宿主一退出，明明还活着的第二个宿主对命令行完全不可见——`host status` 报 `running:false`、动作退 3、`host open` 会**再去启动一个桌面端**（我用替身启动器实测到计数 1）。这正是本卡要根除的那种失败。
- **B2（老 CLI + 新宿主）**：开发把它列为「已知取舍」，我**不接受**。宿主的插件代码从主检出加载、命令行从各工人自己的检出执行；这台机器上除本 worktree 之外的 4 个检出（主检出 + 3 个 worktree）跑的都还是老 CLI。老 CLI 面对新宿主的表现是 `running:false` → 退 3 → 让 owner 开一个已经开着的窗口。要求：**宿主同时写两处（过渡双写）**，理由与代价见 B2。

另外 9 条建议里有 2 条我认为应当在下一轮或紧随其后处理：**残留接头文件 + pid 被复用会让命令行永久瞎掉且 `host open` 永不启动**（实测，S1），以及 **落盘非原子、重复了 `host/ssh-storage.js` 已经有的原子写**（实测会误删别人的文件，S3）。

- 阻断 **2** 条（B1、B2）
- 建议 **9** 条（S1–S9）

### 十条必核一览（细节与证据在 §三）

| # | 必核项 | 结论 |
|---|---|---|
| 1 | 固定位置与权限 | ⚠️ 位置与调用都对；但「仅当前用户」不对（icacls 实测还有 `CodexSandboxUsers:(I)(OI)(CI)(RX)`，工人可读 token），且 Windows 上 0700/0600 是空转（实测 `stat` 0666），POSIX 分支在本机不可执行、无 CI 覆盖 |
| 2 | 多实例语义 | ❌ **阻断 B1**：B 不写、A 退出后 B 变透明、`host open` 再弹一个 |
| 3 | 老 CLI + 新宿主 | ❌ **阻断 B2**：宿主只写固定位置（实测老位置未被写）、`CLI_DISCOVERY_FILE` 已是死导出；判定「必须双写过渡」 |
| 4 | 清理 | ✅ token 比对可靠（B 退出不删 A 的）；崩溃残留下次启动被正确覆盖；⚠️ 但「读不出来的坏文件照删」会误删别人的文件（S3） |
| 5 | 旧文件判活 | ✅ 宿主用「pid 活 **且** `/health` 认这个 pid」双条件，比命令行更严，pid 复用不会误判占用；没有退回更弱判据。⚠️ 但命令行侧仍是「宁可假活」，两套口径对同一份文件得出相反结论（S1） |
| 6 | 命令行读取顺序与判活 | ✅ 顺序正确、固定位置有死文件时继续试老候选（实测命中老宿主）、没有把固定位置做成唯一来源 |
| 7 | 测试质量 | ⚠️ 8 组变异全红，7 条新增用例不是装饰；但**多实例只在同进程里测**（两个 bridge 同 pid），「A 退出 B 还活着」完全没测（S2） |
| 8 | 全量回归 | ✅ 737/733/4 vs 基线 730/726/4，失败名逐字一致；`build-client` 无 diff |
| 9 | 真实宿主兼容实测 | ❌ 做不了：pid 14068 已退出（`ESRCH`），/health `ECONNREFUSED`，老位置文件已不在。用基线 bridge 替身等价复现，结果 ✅ |
| 10 | 四条铁律 | ⚠️ 范围/过度封装 ✅；重复实现 ❌（落盘逻辑 + 判活两套）；契约 ❌（老位置不再写 = 行为契约变更，且 README 没写）；注释大体讲为什么 |

---

## 二、问题清单

### 阻断

#### B1（必修）第二个宿主永远不发布，先到者一退出命令行就瞎，`host open` 会再弹一个桌面端

- 位置：
  - `host/serial-cli-bridge.js:437-448`（`publishDiscovery`：被占用就 `return`，**没有任何补写/重试**）
  - `host/serial-cli-bridge.js:450-461`（`ready` 里只调用一次 `publishDiscovery`）
  - `host/serial-cli-bridge.js:471-475`（`dispose` 只删自己 token 那份，也不会「接管」发布）
  - 后果落到 `scripts/serial-cli.mjs:198-204`（`findLiveHost` 逐候选判活）与 `:206-211`（`liveHost`）——候选里没有任何 B 的痕迹
- 实测（两个**真进程**，各用真 `createSerialCliBridge`，固定位置指到评审 scratch；日志见 §三.2）：

```text
A 先启动: pid 47460  url http://127.0.0.1:51809  token c6543808-…
B 后启动: pid 62344  url http://127.0.0.1:51810  token bbbbbbbb-…
固定位置现在写的是: A 的 token        ← B 没覆盖（契约要求，✅）
host status（A、B 都活着）→ {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:51809","pid":47460}}
                                        ← B 的 url 51810 从未出现在任何候选里
A 正常退出（B 仍活着）:
  固定位置还在吗: false
  host status   → {"ok":true,"host":{"running":false}}          exit 0
  status 动作   → {"ok":false,"error":"host-not-running",…}     exit 3
  host open     → {"ok":false,"error":"host-launch-failed","reason":"timeout",…} exit 4
  替身启动器被调用次数: 1                                        ← 换成真桌面端就是弹第二个窗口
  B 进程还活着吗: true  B pid= 62344
```

- 判断：契约写的是「别人的**活**文件不覆盖也不删」，实现把这句话执行成了「别人的活文件在场就**永久沉默**」。于是「只要还有宿住在跑，命令行就必须能找到它」这条更基本的不变量被破坏，而它恰恰是本卡存在的理由。第二个窗口的 **token 和 url 没有任何去处**：既不在固定位置，也不在老位置；`dispose` 又因为 token 不匹配不会删，所以那台宿主的会话对 Agent 彻底不可达。
- 我不认为「多实例本来就该只有一个」能当免责理由：产品没有任何机制阻止第二个实例（用户双击两次、旧进程没退干净、或者同一进程里两个窗口各加载一次插件——最后这种连 pid 都一样，症状完全相同），而一种「用户什么都没做错就退 3 并让 Agent 去开窗口」的状态，正是上一张卡花 3 个阻断修掉的病。
- 修法（二选一，都不大）：
  - **甲（CLI 零改动，最省）**：`publishDiscovery` 被占用时不放弃，挂一个 `unref` 的定时器（比如每 3 秒）检查一次——只在「文件不存在 / 文件里的 pid 已经不活」时补写，**绝不覆盖活文件**；`dispose` 时清掉这个定时器。约 15 行 + 一条跨进程用例。
  - **乙（各写各的）**：固定位置这一档从「一个文件」变成「该目录下的 `cli-<pid>.json`」；CLI 在这一档里按 pid 挑「pid 活 + `/health` 认这个 pid」的那份；宿主退出只删自己 pid 那份；发布时顺手删掉同目录内「pid 已死」的兄弟文件（只清自己目录、只清 pid 不活的，仍然不碰别人的活文件）。
  - **判据该怎么区分**（问题原话）：用 **pid**，不要用 token。token 的职责只有「退出时决定删不删」，它是随机 UUID、天然每实例不同，但用它当身份会把「同一个宿主重启」也当成别人。pid 是「这个端点是谁在服务」的唯一现成标识，而且两边判活已经都在用它（`/health` 就是回 pid）。
- 顺带（同一处的语义后果，请 owner 知情并写进 README）：多实例时命令行固定连到**最先启动**的那个宿主；第二个窗口里的串口会话，Agent 用命令行看不到。上一张卡的行为是「最后启动的赢」，本卡变成「最先启动的赢」——两种都不算错，但都得写下来。

#### B2（必修）「老 CLI + 新宿主」不是可以接受的取舍：失败模式正是本卡要根除的那个

- 位置：
  - `host/serial-cli-bridge.js:36-40`（`defaultDiscoveryFile` 只返回固定位置，**不再写老位置**）
  - `host/serial-cli-bridge.js:33`（`CLI_DISCOVERY_FILE` 保留但注释为「宿主不再写这里」）
  - `README.md:137-152`（只写了「老宿主继续可用」，**没有一个字**关于老 CLI 用不了）
- 先核事实（问题里的两个子问）：

```text
① 宿主是否只写固定位置、不再写老 %TEMP%\dsh-serial-log-cli.json？
   是。实测：新宿主任起之后 `%LOCALAPPDATA%\Temp\dsh-serial-log-cli.json` 不存在（§三.3a），
   代码里 writeDiscovery 也只有 publishDiscovery 一个调用点。
② CLI_DISCOVERY_FILE 这个导出现在还有没有消费者（死导出？）
   死导出。对全仓（含 client-src/、host/、scripts/、test/、*.json）grep：
   只有 host/serial-cli-bridge.js:33 的声明本身，零 import、零引用。
   注释说「避免破坏任何外部引用」，但仓库里没有任何证据表明存在这种引用。
```

- 实测（「老 CLI」用 `01a056a` 的 `scripts/serial-cli.mjs`，`git hash-object` 与基线 blob 逐字相同）：

```text
新宿主（真 createSerialCliBridge）落在固定位置: url http://127.0.0.1:51990 pid 16972
新 CLI → {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:51990","pid":16972}}   exit 0
老 CLI → {"ok":true,"host":{"running":false}}                                              exit 0
老 CLI status 动作 → {"ok":false,"error":"host-not-running","action":"status",
                     "prompt":"…要打开桌面端吗…","canLaunch":["desktop"],…}               exit 3
对照：把固定位置那份删掉、只留老宿主 → 老 CLI 立刻正常（running:true, exit 0）
       ⇒ 3 的失败只因为固定位置，不是环境问题
```

- 版本不齐不是假想，是这台机器的常态（实测各检出里的 `scripts/serial-cli.mjs`）：

```text
主检出 C:\Users\Administrator\Documents\projects\dsh-io-workbench   含固定位置? 否
worktree cli-host-launcher                                          否
worktree fix-dshpane-sidebar-collapse                               否
worktree fix-pane-actions-i18n-split                                否
worktree host-stable-discovery（本卡）                               是
```

  桌面端加载的插件是**主检出**那一份（全盘只有一个非 worktree 的 `host/serial-cli-bridge.js` 在 `Documents\projects\dsh-io-workbench\host\`），而工人按任务就是从**各自的检出**里跑 `node scripts/serial-cli.mjs`。所以「宿主是新代码、CLI 是老代码」不但可能，而且是这张卡合入之后的**默认状态**，直到每个检出都被更新。
- 我的拍板：**必须兼容 → 宿主同时写两处，过渡一段。** 理由：
  1. 不双写，老 CLI 的错误答案不是「失败」而是「**宿主没开，去启动它**」——它会拿着退 3 的 `prompt` 去执行 `host open`，在 owner 机器上弹第二个窗口。这正是本卡（以及上一张卡）用整张卡的篇幅在修的那件事，不能一边修一边自己造出来。
  2. 双写的代价极小：`publishDiscovery` 里再写一次到 `CLI_DISCOVERY_FILE`（`host/serial-cli-bridge.js:33` 已经算好了这个路径），两处各用同一套「别人的活文件不覆盖」判断；`removeDiscovery` 两处都比 token；`launcherEnv` 已经把 `TEMP`/`TMP` 还原成 `%LOCALAPPDATA%\Temp`（`scripts/serial-cli.mjs:358-362`），所以由 CLI 拉起来的宿主写老位置也是别的会话看得见的地方——这一环已经存在，不需要新写。
  3. 代价与风险：多一次落盘（几毫秒）；老位置可能被 TEMP 清理掉（无害，固定位置还在）；两处内容理论上会不一致，但都带 URL/token/pid，CLI 会逐候选判活，不一致只会多试一档。真正的代价是**多一个需要维护 deprecated 路径**，所以要在 README 写明这是过渡双写、以及撤除条件（例如「全仓检出都升到含固定位置的 CLI 之后」）。
- 反方向（新 CLI + 老宿主）已经保住了（§三.3d/3e/3f），这一条不用改。

### 建议

#### S1（高）残留的固定位置文件 + pid 被复用：命令行永久报「在跑」，`host open` 永不启动

- 位置：`scripts/serial-cli.mjs:178-189`（`resolveHost`：`/health` 连不上就退回「文件 + pid 存活」）＋ `host/serial-cli-bridge.js:76-92`（宿主侧却是「pid 活 **且** `/health` 认 pid」才算占用）
- 实测：造一份「pid 是一个无关活进程、url 打不通」的残留文件放进固定位置：

```text
host status   → {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:9","pid":49544}}   exit 0
status 动作   → fetch failed                                                                 exit 1
host open     → {"ok":true,"already":true,"host":{…pid:49544}}                               exit 0
替身启动器被调用次数: 0        ← 命令行彻底救不回来
（对照）同一份文件 pid 改成 999999（不存在）→ running:false、open 启动（计数 1）
```

- 这条判据不是本卡新写的（上一张卡 R4 已记录并被接受），但本卡把文件从「TEMP 里、系统/清理工具会动」搬到「`%LOCALAPPDATA%` 里、只有人手动删才会消失」，于是同一个缺陷的寿命从「一次清理之前」变成「永久」；而且现在**宿主和命令行对同一份文件得出相反结论**（宿主说了算：pid 活但 `/health` 不对 = 已死、可覆盖；命令行：pid 活 = 在跑），谁都没错，但合起来就是「人手动开一次桌面端才能恢复」。
- 建议（最便宜的修法）：`resolveHost` 读文件后比较 `mtimeMs` 与本次开机时间（`Date.now() - os.uptime()*1000`）——早于开机时间的文件**一定**不是现在这轮活着的宿主写出来的，直接判死。宿主在 `ready` 时写，这条不变量成立。这样只删掉「跨重启的残留」这一整类，不碰上一张卡「宁可假活」的取舍。另一条并行的建议：宿主侧 `discoverySlotTaken` 已经证明「pid 活 + `/health` 不对 = 死」，可以考虑让命令行也用同一口径，但那样会把 R4 的反向风险（误判死 → 弹第二个窗口）放回来，请 owner 拍板。

#### S2（高）7 条新增用例盖不住多实例：两个 bridge 在同一个进程里，pid 天然相同

- 位置：`test/serial-cli-launcher.test.mjs:1052-1077`（活文件不覆盖/不删）、`:1079-1126`（固定位置优先）——都是同一进程内造两个 bridge；`:964`、`:995`、`:1131` 的单实例用例同理。
- 后果：两个实例的分支只测到「B 不写、B 退出不删」，**「A 退出、B 还活着、CLI 必须还能找到 B」没有用例**（B1 就是这么漏出去的）；也因为同进程同 pid，「别人的活文件」这条判断从来没被「两个不同 pid」考验过。
- 建议：至少补一条**跨进程**用例（现有测试已经有 `runCli` 子进程模式，加一个「起两个替身宿主子进程，关掉先到的那个，断言 `host status` 仍 `running:true`」即可）；再加一条崩溃残留（硬杀子进程、不 dispose、再起一个宿主，断言文件被覆盖——现在是靠「死文件（pid 不存在）」等价覆盖的，可以接受，但直接测更硬）。

#### S3（中）落盘非原子，而且重复了 `host/ssh-storage.js` 已经有的写法——实测会误删别人的文件

- 位置：`host/serial-cli-bridge.js:94-105`（`writeDiscovery`：`writeFileSync` 直接覆盖，**没有临时文件 + rename**）、`:107-118`（`removeDiscovery`：解析失败就「照删」）
- 对照仓库既有做法：`host/ssh-storage.js:141-169` 的 `write()` 就是同一件事的正确写法——`mkdir` → 写 `<path>.<id>.tmp`（mode 0600）→ `rename`（原子替换）→ `chmod`，注释还专门写了「Windows 没有 POSIX mode，靠用户目录继承 ACL」（`:163-164`）。本卡等于把这段重新写了一遍，而且**少了一步 rename**。
- 实测（S3 的风险是真的）：

```text
A 落盘后，把文件写成半截 '{"url":"http://127.0.0.1:5'（模拟另一个宿主的非原子写正在截断）
A 到点优雅退出（dispose → removeDiscovery）
A 退出后文件还在吗: false      ← 读不出 token 的「别人的文件」被 A 删掉了
```

  真实后果：某个宿主的文件正在被重写的那一瞬间，另一个宿主恰好退出，就可能把它删掉，那个活着的宿主立刻变透明（与 B1 同一个症状）。
- 建议：复用 `ssh-storage` 那套（临时文件 + rename + 0600 + chmod），并把「坏文件照删」改成「**读不出来就不动**」——反正宿主启动时 `discoverySlotTaken` 对坏文件返回 `false`，下一次启动自然会覆盖它，不需要靠退出清理来兜。

#### S4（中）POSIX 退化不是「照 `ssh-storage` 那套」，而且 POSIX 上 cli.json 与 launcher.json 分居两处

- 位置：`host/serial-cli-bridge.js:14-15`（注释：「其它平台沿用 ssh-storage 那套：`$XDG_RUNTIME_DIR`，没有就 `~/.local/state`」）、`:27-29`
- 事实：`host/ssh-storage.js:291-296` 的 `resolveSshDataDirectory` 是「`$DSH_HOME/storages/io-workbench/ssh`，没有 `DSH_HOME` 就 `~/.dsh/…`」——**没有 `XDG_RUNTIME_DIR`，也没有 `~/.local/state`，也没有把目录 chmod 0700**。所以注释与 README 的「同一套做法」不成立，是另造了一套（要求里点名「别另造一套」）。
- 同源不一致：`scripts/serial-cli.mjs:103-111` 的 `prefsFile()`（既有代码）在 Windows 用 `%LOCALAPPDATA%\dsh-serial-log\launcher.json`，在 POSIX 用 `~/.dsh-serial-log/launcher.json`；而本卡让 `cli.json` 在 POSIX 去 `$XDG_RUNTIME_DIR`/`~/.local/state`。同一张卡里两个本该同居的文件（Windows 上确实同居）在 POSIX 上分居两个目录，且 `XDG_RUNTIME_DIR` 是会话级 tmpfs（登出即消失），与「稳定位置」的语义也打架。
- 建议二选一：要么改成 `resolveSshDataDirectory()` 同族的 `$DSH_HOME/storages/io-workbench/…`；要么把 `prefsFile()` 的 POSIX 分支一起挪到同一目录（并把注释改成实话）。**这一条不影响 Windows 上的本卡验收**，但既有的「注释与事实不符」不能留。

#### S5（低）README 的 ACL 说法不准确：这台机器上「沙箱工人组」是可读 token 的

- 位置：`README.md:137`（「目录 0700、文件 0600，Windows 上由 `%LOCALAPPDATA%` 继承的用户 ACL 保证只有当前用户（以及 SYSTEM / Administrators）能读写」）
- 实测 `icacls`（固定位置目录，与 `%LOCALAPPDATA%` 父目录逐条相同 = 纯继承、没有收紧）：

```text
C:\Users\Administrator\AppData\Local\dsh-serial-log
    DESKTOP-2R8PTOK\CodexSandboxUsers:(I)(OI)(CI)(RX)      ← 沙箱工人组：能读 = 能读 token
    NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
    BUILTIN\Administrators:(I)(OI)(CI)(F)
    DESKTOP-2R8PTOK\Administrator:(I)(OI)(CI)(F)
（父目录 %LOCALAPPDATA% 是同样这 4 条 —— 说明没有打断继承）
```

- 结论：「只给当前用户」不成立（既有 SYSTEM/Administrators，还有沙箱组读权限）。这个读权限本身是**必要的**（工人 CLI 必须读得到），也是上一张卡就有的信任边界，不是本卡引入；但 README 的措辞要改成「当前用户可读写；SYSTEM/Administrators 完全控制；由 IDE 派生的工人组只读」，否则下一个人会以为 token 只在自己手里。另外开发自测记录 §2 第 2 步记录了 `CodexSandboxUsers` 这一条，README 却漏了，两处口径也不一致。

#### S6（低）测试卫生：默认位置现在是「owner 共用位置」，漏写 redirect 的用例会动真实文件

- 位置：`test/serial-cli-launcher.test.mjs:446-460`（`redirectStableLocation` 是**每个用例自己调**的，不是全局默认）
- 现实：改之前默认 `os.tmpdir()` 在测试进程里等于会话私有 temp（天然隔离）；改之后默认是 `%LOCALAPPDATA%\dsh-serial-log\cli.json`——**和 owner 正在跑的宿主是同一份**。7 条新用例都记得 redirect，但将来任何一条新用例忘写，就会去读/写 owner 的真实接头文件（`discoverySlotTaken` 的 token 比对能挡住删别人的，挡不住「测试进程崩了留一份残留」）。
- 建议：在测试入口统一默认（例如 `test/serial-cli-launcher.test.mjs` 顶部把 `LOCALAPPDATA` 指到 `os.tmpdir()` 下的固定子目录，或在 `workspace()` 里顺带设），比「每个用例记得调」可靠。
- 顺带一个观察（不是产品缺陷）：我在变异 m1（把固定位置改回 `os.tmpdir()`）时看到测试确实把接头文件写进了会话 temp——正好反证「默认位置一旦落到公共位置，测试就会写它」。

#### S7（低）`CLI_DISCOVERY_FILE` 是死导出

- 位置：`host/serial-cli-bridge.js:33`；全仓 grep 无消费者（见 B2 的核实）。
- 建议：要么删掉（`package.json` 的 `files` 里 `host` 是整目录发布，它会跟着发布但没人用），要么在注释里写清楚「只为兼容谁」——现在的「避免破坏任何外部引用」没有证据支撑，反而让后来者以为这是一条有效路径。

#### S8（中）发布失败全静默：写不进固定目录时，`ready` 照常成功、没有任何日志

- 位置：`host/serial-cli-bridge.js:441-448`（`catch {}` 什么都不留）
- 实测：在我的沙箱里（不能写 `%LOCALAPPDATA%`）起真 bridge：

```text
替身写出: onDisk = null           ← 固定位置没有文件
discoveryFile = C:\Users\Administrator\AppData\Local\dsh-serial-log\cli.json
stderr = ""                       ← 一句警告都没有
ready 正常 resolve
```

- 生产环境里 `%LOCALAPPDATA%` 通常可写，所以这不是高频问题；但「宿主起来了、接头文件没写、谁都看不出来」正是本卡要消灭的那种状态。建议 `catch` 里至少 `console.warn` 一次（带路径与 error.code），并考虑「固定位置写失败时退回老位置」——如果 B2 决定双写，这一条自然就有了。

#### S9（低）`discoverySlotTaken` 的 1 秒 `/health` 超时会把「活但忙」的宿主判死并覆盖它

- 位置：`host/serial-cli-bridge.js:48`（`DISCOVERY_HEALTH_TIMEOUT_MS = 1000`）、`:81-92`
- 语义方向与命令行**相反**：命令行「`/health` 超时 → 认为还活着」（上一张卡刻意这么定的，代价是一次退 1）；宿主「`/health` 超时 → 认为已死 → **覆盖别人的活文件**」，代价是那个宿主的 CLI 从此 401。事件循环被阻塞 1 秒以上的宿主（大量串口数据、GC、慢盘）就会踩到。
- 建议：至少把超时调到与命令行一致（1500ms）并在 README 写清这个方向的取舍；更稳的做法是「`/health` 不通但 pid 活 → 二次确认（再读一次文件、比对 mtime/token）」再决定覆盖。

---

## 三、复核记录（实跑命令与输出摘要）

环境：`node v24.15.0`；会话 `TEMP` = `C:\Users\Administrator\AppData\Local\Temp\dsh-4SAPQv`；沙箱 `workspace-write`（**不能写 `%LOCALAPPDATA%`，所以真实固定位置的 cli.json 我建不了**，权限证据用目录 ACL + 开发自测记录 §2 的 `icacls`）。替身与驱动脚本都在 `.review/`（跑完已删）；所有断言都是「真代码 + 真子进程」，不是读代码推的。

### 1. 固定位置、权限、内容形状（对应必核 1）

```text
替身宿主（真 createSerialCliBridge，默认 discoveryFile）：pid 60772
discoveryFile = …\.review\fixed-localappdata\dsh-serial-log\cli.json
onDisk = {"url":"http://127.0.0.1:51669","token":"aeec7556-…","pid":60772}     ← {url,token,pid} 逐字不变
目录内容 = ["cli.json"]                                                          ← token 没落到别处
老位置 %LOCALAPPDATA%\Temp\dsh-serial-log-cli.json 有没有被写: false            ← 宿主只写固定位置
node stat（Windows）: dir mode(0777)=666  file mode(0777)=666                    ← 0700/0600 在 Windows 上是空转
icacls 真实目录（见 S5）
硬杀后文件还在吗: true                                                          ← 崩溃残留（后面 4c 用它）
```

POSIX 0700/0600 的「真执行」证据（本机没有 POSIX：`wsl -l -v` → `Wsl/E_ACCESSDENIED`）——我拦 `fs` 记录实参：

```text
mkdir  | …\dsh-serial-log | 700 | recursive=true
chmod  | …\dsh-serial-log | 700
write  | …\dsh-serial-log\cli.json | 600
chmod  | …\dsh-serial-log\cli.json | 600
⇒ 代码确实以 0700/0600 调用；内核是否生效在本机无法验证（Windows 上 stat 是 666）。
   用例里的 0700/0600 断言写在 `if (process.platform !== 'win32')`（test:977-980），
   在 owner 这台机器上永远不执行；仓库里也没有 CI 配置（无 .github）。
```

### 2. 多实例（对应必核 2 / B1）

见 B1 的实测块（两个真子进程 A/B，`LOCALAPPDATA` 指到 scratch，CLI 不设 `DSH_SERIAL_CLI_DISCOVERY_FILE`）。关键行：B 的 `url 51810` 全程不出现在任何 CLI 输出里；A 退出后 `running:false` + 退 3 + 替身启动器计数 1，而 B 仍 `alive`。

### 3. 老宿主兼容 / 老 CLI 不兼容（对应必核 3、9）

「老宿主 / 老 CLI」用的是 `01a056a` 的 blob（`.review/baseline/`），`git hash-object` 与基线逐字相同：
`19caf9f3…`(bridge) / `26aec8eb…`(operation-result) / `74248df2…`(serial-cli.mjs) = `git rev-parse 01a056a:…` 的值。

```text
3a 新宿主（pid 16972, url 51990, 固定位置）+ 新 CLI → running:true exit 0；老位置未被写
3b 同一份固定位置 + 老 CLI → running:false exit 0；动作退出码 3（提示去开桌面端）
3d 老宿主（写 la\Temp，pid 60744 url 51992）+ 新 CLI → 固定位置（51990）照样胜出  ← 顺序生效
3e 固定位置换成死文件（pid 999999）→ 新 CLI 继续往下试，命中老宿主 60744（url 与 pid 都对上）
3f 删掉固定位置 → 老 CLI 命中老宿主（running:true）  ← 证明 3b 的失败只因固定位置
   老宿主正常退出后老位置文件被清掉（dispose 有效）
```

必核 9 的说明：任务要求「用现在跑着的宿主 pid 14068 实测一次 `status`」，**这一条做不了**——

```text
process.kill(14068,0) → THROW ESRCH（不是 EPERM，是真的退了）
GET http://127.0.0.1:54187/health → TypeError ECONNREFUSED
%LOCALAPPDATA%\Temp\dsh-serial-log-cli.json → 不存在
node scripts/serial-cli.mjs host status → {"ok":true,"host":{"running":false}}  exit 0
```

我也没有为了凑这条去启动真桌面端（卡的硬边界）。等价替代就是上面的 3d/3e/3f：老宿主由 `01a056a` 的真 bridge 代码扮演，新 CLI 认它。**结论仍是「老宿主可用」，但这是替身证据，不是 14068 的证据**，如实记录。

### 4. 清理（对应必核 4）

```text
4a A 落盘、B 后到跳过；B 正常退出 → 文件还在、token 还是 A 的        ← token 比对可靠，不误删
4b 把文件写成半截（别人的非原子写）→ A 退出后文件没了                ← 读不出 token 就照删（S3）
4c 硬杀 A（不 dispose）→ 残留 pid 60132 已不活；再起一个宿主 → 文件换成新宿主的 token/pid（56464）
   ⇒ 崩溃残留下次启动会被正确覆盖 ✅
5  残留 + pid 被一个无关活进程占用（49544）→ host status 报 running:true、动作 exit 1、
   host open already:true、启动器计数 0（详见 S1）
```

### 5. 旧文件判活（对应必核 5）

- 宿主侧：`host/serial-cli-bridge.js:81-92` 是 `pid 活` **且** `(await healthPid(url)) === pid`，两个条件都满足才算占用；pid 被复用但那个 url 没人应答 → `healthPid` 返回 null → 判死 → 覆盖。**比命令行更严，没有退回更弱的判据。**
- 命令行侧：`scripts/serial-cli.mjs:178-189` 与基线逐字一致（本卡 diff 里没有这几行），仍是「`/health` 优先、连不上退回 pid」。✅ 没有回退，但见 S1 的口径不自洽与持久化后果。

### 6. 命令行读取顺序与判活（对应必核 6）

```text
discoveryCandidates()（scripts/serial-cli.mjs:92-100）
  1 DSH_SERIAL_CLI_DISCOVERY_FILE（设了就只认它，实测：固定位置有活宿主也报 running:false）
  2 resolveStableDiscoveryFile()            ← 本卡新增的一档，位置在第 2 位
  3 os.tmpdir()   4 %LOCALAPPDATA%\Temp   5 %USERPROFILE%\AppData\Local\Temp   6 %SystemRoot%\Temp
  [...new Set()] 去重；4/5 在正常机器上同路径（实测去重后 5 条）
判活：readDiscoveryFile（stat→读→stat，126-140）→ readDiscoveries（143-150）→ resolveHost（185-189）
      → findLiveHost（198-204，逐候选、第一个活的胜出）
```

- 固定位置有死文件时继续试临时目录：✅ 3e 实测（命中老宿主）。
- 没有把固定位置写成唯一来源：✅ 4 条老候选仍在，单测（`test:85-112`）断言了顺序与去重。
- 顺序被改坏会红：我的 m4/m6（见 §三.7）都红。

### 7. 变异测试（8 组，8/8 变红；每次还原并用 sha256 校验）

| 变异 | 内容 | 结果 |
|---|---|---|
| m1 | 宿主回到写 `os.tmpdir()`（撤销固定位置） | ✅ 5 红（5 条固定位置用例） |
| m2 | 去掉「已被活宿主占用就不覆盖」 | ✅ 1 红（活文件不覆盖不删） |
| m3 | 退出时无条件删（去掉 token 比对） | ✅ 1 红（同上） |
| m4 | 命令行删掉固定位置这一档 | ✅ 3 红（候选顺序单测 + 退出清理 + 固定位置优先） |
| m5 | 判占用只看 pid、不核 `/health`（判据变弱） | ✅ 1 红（死文件直接覆盖） |
| m6 | 固定位置排到临时目录后面（顺序错） | ✅ 2 红（候选顺序单测 + 固定位置优先） |
| m7 | `dispose` 里整条去掉 `removeDiscovery`（退出清理没了） | ✅ 3 红（退出清理 + 死文件覆盖 + 活文件不删） |
| m8 | token 比对取反（只删别人的） | ✅ 3 红（三条固定位置用例） |

还原校验：`host/serial-cli-bridge.js` sha256 `3868E69F…`、`scripts/serial-cli.mjs` sha256 `5229E85D…`，8 次全部还原ok，最终 `git hash-object` 仍是 `9362f875…` / `8daf9bba…`。

**用例质量的判断**：主干（位置、不覆盖活文件、退出清理、候选顺序、只认覆盖变量）都有会变红的用例，不是装饰。两处不足：①多实例只在同进程（S2）；②「崩溃残留（硬杀）」没有直接用例，是靠「pid 不存在的死文件」等价覆盖的——可接受，但直接测更保险。还有一条轻度锁实现：`test:976` 断言固定目录里**只有** `cli.json`（`readdirSync === ['cli.json']`），一旦按 B1 方案乙改成每实例一个文件，这条会红——它是「token 不外泄」的合理断言，改成 `every(name => name.startsWith('cli'))` 之类更耐用。

### 8. 全量回归与基线（对应必核 8）

```text
当前工作树：npm test → ℹ tests 737 / pass 733 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

基线 01a056a（我把 4 个文件写成基线 blob 后跑，git hash-object 逐字校验：
2f47adfe… / 19caf9f3… / 74248df2… / 09827379…）
→ ℹ tests 730 / pass 726 / fail 4，失败名与上面逐字相同
⇒ 737 − 730 = 7 = 本卡新增用例；失败项数量与名称一致，无新增失败

node scripts/build-client.mjs → "client.js generated regions already up to date" exit 0
client.js sha256 前后都是 1806B6C8FB81BA831AC046BDE8F079C6B839CA390C12D711B1C126DCE0601550 → 无 diff
node --test --test-isolation=none test/serial-cli-launcher.test.mjs → 43 / 43（还原后又跑了一遍，仍 43/43）
```

（跑完基线与变异后，4 个文件已按评审开始时的备份逐字还原：sha256 `4DF9624A…`(README)、`3868E69F…`(bridge)、`5229E85D…`(cli)、`F535E12E…`(test)；`git hash-object` 回到 `2657a66f/9362f875/8daf9bba/914c8a16`；`git status` 只剩这 4 个 M。）

### 9. 四条铁律（对应必核 10）

| 铁律 | 结论 |
|---|---|
| 重复实现 | ❌ 两处：①`writeDiscovery` 重复了 `host/ssh-storage.js:141-169` 的「mkdir + 0600 + chmod」并漏掉 rename（S3）；②`processAlive`/`healthPid` 在 bridge（`:54-74`）和 CLI（`:156-176`）各一套，注释自认「不复用」。`resolveStableDiscoveryFile` 已经通过 import 共享了，判活同样可以（方向 CLI → host，不会倒挂） |
| 过度封装 | ✅ 4 个小函数（`publishDiscovery`/`writeDiscovery`/`removeDiscovery`/`discoverySlotTaken`）各有明确理由，没有为抽象而抽象 |
| 契约变更 | ⚠️ `{url,token,pid}` 与 `DSH_SERIAL_CLI_DISCOVERY_FILE` 语义**逐字未变**（实测内容与用例断言都对）；但「宿主不再写老位置」是行为契约变更，README 没写老 CLI 不兼容（B2）；`ready` 的语义从「监听已就绪」扩成「监听 + 接头文件已落盘」，最坏多等 1s——`index.js:82` 不 await `ready`，所以对宿主启动没有实际影响，可接受 |
| 范围外改动 | ✅ `git diff` 只有 `README.md`、`host/serial-cli-bridge.js`、`scripts/serial-cli.mjs`、`test/serial-cli-launcher.test.mjs`；diff 里没有任何 RPC/WS/stream/panel/locale/client 的改动行；`client.js` 无 diff |
| 注释只讲为什么 | ⚠️ 大部分是「为什么」（`bridge:8-16`、`:50-53`、`:76-80`、`:107`、`:437-440`、CLI `:82-91`、`:122-125`、`:152-155`、`:178-184`、`:191-197`）；偏描述的两处：`bridge:94`（「先建目录再写文件」是机制）、`bridge:64`（「它说 pid 是谁，就是谁在跑」有歧义）。属轻微 |

---

## 四、未覆盖项与剩余风险

1. **真实桌面端没有用新代码跑过**（卡的硬边界，我也没启动它）。「宿主写固定位置」是「真 `createSerialCliBridge` + 最小假 service + 真子进程」验证的，不是桌面端进程本身；插件卸载时 `ctx.effect` 是否一定调到 `dispose`（`index.js:118-121` 会调，但没有实测崩溃/强制退出路径）。
2. **必核 9 的前置条件消失了**：pid 14068 已退出，老位置文件也没了。老宿主兼容是用 `01a056a` 的 bridge 替身验的。若 owner 想保留这条原始证据，需要等下一次有真宿主在跑时补测（我会写清替代证据的边界）。
3. **POSIX 平台**：本机没有 POSIX（WSL 打不开），0700/0600 只有「调用实参」证据，没有「内核生效」证据；且用例里的 0700/0600 断言在 Windows 上被 `if (process.platform !== 'win32')` 跳过、仓库无 CI ⇒ **POSIX 这条在自动化里从未被验证过**。S4 还指出 POSIX 的目录选择与仓库既有做法不一致。
4. **`%LOCALAPPDATA%` 不可写时的行为**（S8）只在沙箱里复现过（沙箱禁止写工作区外）；生产环境不太可能，但那条路径是「完全静默」。
5. **多实例的真实触发方式**我没有真机验证（是否有单实例锁、是否同进程多窗口各加载一次插件）。B1 的结论对这几种触发方式都成立（都是「先到的占位、后到的永久沉默」），但风险等级取决于 owner 对「会不会出现两个宿主」的判断。
6. **`/health` 免 token** 是基线既有（`bridge:187-190` 返回 `{ok,pid,time}`，无 url/token/会话信息），本卡把它的信任面又用了一次：宿主用它决定「要不要覆盖」，命令行用它判活。既有剩余风险 R1（端口被别的进程复用 + 恶意应答）不变。
7. **契约没有「判活成功、动作发出之间宿主恰好退出」的退出码**，此窗口仍是退 1（上一张卡 R2），本卡没变。
8. **本次评审的临时改动**：`.review/` 下有备份、基线 blob、替身与驱动脚本（全部是我自己写的，不在产品代码里）；4 个交付文件全程只读，仅在两处被动过——①变异测试（8+1 次，每次立即还原并 sha256 校验）②基线回归（把 4 个文件写成 `01a056a` 的 blob，跑完按备份还原）。最终 sha256 / `git hash-object` 与评审开始时逐字一致（见 §三.8 末尾），`.review/` 与我在会话 temp 里产生的残留文件已删除，`git status` 只剩原来的 4 个 `M`。

---

## 五、给开发的修法清单（按优先级）

1. `publishDiscovery`：被占用时不放弃，`unref` 定时器补写（只在「文件不在 / pid 不活」时），`dispose` 清掉定时器；或按 pid 各写一份（B1，必修，二者择一；判据用 pid）。
2. 宿主同时写固定位置与老 `os.tmpdir()` 位置，两处都守「别人的活文件不覆盖」，`removeDiscovery` 两处都比 token；README 补「老 CLI 兼容 / 过渡双写」（B2，必修）。
3. `resolveHost` 加「文件 mtime 早于本次开机时间 → 判死」（S1，高）；顺带考虑与宿主统一判活口径。
4. 补一条跨进程多实例用例 + 一条硬杀残留用例（S2，高）。
5. `writeDiscovery` 换成 `ssh-storage` 那套临时文件 + rename；`removeDiscovery` 读不出来就不删（S3，中）。
6. POSIX 目录改成与 `resolveSshDataDirectory`/`prefsFile()` 一致，注释与 README 改成实话（S4，中）。
7. README 的 ACL 措辞按 `icacls` 实测改（S5，低）；`CLI_DISCOVERY_FILE` 要么删要么写清兼容对象（S7，低）。
8. `publishDiscovery` 的 `catch` 至少 warn 一次（S8，中）；`DISCOVERY_HEALTH_TIMEOUT_MS` 与命令行对齐并写明覆盖方向的取舍（S9，低）。
9. 测试入口统一默认把 `LOCALAPPDATA`/`XDG_RUNTIME_DIR` 指到临时目录（S6，低）；`readdirSync === ['cli.json']` 那条改成前缀断言，为将来的每实例文件留路（§三.7，低）。

---

## 第二轮复核

- 复核对象：返工后的 5 个未提交文件 —— `host/serial-cli-bridge.js`（+207/−18）、`host/ssh-storage.js`（+56/−10）、`scripts/serial-cli.mjs`（+53/−35）、`test/serial-cli-launcher.test.mjs`（+436/−23）、`README.md`（+23/−7）
- 方式：独立复跑，不采信自述。替身一律是**仓库里真实的 `createSerialCliBridge`**（真子进程，默认位置、不设覆盖变量）；「老宿主 / 老 CLI」是 `01a056a` 的 blob（`git hash-object` 与基线逐字相同：`19caf9f3…`/`26aec8eb…`/`74248df2…`）；「活但忙的宿主」是一条真实的 HTTP 服务（接受连接、延迟 1.6–3 秒或不回包），用仓库自己的 `instanceDiscoveryFile()` 写自己那份接头文件
- 环境：Windows 11 x64 · Node v24.15.0 · `workspace-write` 沙箱；会话 `TEMP` = `C:\Users\Administrator\AppData\Local\Temp\dsh-1kz2d4`
- 边界：真实桌面端 **14068 本轮开始前已退出**（`process.kill(14068,0)` → `ESRCH`）；我全程没有启动、杀掉、重启过桌面端，也没有启动任何 GUI 程序，只起了 bridge 子进程、一个本机 HTTP 服务和子进程 CLI

### 结论：仍退回（阻断 1 条）

两条上一轮的阻断（B1 多实例、B2 老 CLI）**都真闭环了**，S1（残留 + pid 复用）和 S3（非原子写 / 误删别人的文件）也闭环；46/46 绿、我的 9 组变异 7 红（另 2 组是可解释的「不可观测」）、全量与基线一致、`build-client` 无 diff。

但 S1 的实现比拍板时说的更狠，修出了一个新的、可复现的**发射循环**：

> 判活只认 `/health`（1.5 秒超时）⇒ 宿主事件循环被卡 >1.5 秒时被判「没开」⇒ `host open` 与「静默自动启动」照常走启动分支 ⇒ **每一次命令行调用都再开一个桌面端**。

上一轮拍板接受的代价是「多问一次（退 3）」；实测到的代价不是「多问一次」，而是「多开一个窗口，而且每次调用都再开一个」。这不是方向错，是**实现超出了拍板范围**，所以判阻断 **B3**，修法很小（见 B3 三条修法）。

- 阻断 **1** 条（B3：`/health` 超时被当成死，`host open` / 静默自动启动会反复再开桌面端）
- 建议 **6** 条（S11–S16，均非阻断）

### 九项复核清单逐条

| # | 清单项 | 结论 |
|---|---|---|
| 1 | B1 多实例闭环 | ✅ 两个真子进程各写各的（两份文件）；命令行连**先发布的**；先到者退出后 **173ms 一次调用**就找到第二个（不是等超时）；同进程两个实例（pid 相同）也各有各的文件。⚠️ token 前 8 位撞车（2⁻³²）时后到者仍会沉默（S11） |
| 2 | B2 双写闭环 | ✅ 两处逐字节相同（104 字节）、老 CLI 面对新宿主 `running:true` 退 0、第二实例不覆盖老位置。「老 CLI 在多实例下只看最先发布那个」——**可接受**（过渡期上限，附条件，见下） |
| 3 | S1 的代价（重点） | ❌ **阻断 B3**：慢 `/health`（≥1.6s）被当成死 → `host status` 报 `running:false`、`host open` 启动计数 1、静默偏好下动作路径也启动；连跑 3 次 → 启动 3 次（循环）。**需要「超时 ≠ 死」区分** |
| 4 | 清理安全 | ✅ token + pid 双重比对：B 退出不删 A 的两处；两实例几乎同时退出 → 目录空、老位置清；一崩一正常 → 只留崩溃那份残留、正常退出者两处清干净 |
| 5 | 原子写抽取 | ✅ `ssh-key-store` 既有 7 条用例全绿、行为逐条对齐；bridge 里没有第二份非原子写（全仓 `writeFileSync` 剩余两处与本卡无关）；依赖方向 host→host 同层、无环。⚠️ 架构文档 `docs/ARCHITECTURE.md` 在本 worktree **不存在**（基线就红），只能靠 10 条可执行规则判定，全部通过 |
| 6 | 测试质量 | ✅ 7 红 / 2 绿（原子写不可观测、pid 比对冗余——两者开发自述已承认其一，我实测确认）；新增用例以**跨进程真宿主**为主，不是锁实现 |
| 7 | 全量 | ✅ `npm test` 740/736/4 vs 基线 730/726/4（失败名逐字一致）；`build-client` 无 diff |
| 8 | 真实宿主 | ✅ 没有启动真桌面端（14068 已 `ESRCH`）；影响见「未覆盖项」第 1 条 |
| 9 | 四条铁律 | ✅ 重复实现/判活两套已消除（`isProcessAlive`/`probeHealthPid` 收在宿主侧、命令行 import）、契约字段与覆盖变量未变、范围只多一个 `ssh-storage.js`、注释基本只讲为什么。⚠️ 体量偏大（bridge 里 discovery 相关已有 6 个导出 + 8 个内部函数），建议抽模块（S15） |

### 阻断

#### B3（必修）`/health` 超时 = 死 ⇒ 活但忙的宿主被判没开，`host open` 与静默自动启动**反复**再开桌面端

- 位置：
  - `scripts/serial-cli.mjs:198-202`（`resolveHost`：`alive === null` 一律 `return null`，**没有区分「连接被拒」与「超时」**）
  - `host/serial-cli-bridge.js:93-102`（`probeHealthPid`：`catch { return null }`，同样抹平了错误种类）
  - `scripts/serial-cli.mjs:499-515`（`host open`：`liveHost()` 为 null 就直接 `launchAndWait`）
  - `scripts/serial-cli.mjs:519-533`（`ensureHost`：偏好 `askBeforeLaunch:false` 时就**静默**启动）
- 实测（真 HTTP 服务：接受连接、延迟 N 毫秒才回 `/health`；它的接头文件用的是本仓库 `instanceDiscoveryFile()`，位置与判据都和真宿主一致，唯一差别是响应慢）：

```text
timeouts: CLI HEALTH_TIMEOUT_MS=1500, host DISCOVERY_HEALTH_TIMEOUT_MS=1500

A-normal-0ms   host status → running:true   (168ms)    host open → already:true, 启动器 0
B-800ms        host status → running:true   (940ms)    host open → already:true, 启动器 0
C-1400ms       host status → running:true   (1573ms)   host open → already:true, 启动器 0
D-1600ms       host status → running:false  (1688ms)   host open → launched-失败(timeout), 启动器 **1**
               动作路径（偏好=静默自动启动）→ 启动器 **1**（没有问人）
E-3000ms       host status → running:false  (1710ms)   host open → 启动器 **1**；动作路径 → 启动器 **1**
F-永不回包      host status → running:false  (1654ms)   host open → 启动器 **1**

发射循环（同一个活着的慢宿主，连续三次调用）：
第 1 次 host open → exit=4 启动器累计=1
第 2 次 host open → exit=4 启动器累计=2
第 3 次 host open → exit=4 启动器累计=3
再跑 host status → {"ok":true,"host":{"running":false}} (1629ms)      ← 宿主一直在服务
```

- 边界位置就在 1.5 秒：1400ms 判活、1600ms 判死。判据本身没错（`/health` 不回 = 拿不到证据），错的是**拿不到证据就下「没开」的结论并去启动**。
- 为什么这不是「多问一次」：`host open` 是 Agent 明确的动作，它会照常启动；`ensureHost` 在 `askBeforeLaunch:false` 时**不问人**。所以实际后果是「多开一个桌面端，而且宿主一直慢就一直开」。慢宿主还排在最前（先发布优先），所以每次调用都会重新卡在它身上，循环不会自愈。
- 触发条件在现实里不稀奇：CPU 打满（本机同时在跑 `npm test` / 构建）、单进程里别的插件做同步大活、长时间 GC、杀毒扫描卡住 IO、休眠唤醒后的瞬间——都会让一个纯 JSON 的 `/health` 超过 1.5 秒。
- 修法（三条任选，成本都在 10–20 行）：
  1. **三态判活（推荐）**：`probeHealthPid` 返回 `{state:'alive'|'dead'|'unknown'}`——`TimeoutError`/`AbortError` → `unknown`，其余（`ECONNREFUSED` 等）→ `dead`。`resolveHost` 对 `unknown` 回退「pid 还活着就算活着」（只回退超时这一种），对 `dead` 仍然判死。实测这两种错误**可区分**：

```text
CLOSED-HIGH-PORT(65117)  → name=TypeError        cause.code=ECONNREFUSED
CLOSED-PORT-9            → name=TypeError        cause.message='bad port'
TURTLE(不回包,1.5s 超时)  → name=TimeoutError     message='The operation was aborted due to timeout'
```

  2. **只拦启动**：判活保持现在的严格口径（`/health` 不回就当没开，供动作退 3 用），但**启动决策**额外加一条：所有候选里「pid 活着但探测超时」的占多数时，不启动、退 3（附 `error:"host-unresponsive"`）。这样拍板时的「多问一次」就名副其实。
  3. 最小改动版：启动前再打一次 `/health`，把超时放宽到 5 秒（`host open` 本来就 `--wait 60`，多等 3.5 秒无所谓），超时仍失败才启动。
- 我**不建议**退回「文件 + pid 存活」的全量兜底（那会把上一轮的 S1 永久瞎掉带回来）；上面三条都保留了 S1 的修复：残留 + pid 复用走的是 `ECONNREFUSED`，仍然是「死」。
- 测试要补：一条「慢 `/health`（>超时）时 `host open` 不启动、动作退 3」的用例。现有 46 条里没有任何一条覆盖超时态（x3 变异能红是因为它改的是「连不上也当活」的**所有**失败，包括连接被拒）。

### 上一轮两条阻断的闭环证据

#### B1（多实例）—— ✅ 闭环

两个真子进程（各用真 `createSerialCliBridge`，默认位置；固定目录/临时目录都指到评审 scratch）：

```text
A: pid 43532 url :60967 token 9b5b0ad6…   固定目录: cli-43532-9b5b0ad6.json   老位置: A 的
B: pid 17924 url :60968 token 72a5243e…   固定目录: cli-17924-72a5243e.json + A 的那份
老位置 token 仍是 A 的（B 不覆盖别人的活文件）: true
host status（两个都活着）→ running:true url :60967 pid 43532（A，mtime 更早）(190ms)
A 正常退出 → 它那份 + 老位置都被清；目录只剩 cli-17924-72a5243e.json
host status → running:true url :60968 pid 17924（B）(173ms)   ← 一次调用，没有等待/轮询
status 动作 → {"ok":true,"action":"status","sessions":[]} exit 0（261ms）
再叠一个崩溃残留（硬杀 C）→ 目录两份，CLI 161ms 内跳过死的那份、仍命中 B
```

同一进程两个插件实例（pid 相同、token 不同）：

```text
两个文件名: cli-64372-6f1c2d3e.json / cli-64372-9a0b1c2d.json   → 两份都在、命令行取先发布的
两个都退出后目录: []   老位置: false                            ← 各自清各自那份
```

开发选方案乙的理由成立：方案甲（定时器补写）确实解决不了「同进程两实例 pid 相同」——那种情况 `discoverySlotTaken` 会因为 `/health` 回的 pid 相同而永远判「占用」。我按这条路径实测过同进程两实例，方案乙通过。

token 前 8 位撞车（S11）：

```text
tokenA deadbeef-1111-… / tokenB deadbeef-2222-…  → 文件名都是 cli-64372-deadbeef.json
先到者落盘；B 也活着在服务，但 B 没有自己的文件
A 退出后 → 文件没了、B 还在跑 → host status: {"ok":true,"host":{"running":false}}
```

概率 2⁻³²（一对实例），后果与 B1 原症状相同。见建议 S11。

#### B2（老 CLI 双写）—— ✅ 闭环；「老 CLI 多实例只看先发布者」= 可接受（附条件）

```text
新宿主（真 bridge，默认位置）: 主 cli-60764-4d929aff.json / 老位置 dsh-serial-log-cli.json
两处字节完全相同: true   长度 104   内容 {"url":…,"token":…,"pid":…}（字段与语义未变）
新 CLI → running:true exit 0
老 CLI（01a056a）→ running:true exit 0        ← 上一轮这里是 running:false + 退 3
老 CLI status 动作 → {"ok":true,"action":"status","sessions":[]} exit 0
第二实例 B 起：老位置 token 仍是 A 的（pid 60764 ≠ 61144）→ 不占别人位置
A 退出后：老位置 false，目录剩 B 的那份
   新 CLI → running:true url :61386 pid 61144  ✅
   老 CLI → {"ok":true,"host":{"running":false}}  ← 老 CLI 没有目录扫描能力
老宿主（01a056a 的 bridge 写 os.tmpdir()）+ 新 CLI → running:true           ✅（仍兼容）
```

- **取舍判定：可接受，但要补一句 README。** 理由：(a) 老 CLI 是过渡期产物，撤除条件已写清（全仓检出升级后删掉双写）；(b) 失败模式是「报没开 + 问 owner」，不破坏数据；(c) 它需要三个条件叠加（老 CLI + 多实例 + 先到者先退），且新 CLI 不存在这个问题。
- 但有一条**代价开发没写**：这个状态下老 CLI 若执行 `host open`（或 Agent 按退 3 的提示去启动），会**再开一个实例**——与本卡目的相冲。建议 README 的「老 CLI 多实例」那段补一句：「过渡期请优先用新 CLI；老 CLI 报没开时不要据此再启动」。若 owner 认为过渡期会很长，那就值得做「退出时交接老位置」（dispose 时扫同目录兄弟文件，挑一个活着的把 payload 抄进老位置再退出），约 20 行，但要付一次退出期的 `/health` 探测（会拖慢卸载）。
- 顺带：`resolveDiscoveryTargets` 让 `DSH_SERIAL_CLI_DISCOVERY_FILE` 除了「只认它」还变成「只写它」（不再写老位置）。语义合理（测试隔离、高级用户别去别处找），但 README 只写了「只认它」，没写「只写它」——生产上有人靠覆盖变量指路时，会顺带丢掉老 CLI 兼容。见 S12。

#### S1（残留 + pid 复用）—— ✅ 闭环（代价见 B3）

```text
残留文件（合法实例名）+ pid 是一个无关的活进程 + url 打不通：
  host status → {"ok":true,"host":{"running":false}}   exit 0
  status 动作 → {"ok":false,"error":"host-not-running"} exit 3
  host open   → 走启动分支（替身启动器计数 1）          ← 上一轮是 already:true、计数 0
（对照）同一份文件、pid 不存在 → 同样判死
```

#### S3（原子写复用 / 坏文件不删）—— ✅ 闭环

- `writeFileAtomically` 从 `JsonFileDocumentStore.write` 抽出来，`host/ssh-storage.js:88-117` / `:195-206`（`JsonFileDocumentStore.write`）的行为逐条对齐：`mkdir(recursive)` → `writeFile(<path>.<id>.tmp, 0600)` → `rename` → `chmod(0600)`（chmod 失败吞掉，注释保留「Windows 靠 ACL」）。`ssh-key-store` 的 7 条既有用例全绿。
- bridge 侧：`publishTo` 只用 `writeFileAtomically`（`host/serial-cli-bridge.js:126-138`）；全仓 `writeFileSync` 只剩 `host/ssh-askpass.js` 与 `host/ssh-command-guard.js`（与本卡无关）。目录里落盘后没有 `.tmp` 残留（`listDir` 只有 `cli-*.json`）；CLI 的文件名过滤器 `^cli-\d+-[0-9a-z]+\.json$` 天然排除 `.tmp`。
- 坏文件不删：实测变异 x7b（读不出来也删）→ 1 红，守它的是用例「读不出来的坏文件不删」。
- 依赖方向：`host/serial-cli-bridge.js → host/ssh-storage.js` 是同层 import，`ssh-storage` 只 import Node 内置模块（无环）；架构测试 10 条可执行规则全绿（唯一失败项 `docs/ARCHITECTURE.md` 缺失是基线就有的）。**注意**：这个 worktree 里 `docs/` 只有两张 PNG，`ARCHITECTURE.md` 不存在，所以「符合 ARCHITECTURE.md」只能按规则测试判定，不能按文档判定。语义上把这把通用原语放在「SSH 存储」模块里，让串口桥依赖 SSH 模块，略别扭——见 S14。

### 测试质量（我的 9 组变异）

| 变异 | 内容 | 结果 |
|---|---|---|
| x1 | 每实例一份 → 改回「每个 pid 一份」（去掉 token 前缀） | ✅ 3 红（实例命名单测、同进程两实例、跨进程多实例） |
| x2 | 去掉过渡双写（不写老位置） | ✅ 5 红（双写一致、退出两处清、死文件覆盖、别人活文件、跨进程多实例） |
| x3 | 判活退回「`/health` 连不上就算活」 | ✅ 5 红（`resolveHost` 单测、F1、跨候选启动、旧文件不算成功、残留+pid 复用） |
| x4 | 退出清理去掉 token + pid 比对 | ✅ 1 红（别人的活文件不覆盖也不删） |
| x5 | 原子写换回直接 `writeFileSync` | ❌ **0 红**（与开发自述一致：行为等价、不可观测） |
| x6 | 多实例顺序反过来（后到者优先） | ✅ 2 红（同进程两实例、跨进程多实例） |
| x7b | 坏文件照删（读不出来也删） | ✅ 1 红（坏文件不删） |
| x8 | 退出清理只比 token、不比 pid | ❌ **0 红**（pid 比对在当前用例下不可观测） |
| x9 | 显式覆盖/测试路径也双写（隔离被破坏） | ✅ 2 红（残留+pid 复用、设了就只写/只读它） |

7 红 / 2 绿，两次还原都校验了 sha256（与变异前一致）。结论：
- 主干行为都有会红的用例守着，**新增用例不是装饰**；跨进程多实例那条（`test:1224`）是真子进程 + 真文件 + 真 `waitForExit`，质量好。
- x5 绿是**真实缺口**（原子性没有用例）：可以补一条「注入 `fs` 桩，断言 `rename` 之前目标文件仍是旧内容 / `rename` 之后才变」的用例，或者直接断言「写的过程中目录里出现过 `.tmp`、结束后没有」。现在原子性只靠「复用了被 ssh-storage 用例覆盖的同一份实现」间接保证——可接受，但要知道它没有被直接守。
- x8 绿说明 `parsed.pid !== process.pid` 这半句是**防御性冗余**（token 已经唯一），无害，但别把它当作「有用例守着的契约」。
- 轻度锁实现的一条：`test:976` 附近断言「固定目录里只有本实例那一份」，用的是精确文件名比较，属行为契约（每实例一份），可接受。

### 全量回归与 build-client

```text
当前工作树：npm test → ℹ tests 740 / pass 736 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

基线 01a056a（把 5 个文件写成基线 blob 后跑，git hash-object 逐字校验：
2f47adfe…/19caf9f3…/6ee4d156…/74248df2…/09827379…）
→ ℹ tests 730 / pass 726 / fail 4，失败名与上面逐字相同
⇒ 740 − 730 = 10 = 本卡两轮新增用例；失败项数量与名称一致

node --test --test-isolation=none test/serial-cli-launcher.test.mjs → 46 / 46
node --test --test-isolation=none test/ssh-key-store.test.mjs → 7 / 7
node scripts/build-client.mjs → "client.js generated regions already up to date" exit 0
client.js sha256 前后都是 1806B6C8FB81BA831AC046BDE8F079C6B839CA390C12D711B1C126DCE0601550 → 无 diff
```

### 四条铁律

| 铁律 | 结论 |
|---|---|
| 重复实现 | ✅ 上一轮指出的「判活两套」已消除：`isProcessAlive`/`probeHealthPid` 收在宿主侧并由命令行 import，`writeFileAtomically` 只有一份。剩下的重复只有 `readDiscoveryFile`（读一份、带 stat 一致性）与宿主侧 `discoverySlotTaken` 的读取（判占用）——两者目的不同，可接受 |
| 过度封装 | ⚠️ 可接受但到上限：bridge 里 discovery 相关已有 `resolveStableDiscoveryDirectory`/`instanceDiscoveryFileName`/`isInstanceDiscoveryFileName`/`instanceDiscoveryFile`/`resolveLegacyDiscoveryFile`/`isProcessAlive`/`probeHealthPid` 7 个导出 + `discoverySlotTaken`/`publishTo`/`removeOwnDiscovery`/`resolveDiscoveryTargets`/`publishDiscovery` 5 个内部函数（+207 行），三处改动（每实例一份 + 过渡双写 + 原子写）叠在一起让这个 HTTP 代理模块承担了两种职责。见 S15 |
| 契约变更 | ✅ `{url,token,pid}` 逐字未变（实测两处文件内容与 `deepEqual` 断言都对）；`DSH_SERIAL_CLI_DISCOVERY_FILE` 的「只认它」语义保留，「只写它」是新增语义（README 未写，S12）；删掉了 `CLI_DISCOVERY_FILE` 导出（仓库内零消费者，但它是 `package.json` `files` 里 `host` 目录的公开导出——属公开面收缩，记一笔） |
| 范围外改动 | ✅ 只有 5 个文件；`ssh-storage.js` 的改动是 S3 直接要求，且只做「抽函数 + 改调用点」，无其它行为变化；`/health`、RPC、WS、stream、面板、locale、`client.js` 一行未改（`git diff` 里没有这些符号） |
| 注释只讲为什么 | ✅ 明显好于上一轮：`instanceDiscoveryFileName` 讲清「为什么带 token 前缀（同进程同 pid）」、`publishTo` 讲清「为什么失败要 warn」、`removeOwnDiscovery` 讲清「为什么不删半截文件」、bridge 头注释还纠正了上一轮我指出的「沿用 ssh-storage」事实错误。少量描述性（`writeFileAtomically` 的 op 列表）可接受 |

### 建议（第二轮新增）

#### S11（低）同进程 token 前 8 位撞车（2⁻³²）会让第二个实例又沉默

- 位置：`host/serial-cli-bridge.js:39-42`（`instanceDiscoveryFileName` 取 token 前 8 位）
- 实测：`deadbeef-1111-…` 与 `deadbeef-2222-…` → 同名 `cli-<pid>-deadbeef.json`，先到者落盘；先到者退出后，后到者（还活着）没有文件，`host status` 报 `running:false`。
- 建议：取 12 位（48 位熵），或加 `process.pid` 内的实例序号。成本一行；不改也不会在真实环境触发（一对实例 2.3e-10），但既然名字就是身份，多 4 个字符是最便宜的保险。

#### S12（低）README 没写「设了 `DSH_SERIAL_CLI_DISCOVERY_FILE` 就只写它」

- 位置：`README.md:154`（候选位置表只说「只认它」）；实现见 `host/serial-cli-bridge.js:164-177`（`isolated` 时 `legacy = null`）
- 后果：生产上给 CLI/宿主设了覆盖变量的人，会连带失去老 CLI 兼容（不再写老位置）。语义本身是对的（测试隔离必需），但要让读 README 的人知道。

#### S13（低）崩溃残留不 GC：目录会随崩溃增长，CLI 每次要先扫一遍

- 位置：`scripts/serial-cli.mjs:89-109`（每次都 `readdirSync` + 每份 `statSync` + 逐份 `/health`）
- 实测：残留（+ 活宿主）不影响正确性（161ms 内跳过死的那份）；但如果某个残留的 url 落在「接受连接但不回包」的端口上，每次判活会多等 1.5 秒/每份。开发已把「不删别人的文件」按字面执行（符合上一轮要求），建议下一张卡做一次 GC：只删「pid 已死 **且** `/health` 对不上」且文件名合法的，或者给目录条目数加个上限。
- 附带：`dispose` 不清理残留，也不做「交接」；见 B2 里的可选项。

#### S14（低）`writeFileAtomically` 放在 `host/ssh-storage.js`，串口桥因此依赖 SSH 存储模块

- 位置：`host/ssh-storage.js:88-117`、`host/serial-cli-bridge.js:7`
- 同层、无环、架构测试不反对（`ssh-storage` 只 import Node 内置模块），所以不算违规；但语义上「原子写一个文件」是通用原语，塞在 SSH 存储里让 `serial-cli-bridge → ssh-storage` 这条依赖看起来像是「串口功能依赖 SSH 功能」。建议将来抽到 `host/atomic-file.js`（两处 import 各改一行），或至少在 `host/ssh-storage.js` 的导出注释里写明「这是通用原语，不专属 SSH」。

#### S15（低）把 discovery 那一摊从 bridge 里抽出来

- 现状：`host/serial-cli-bridge.js` +207 行，其中 discovery 相关 7 个导出 + 5 个内部函数；命令行从 bridge import 了 3 个（`isInstanceDiscoveryFileName`/`probeHealthPid`/`resolveStableDiscoveryDirectory`），意思是「CLI 为了拿接头文件规则，得 import 整个 HTTP 桥」。上一轮它们共享的是 `stripAnsi`，还说得过去；现在共享的是文件协议，更像一个独立模块。
- 建议：`host/cli-discovery.js` 承载「目录/命名/双写目标/原子落盘/清理/判活原语」，bridge 与 CLI 都从它 import。收益是可测性（现在 discovery 的单元测试靠 `createSerialCliBridge` 间接跑）与职责单一；代价是一次搬家 + 8 处 import 调整。不急，但三处改动已经把它们挤在一起了。

#### S16（低）`/health` 判活的测试没有「超时」分支

- 现状：46 条里覆盖了「连不上 → 死」「pid 死但端点活 → 活」，没有「端点活着但超时」。
- 建议：随 B3 的修法一起补两条（超时 → 判活结果是什么、启动决策是什么）。这条与 B3 是同一件事，列在这里只是提醒测试面。

### 未覆盖项与剩余风险（第二轮）

1. **真实桌面端仍未用新代码跑过**（硬边界）：真宿主 14068 本轮开始前已退出（`ESRCH`），我全程只起 bridge 子进程 / 本机 HTTP 服务 / 子进程 CLI。`index.js:82` 的构造方式未变（`createSerialCliBridge({ service, flashTool, resolveCallerScope })`），所以「默认位置 + 双写」在产品里会生效，但「插件卸载时 `dispose` 一定被调用」（`index.js:118-121`）与崩溃路径仍无实测。
2. **B3 的触发概率**只能给方向估计：需要宿主事件循环被卡 >1.5 秒。我没有在真桌面端上测过它的实际阻塞上限（那需要真宿主，卡的边界不允许）。
3. **老 CLI 的多实例上限**（B2 取舍）与 **残留累积**（S13）都是已知、已写进 README 的代价。
4. **POSIX**：本机无 POSIX（WSL `E_ACCESSDENIED`），0700/0600 与目录选择仍只有「调用实参」证据、没有内核证据；用例里的模式断言在 Windows 上被跳过，仓库无 CI。S4 的「POSIX 目录与 launcher.json 分居」仍按契约冻结不改（开发只改了注释，我接受这个处理，但分歧仍在）。
5. **`docs/ARCHITECTURE.md` 不存在**（基线就红）：架构一致性只能靠 10 条可执行规则判定，「L1 之间 import」这条文档约束无法逐字核对。
6. **同一进程两个插件实例时 `host open` 的等待判据**：开发在自测 §9.6 记录「两份新文件都会被看到」；我没有单独构造这条（同进程起两个再跑 `host open`），但 `isNewDiscovery` 按「与启动前每一份都不同」判定，逻辑上成立。
7. **X1 未验证的变体**：宿主在 `publishDiscovery` 里「主位置写成功、老位置写失败」时不会回滚（单侧存在）。CLI 逐候选判活，不会因此误判；只是老 CLI 可能看不到。属可接受。
8. **本次评审的临时改动**：`.review2/` 下是我自己的驱动/替身/基线 blob/日志；5 个交付文件全程只读，被动过的两处——① 9 组变异（每次立即用原始 buffer 还原并校验 sha256）② 基线回归（把 5 个文件写成 `01a056a` 的 blob，跑完按备份还原）。最终校验见下，`.review2/` 已删。

### 临时改动与还原（第二轮）

```text
交付文件（评审期间只读；跑完还原后逐字一致）
README.md                          sha256 267BA49990E00EA33F2BBE9972FB240B50D6FDAA05F77FC05FCF518481949775  git hash-object eee63129e26c86c3322ed8772b34d027f29d1379
host/serial-cli-bridge.js          sha256 921329579EC5DFBA2397B3CF8E6BD6FA5AC4A7E12566E2B5B99D2C5994B9F02A  git hash-object ab71fc970e67d55334640799b23ca938bc2ec3da
host/ssh-storage.js                sha256 BD15944192A0A1148C0CED8A52F6287D259E7055A224786276E609E5CB18EBB8  git hash-object cd6e20631cac2dd09ca2f1617ae9407959e770aa
scripts/serial-cli.mjs             sha256 65035BB72DDF65533EB323498A5D9BBDBAEAB85701FEF0DE28BD8F78E0AED58A  git hash-object 6c5d3ce489aba2a2d20a7e81b6615e9c48a6a5d2
test/serial-cli-launcher.test.mjs  sha256 D484BC5D87DF940EDA8B01D2E23690D0D3E7218A46AE7EC14A91FCD30EC875CA  git hash-object bed1dc1f75a912c5d397c0343b41759047009cff

变异 9 组全部用原始 buffer 还原，两次汇总校验 sha256 与上面一致（bridge=92132957…/cli=65035BB7…）；
基线回归用 01a056a 的 blob 覆盖 5 个文件（hash-object 逐字比对），跑完按备份还原，最终值同上；
git status 仍是评审开始时的 5 个 M；`%LOCALAPPDATA%\dsh-serial-log` 与临时目录里的评审 scratch 已清空。
```

---

## 第三轮定点确认

- 范围：只核四件 —— ①发射循环是否真堵住 ②真死是否仍能启动 ③`unknown` 归类是否站得住 ④没带回退（全量/构建/上一轮三条已闭环行为各抽一个场景）
- 方式：独立复跑。替身仍是仓库里真实的 `createSerialCliBridge`（真子进程）＋一条真实的本机 HTTP 服务（延迟 3 秒才回、或永不回包、或回 200 非 JSON 等），接头文件用仓库自己的 `instanceDiscoveryFile()` 写；「老宿主 / 老 CLI」是 `01a056a` 的 blob（`git hash-object` 与基线逐字相同）
- 环境：Windows 11 x64 · Node v24.15.0 · `workspace-write`；会话 `TEMP` = `C:\Users\Administrator\AppData\Local\Temp\dsh-1kz2d4`
- 边界：真实桌面端 14068 仍是 `ESRCH`（未运行）；全程只起 bridge 子进程 / 本机 HTTP 服务 / 子进程 CLI，没有启动、杀掉、重启任何桌面端

### 结论：四项闭环（通过本轮定点确认）

| # | 清单项 | 结论 | 关键证据 |
|---|---|---|---|
| 1 | 发射循环堵住 | ✅ **闭环** | 慢 `/health`（3000ms、永不回包）下连跑三次 `host open`：全部 `already:true`、启动器计数 **0/0/0**；`host status` 均 `running:true`（1636ms / 1652ms）；`askBeforeLaunch:false` 的动作路径计数也是 **0** |
| 2 | 真死仍能启动 | ✅ **闭环** | 真 `ECONNREFUSED` 端口：pid 活着（模拟复用）与 pid=999999 两种，`probeHostHealth` 均 `{state:'dead'}`，`host status` 均 `running:false`（176ms / 139ms，不再等 1.5 秒），`host open` **启动 1 次**、静默路径也 **1 次** |
| 3 | `unknown` 归类 | ✅ **可接受**（不改方向），附 2 条取证收紧建议 | 见下：最坏死锁需要「pid 被复用」×「那个端口上有 200-非JSON / 永不回包的服务」两个窄条件同时成立；把认不出的错误改判 dead 会重开 B3 的发射循环，代价更重。实测最坏组合确会 `running:true` + `already:true` + 永不启动 |
| 4 | 没带回退 | ✅ **闭环** | `npm test` 742/738/4 vs 基线 730/726/4（失败名逐字一致）；launcher 48/48；`build-client` 无 diff；B1/B2/S1 三条抽查全部照旧成立（含老宿主仍被认出） |

### 1. 发射循环真堵住（清单 1）

真 HTTP 服务用仓库的 `instanceDiscoveryFile()` 写自己那份接头文件（pid 就是它自己，活着），唯一差别是 `/health` 慢：

```text
== delay-3000（3 秒后才回，超过命令行 1.5 秒判活超时）==
  host open #1: exit=0 already=true launched=undefined 启动器计数(本轮)=0
  host open #2: exit=0 already=true launched=undefined 启动器计数(本轮)=0
  host open #3: exit=0 already=true launched=undefined 启动器计数(本轮)=0
  host status: 0 {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:49173","pid":49820}} (1636ms)
  静默偏好下的动作 status: 启动器计数= 0

== never（永不回包）==
  host open #1/#2/#3: 全部 already=true，启动器计数 0/0/0
  host status: 0 {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:49191","pid":8880}} (1652ms)
  静默偏好下的动作 status: 启动器计数= 0
```

返工前我在同一台机器上测到的是 `1→2→3`，现在恒 0；`host status` 耗时可预期的 ~1.5 秒（超时后走 pid 旁证），与开发自述一致。用例侧也有对应的锁：`test:1232`（慢 `/health` → `already:true` + `launcherRuns===0` + 静默路径同样 0）、`test:1275`（永不回包 → pid 活按在跑、pid 不在按死）。两条我都读过，断言与行为一致。

### 2. 真死仍然能启动（清单 2）

```text
== A pid 活着（一个无关子进程，模拟 pid 被复用）url 是一个确定没人监听的端口 ==
  probeHostHealth 分类: {"state":"dead"}
  host status: 0 {"ok":true,"host":{"running":false}}   (176ms)
  host open:   4 (launch-failed/timeout，说明确实走了启动分支)   启动器计数: 1
  静默偏好下的动作 status: 启动器计数 1

== B pid 不存在（999999），同一个死端口 ==
  probeHostHealth 分类: {"state":"dead"}
  host status: 0 {"ok":true,"host":{"running":false}}   (139ms)
  host open:   4  启动器计数: 1
  静默偏好下的动作 status: 启动器计数 1
```

`ECONNREFUSED` 走 `dead`，不做超时回退，所以「该启动」没有被堵住；同时上一轮的 S1 也仍然成立：残留文件（合法实例名）＋ pid 是一个无关活进程 ＋ 端口没人听 → `running:false`、动作退 3、`host open` 启动一次，没有回到「永久报在跑」。

### 3. `unknown` 归类是否站得住（清单 3）

**归类实测表**（`timeoutMs=1500`）：

```text
正常 /health（200 + {ok,pid}）        → {"state":"alive","pid":…}   (30ms)
端口上有别的东西：404                 → {"state":"dead"}            (5ms)
200 JSON 但形状不对 / JSON 数组 / 缺 pid → {"state":"dead"}           (3–5ms)
坏端口（fetch 的 bad port 9）         → {"state":"dead"}            (1ms)
DNS 不存在（ENOTFOUND）              → {"state":"dead"}            (1ms)
无效 URL（http://% 或 http://␠）     → {"state":"dead"}（ERR_INVALID_URL）
接受连接但永不回包                    → {"state":"unknown"}          (1516ms)
延迟 3000ms 才回                     → {"state":"unknown"}          (1506ms)
对端接了就砍连接（undici: UND_ERR_SOCKET）→ {"state":"unknown"}        (28ms)
200 但 body 是 text/plain / text/html / 空 → {"state":"unknown"}      (3–5ms)
302 重定向                           → {"state":"unknown"}
空的 host（url 写成 `http://`）      → {"state":"unknown"}（TimeoutError，1.5s）
非 http 协议（file:/ftp:）            → {"state":"unknown"}（无 error.code）
```

**最坏死锁我复现出来了**（构造）：残留的实例文件里 `pid` 是一个无关的活进程，`url` 指到一个「接受连接但永不回包」的本机端口：

```text
host status: 0 {"ok":true,"host":{"running":true,"url":"http://127.0.0.1:49363","pid":12464}} (1664ms)
host open:   0 {"ok":true,"already":true,…}     启动器计数: 0     ← 永远不会启动
动作 status: 5 秒后被我杀掉，启动器计数 0                          ← RPC 也永远等不到
（对照）同一个 url、pid 改成 999999 → host status running:false (118ms)、host open 启动计数 1
```

**结论：可接受，不改方向。** 理由：
1. 触发条件是两个窄条件的**交集**：① 残留文件里的 pid 被一个无关活进程复用（Windows 上随开机时间增长而变常见）② 那个端口上恰好有一个「接了不回」或「回 200 但不是 JSON」的服务。少了任何一个都走不到死锁（pid 不在 → dead；端口没人听 → `ECONNREFUSED` → dead；端口上是新的宿主实例 → `/health` 回它自己的 pid → 判活并且**能干活**）。
2. 反过来把「认不出的错误」判成 dead，就等于把上一轮 B3 的发射循环重新打开（宿主越忙越容易多开窗口，我在第二轮实测到 1→2→3）。两个方向的代价不对称：unknown 的代价是「可能多报一次在跑」（最坏要人手动删一份残留文件），dead 的代价是「每次调用多开一个桌面端」。
3. 死锁只影响「命令行用不了」，不影响宿主的实际工作（面板照常），恢复手段明确（删残留文件 / 重启宿主）。

**但有两处需要收紧，都不改判活方向：**

- **M1（中）「200 但 body 不是 JSON」现在归 `unknown`，应当归 `dead`。** 这不是「认不出的错误」，而是「端口答了、答的不是我们的 `/health`」——有证据。根因：`host/serial-cli-bridge.js:104-116` 里 `await response.json()` 抛错时落进同一个 `catch`，被 `probeFailure` 当成未知错误。实测 200 text/plain、200 text/html、200 空 body、302 全是 `unknown`。修法 4 行（把 `response.ok` 之后的 `json()` 单独 try，解析失败 → `{state:'dead'}`）+ 一条用例。这条能砍掉最坏死锁里「别的服务回 200 但非 JSON」这一大类，且完全不碰超时分支。
- **M2（低）自述与实现有两处不一致，请把注释/自述写准。** 自述说「`ECONNRESET` / `ERR_INVALID_URL` → dead」，实测：① 对端接了就砍在 undici 上是 `UND_ERR_SOCKET`（不在 `DEAD_PROBE_CODES` 里）→ `unknown`；② 只有真正的非法 URL（`http://%`、`http://␠`）才是 `ERR_INVALID_URL` → dead，而空 host（`http://`）是 `TimeoutError` → `unknown`；③ `file:`/`ftp:` 等协议是「无 code」→ `unknown`。后两条只可能来自被手改坏的接头文件，不必处理；`UND_ERR_SOCKET` 是否加进 dead 由 owner 定（加了能再缩小一点死锁面，不加也符合「拿不到证据就 unknown」的保守方向）。

### 4. 没带回退（清单 4）

```text
npm test（当前工作树）→ ℹ tests 742 / pass 738 / fail 4
✖ architecture: the documented L0 list matches the real core
✖ client.js embeds an exact copy of host/esp-log.js
✖ locale metadata is complete in English and Chinese and points at the detail document
✖ docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary

npm test（基线 01a056a，5 个文件写成基线 blob，git hash-object 逐字校验）→ 730 / 726 / 4，失败名逐字相同
⇒ 742 − 730 = 12 = 本卡三轮累计新增用例（launcher 套件 36 → 48）

node --test --test-isolation=none test/serial-cli-launcher.test.mjs → 48 / 48
node scripts/build-client.mjs → "client.js generated regions already up to date" exit 0
client.js sha256 前后都是 1806B6C8FB81BA831AC046BDE8F079C6B839CA390C12D711B1C126DCE0601550 → 无 diff
```

三条上一轮已闭环的行为各抽一个场景：

```text
B1 多实例：两真子进程 → 目录 ["cli-19292-6013c4ac.json","cli-56908-857a818a.json"]
  host status（都活着）→ 命中先发布的 A（175ms）；A 退出后 → 命中 B（184ms，一次调用）
B2 双写 + 老 CLI：主/老位置逐字节相同（104 字节），
  01a056a 的 CLI → {"ok":true,"host":{"running":true,…}} exit 0；status 动作 exit 0；
  宿主退出后两处都清（目录空、老位置不存在）
S1 残留 + pid 复用：running:false（127ms）、动作退 3、host open 启动计数 1
老宿主（01a056a 的 bridge 写 os.tmpdir()）+ 新 CLI → running:true（仍兼容）
```

README 也确认补上了那条规矩（`README.md:158`「老 CLI 看不到第二个实例时会报没开，**这个『没开』不是事实：不要据此执行启动**」），并把覆盖变量的「只写它」语义写进了候选列表（`:164`）。

### 未覆盖项与剩余风险（第三轮）

1. 真实桌面端仍未用新代码跑过（硬边界，14068 已 `ESRCH`）；本轮的「慢宿主」是一条真实 HTTP 服务，不是真宿主进程。但判活只依赖 `/health` 的响应行为，与宿主内部实现无关，所以结论可迁移。
2. M1 的「200-非JSON → dead」不修的话，最坏死锁的那一分支仍在（需要 pid 复用 × 端口被非 JSON 服务占用）。我为它构造的是「turtle」；「200 非 JSON」是同一类的更常见变体。
3. `host status` 在 unknown 情形固定多等 ~1.5 秒（实测 1636/1652ms），多候选叠加时线性增长；可接受，记一笔。
4. 本轮没有重跑变异（任务限定只核四件）；三态的用例锁我已读：`test:55`（unit 三态）、`test:1232`（慢 /health）、`test:1275`（永不回包 + pid 死/活），都直接断言 `launcherRuns` 与 `running`，不是实现细节。

### 临时改动与还原（第三轮）

```text
交付文件（评审期间只读；跑完还原后逐字一致）
README.md                          sha256 DC12DBA8DC83A46B202DD8CFA31C7C7AE6FE8522762CC4CCB0223023128D7402  git hash-object c63d5984943a1879d5fdbee382d4fe2d634e6329
host/serial-cli-bridge.js          sha256 2E269952AF04D46E74FAA5A41359894D40B78FF467175A7D0AF65EED93ADC986  git hash-object 5249f292e77e203a01cfd8a1b30a4d675b952ca9
host/ssh-storage.js                sha256 BD15944192A0A1148C0CED8A52F6287D259E7055A224786276E609E5CB18EBB8  git hash-object cd6e20631cac2dd09ca2f1617ae9407959e770aa
scripts/serial-cli.mjs             sha256 EE246A74A3650783E0185D97C947B3A194DD802C997BECB7E7D22CAFC874421D  git hash-object a2d09c76e9332dd142c84bcce36bcb3cd75bdd80
test/serial-cli-launcher.test.mjs  sha256 6F49B98D5E5B85D382CCB04EC048366AFD164AE90990119DE85C7F9A336AC59E  git hash-object 3323abfe9ba6ebd208fdf0a2cdd1b42b90b98ace

唯一动过产品文件的地方是基线回归：把 5 个文件写成 01a056a 的 blob（hash-object 逐字比对），
跑完按备份还原，最终 sha256 / git hash-object 与上面一致；git status 仍是开始时的 5 个 M；
`.review3/` 与临时 scratch 目录已删除。
```
