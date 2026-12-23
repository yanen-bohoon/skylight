# 设备管理去重（同一 COM20 显示两条）— 自测记录

## 1. 结论

同一台串口设备（老记录只有端口、新记录带稳定 ID）现在只显示一行；迁移幂等、删除不留幽灵、
不同设备/不同端口/不同项目不误并、SSH 条目零改动。全量 `npm test` **0 失败**（1506 通过 / 5 条既有跳过）。
一个 commit，只动设备存储、其重建产物、相关测试与本记录。

## 2. 基线与工作树核对

| 项 | 值 |
| --- | --- |
| 任务要求基线 | `main` = `2dd0bb6e8791f9403b9f76e35656f904d6cd39bc` |
| 实际创建出来的 HEAD | `0331efc`（= `origin/main`，是本地 `main` 的祖先，落后 236 个提交） |
| 处理 | 工作树干净、无本地提交，开工前 `git reset --hard main` 落到任务要求的基线；`git merge-base main HEAD` = 父提交 = `2dd0bb6` |
| 父提交 | `2dd0bb6` |
| 主仓另一张卡的未提交改动 | `client-src/lib/panel-css.js`、`client-src/ui/sheets.js`、`client.js`、`test/log-viewer-ui.test.mjs` 只读参考，未修改/未提交/未恢复 |

## 3. 根因

- `client-src/model/serial-log-device-store.js` 的 `remember()` 只按 `key` 去重：key 不同就是两行。
- `serial-log-model.js#deviceKeyOf` 对串口用 `serial:${stableId || path}`：老记录只有端口 →
  `serial:COM20`；Host 报来稳定 ID 后 → `serial:USB\VID_303A…`，同一台物理设备两个 key。
- `#reusableDevices()` 只读 store，不做跨 key 归并，于是设备管理里 `COM20 / COM20` 两条一模一样。

## 4. 归并规则（窄，宁可少并不错并）

`mergeDeviceEntries(entries)`（`serial-log-device-store.js` 新增导出，纯函数）：

1. 只处理 `transport === 'serial'`、`path` 非空且相同的记录；端口是唯一可核对的事实；
2. 组内稳定 ID 恰好一种、且存在"没有稳定 ID"的记录 → 并进稳定 ID 那条（保留其 `key`/`stableId`：
   那才是能重新连上的身份）；
3. 组内出现两个及以上不同稳定 ID（可能换过芯片）→ **整组不并**，不猜；
4. 项目归属不同且都非空（`resolveProjectKey` 语义下不相等）→ 不并：并了会让另一个项目的设备列表凭空少一条；
   会话归属同样只在"相等或一侧为空"时才并；
5. 合并结果：`lastUsedAt` 取较新、`createdAt` 取最早，显示字段（`label/name/deviceLabel/projectKey/dshSessionId`）
   优先取最近一次连接看到的值，缺了回落到另一条；串口参数沿用稳定 ID 那条。

落点（选**store**而不是投影层，影响面最小）：

- `load()`：迁移一次并写回（只有真的并掉记录时才写）；已并过的存储再加载是纯读 → 幂等；
- `remember()`：运行期同样归并，否则 Host 先报"只有端口"、后报稳定 ID 时旧 key 会当场长回第二条；
- `remove()` 不变：迁移后 store 里只剩稳定 ID 那一个 key，删除即整台设备消失，无需按组删；
- `client-src/model/serial-log-model.js` **零改动**（另一张卡正在改其中的静默/间歇区域，本卡与它零冲突）。

## 5. 改动文件

| 文件 | 说明 |
| --- | --- |
| `client-src/model/serial-log-device-store.js` | +112 −8：`mergeDeviceEntries` / `mergeSerialIdentity` / `sameScopeValue`，`load()` 迁移写回，`remember()` 归并 |
| `client.js` | 由 `node scripts/build-client.mjs` 重建，只改 `model/serial-log-device-store` 这一个生成区（+112 −8） |
| `test/serial-log-device-dedupe.test.mjs` | 新增 6 条用例 |
| `deliverables/U-device-dedupe-自测记录.md` | 本记录 |

未动：`host/`、协议、错误码、`serial-log-model.js`、依赖清单、`package-lock.json`。无新增依赖。

## 6. 测试

新增 `test/serial-log-device-dedupe.test.mjs`（走真实 `SerialLogModel` 的 `snapshot.reusableDevices` 投影）：

1. 同一台设备的「端口身份」与「稳定 ID 身份」加载时并成一行，字段取较新（key/stableId/path/lastUsedAt/createdAt/baudRate/name/deviceLabel）；
2. 迁移幂等：写回一次、再加载不再写、`load()` 重复调用结果一致；本来无重复的存储零写入；
3. 运行期先端口后稳定 ID（两个方向）都只留一行，并把较新的显示字段带过去；
4. 历史里同一端口的新旧两条记录，从历史补种时也只出一行；
5. 不同端口、同端口两个不同稳定 ID、同端口但跨项目、同端口两个稳定 ID + 一条无稳定 ID 的歧义组，全部不并；SSH 条目原样保留；
6. 删除归并后的设备：存储里两种旧 key 都不存在、重开面板也不再补回来。

全量：

```
ℹ tests 1511
ℹ pass 1506
ℹ fail 0
ℹ cancelled 0
ℹ skipped 5
ℹ duration_ms 213981.6007
```

5 条跳过均为既有环境跳过：`audit: file is 0600`（POSIX 文件模式，Windows 不适用）+ 2 条 `@real-device`
+ 2 条 `@real-ssh`（没有真设备/真 SSH）。

**已知 flake 记录**：`smoke: 真 electron shell/main.mjs 开窗…` 在两次全量里一次红（45s 内没看到窗口标题）
一次绿，单跑 3/3 PASS；仓库既有交付记录（`deliverables/U-独立主机与桌面壳-交付汇总.md`、
`U40-评审报告.md`）已把 `scripts/smoke-shell.mjs` 的 ready-to-show 偶发记为已知 flake。最终一次全量为 0 失败。

## 7. 变异红证

方法：对 `client-src/model/serial-log-device-store.js` 逐条做单点替换 → 跑
`node --test --test-isolation=none test/serial-log-device-dedupe.test.mjs` → 还原（SHA256 校验源文件，
确认与变异前逐字节一致，未留脏文件）。

| 变异 | 内容 | 变红的用例 |
| --- | --- | --- |
| M1 | `load()` 不迁移（`merged = normalized`） | 1（显示一行）、2（迁移幂等）、5（不误并里的合法归并）、6（删除+重载） |
| M2 | 迁移后不写回（`if (false) this.#persist()`） | 2（迁移幂等） |
| M3 | `remember()` 不归并 | 3（运行期先端口后稳定 ID）、4（历史补种） |
| M4 | 去掉「同端口只能有一个稳定 ID」守卫（`size === 0`） | 5（歧义组被误并） |
| M5 | 去掉项目/会话归属守卫（`return true`） | 5（跨项目被误并） |
| M6 | `lastUsedAt` 不取较新（沿用稳定 ID 那条的旧值） | 3（较新一次连接的时间/字段没带过来） |

每条变异 `exit=1` 且只红上表列出的用例；还原后 6 条用例全绿。

## 8. 环境注意事项（不写进仓库）

- 本工作树的 `node_modules` 只有生产依赖（缺 jsdom/react/react-dom，`test/u36-shell-fixes.test.mjs` 会 `ERR_MODULE_NOT_FOUND`）。
  按仓库 `package-lock.json` 执行 `npm ci --ignore-scripts` 安装**已声明**依赖；`package-lock.json` 与 `package.json` 零 diff、无新增依赖。
- 本机 `node_modules/electron/dist` 带 `Mandatory Label\Low Mandatory Level`，Electron 会以
  `0x80000003`/断点直接退出（与仓库 U40 记录里"主仓目录打过 Low 完整性标签"同款）。按既有记录对本工作树
  `node_modules/electron/dist` 执行 `icacls … /setintegritylevel (OI)(CI)M` 后真开窗 PASS；这是环境修复，不涉及仓库文件。
- 全量里有真实子进程/真 Electron 冒烟用例，本机沙箱下会被 `spawn EPERM` 拦住，全量必须在放开子进程访问的条件下跑。

## 9. 边界与残留风险

- 同端口同时挂着**两个以上不同稳定 ID**（换过设备）且还有一条只有端口的旧记录时，整组不并：那台旧记录
  到底属于谁不可知，按"不猜"处理，可能留下一条旧行。这是有意的保守边界。
- 跨项目（两边 projectKey 都非空且不同）不并：设备列表按项目隔离是硬规则，并了会从某个项目的列表里消失。
- 删除后该设备若再次被真实会话/历史看到，会按现有语义重新出现（与本次修复前一致，不是本次引入）。
- `remember()` 在记录被并进另一条时返回的是传入的规范化记录（调用方 `#rememberDevice` 不使用返回值），store 里保留的是带稳定 ID 的那条。

## 10. 提交

- 分支：`device-dedupe-fix`（单 commit，不 push、不合 main）
- 父提交 / merge-base：`2dd0bb6`
- commit：本分支唯一的提交（自指 SHA 会随 amend 变化，这里不写；以分支 tip 为准）
- 提交后 `git status --porcelain` 为空；`node scripts/build-client.mjs` 再跑输出 `generated regions already up to date`（构建产物零 diff）
