# A 合入前终验（item 118）

**🟢 可申请 ff。** 冻结树 39da2ff992808440bd7aae5b10785ca43465c7c8，devicebar-electron 起始干净。main 开工、收尾均为 0eedd6ab3f89f24b7ca24eb07ae5abf3ad91e35f，工作区干净。c16929a 双亲依次为 137d8a6、0eedd6a，git merge-base --is-ancestor 通过。以下结论按新增失败为零的验收口径，全量仍有 3 项既有失败。本次仅提交报告及 final-* 证据，未执行 ff。

## 全量与逐名对比

Windows、Node v24.15.0，DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST。串行执行 npm.cmd test（项目脚本使用 --test-isolation=none），本轮一次完成，约 290 秒，退出 1。基线使用冻结树内 merge-verify/main-npm-test.txt 的 main 0eedd6a 原始日志，未在其他工作区重复运行。独立解析两份日志并按名称排序比对，剔除时长和失败摘要重复项。

|树|总数|通过|失败|跳过|
|---|---:|---:|---:|---:|
|main 0eedd6a|2024|2015|3|6|
|合并树 39da2ff|2028|2019|3|6|

新增失败 0，仅 main 失败 0，新增 4 项授权测试均通过。六项跳过同名，包括 Windows 的 POSIX 0600、真实 EACCES、两项真实串口和两项真实 SSH。未出现额外波动失败，真实 Electron 迁移测试本轮通过。

- test/encoding.test.mjs:156 一次性 git check-attr 报 ENAMETOOLONG。原断言分批 6/6，额外临时插桩比对展开的 36 × 80 + 42 个路径与 git ls-files -z 逐项同序，唯一输入、合并输出均 2,922，零遗漏。范围为提交本报告前的冻结树。
- test/host-composition.test.mjs:221 项目令牌以空参数调用 sessions.list，projectList.ok 为 false，期望 true。
- test/intermittent-tools.test.mjs:110 间歇串口 open 实参多出 agent、scope。三项名称、位置和失败表现与基线一致。

## 契约及行为复核

- 对 4c8b190 和 137d8a6 两个起点均逐文件替换单处文本后比较完整内容，结果相等。host/mcp-face.js:393 对 6adbf82 也只有 Sample 改为 Example。17 工具的属性、required、枚举未变，debug_control.cleanupGrantRef 仍为可选字符串，必填仅 project、action。实测 JSON UTF-8 **12,287 / 12,288 B**，余 1 B。
- test/mcp-face.test.mjs:76 仅在属性表补 cleanupGrantRef，原顺序、required、枚举及预算断言保留。expert.mjs 仅调整预期字节 12286 → 12287。MCP 30/30，原两项新增失败均通过，架构含变异 62/62，专家 2+1。SHA256.txt 的 57 个不同路径逐项核对冻结 Git 对象与工作副本均一致。
- 从 137d8a6 至冻结树，app、host、shell 只有上述描述变化。授权过滤、实时验权、台账锁、目标控制均无变更。应用和窗口自有代码未见新增 debug.* 调用，无新增工具。check 覆盖错身份、外停、读失败、锁竞争、重排、在途撤权及宽授权。red 六个变异均因目标断言失败，去掉旧授权过滤后重新发出 10 条命令。
- 临时复制 rereview3-independent.mjs，将清单基准换为 39da2ff，调整临时目录导入路径，保持场景与断言。旧版签发后新版四条非专用授权作为主授权增量均 0，混合连接零启动，撤权后清理增量 0、保留现场、清理使用 0 次，重启后可撤销并保留审计。普通 capture/all 正常恢复。

## 复跑与证据

证据目录为 deliverables/evidence/debug-preconditions。final-full.txt 保留本次全部测试结果行及关键错误，省略冗长堆栈和路径列表。final-comparison.txt 含逐名差集和逐文件核验。final-guards.txt 为守卫输出，final-check.txt、final-red.txt、final-independent.txt 为离线场景和负控。

~~~powershell
$env:DSH_REAL_SERIAL_PORT='COM_DOES_NOT_EXIST'
$d='deliverables/evidence/debug-preconditions'
node --test --test-isolation=none test/mcp-face.test.mjs
npm.cmd test
node --test test/architecture.test.mjs test/architecture-guard-mutations.test.mjs
foreach ($n in 'check','red','expert','encoding') { node "$d/$n.mjs" }
node "$d/final-verify.mjs" "$d/final-full.txt"
~~~

未改产品、测试、已有证据或其他工作区。未接真实设备、OpenOCD、串口或 SSH，未安装、打包、推送或合并。授权复核沿用受信隔离目录假设，未覆盖篡改文件、真机时序、掉电或窗口审批交互。
