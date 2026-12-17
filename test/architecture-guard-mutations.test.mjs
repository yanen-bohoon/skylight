import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACTION_PARAMS } from '../host/actions.js';
import { ACTION_LIST, EVENT_NAMES } from '../host/protocol.js';
import {
  compositionRootViolations,
  importSpecifiers,
  layerViolations,
  latestSerialSessionViolations,
  mcpHostImportViolations,
  nameTableViolations,
  protocolNameViolations,
  retiredRpcSurfaceViolations,
  shellDeviceImportViolations,
  shellHostImportViolations,
} from './architecture-guards.mjs';

/**
 * 「取最新串口会话」守卫的变异红证。
 *
 * item 42 复评留下的四条缺口各给一个必须报红的写法；复评 B1/N1/N2 再把
 * `.at(x.length - 1)`、`- 1` 空白、pop/findLast/reverse 这几类补成用例。
 * 同时钉住 `length - 1` 收紧后的边界：只有「取最后一个元素」才算，
 * `slice(0, n - 1)` 这类合法用法不许误伤。
 */
const wrapped = (body) => `class Demo {\n  run(scope) {\n${body}\n  }\n}`;
const violations = (body) => latestSerialSessionViolations(wrapped(body));

test('缺口 1：括号包一层 `(…byKind(…)).at(-1)` 也红', () => {
  const found = violations('return (this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })).at(-1);');
  assert.equal(found.length, 1, '括号不是隐身衣');
});

test('缺口 2：把 byKind 拆成两条语句也红', () => {
  const found = violations(`
    const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
    return sessions.at(-1);
  `);
  assert.equal(found.length, 1, '先赋值再取最后一条，仍是第二个「哪个串口会话」入口');
});

test('缺口 3：`.at (-1)` 带空格也红', () => {
  const found = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at (-1);');
  assert.equal(found.length, 1, '方法名和括号之间的空格不该让判据退一步');
});

test('缺口 4：`length - 1` 只在下标位置算，合法用法不误伤', () => {
  assert.equal(
    violations(`
      const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
      return sessions[sessions.length - 1];
    `).length,
    1,
    'arr[arr.length - 1] 就是取最后一个元素',
  );
  for (const body of [
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn sessions.slice(0, sessions.length - 1);',
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn sessions.length - 1;',
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn Math.min(3, sessions.length - 1);',
  ]) {
    assert.equal(violations(body).length, 0, `不是取最新会话：${body.split('\n')[1]}`);
  }
});

test('复评 B1：同语句 `.at(list.length - 1)` 必须红（收紧下标时不许连带丢掉）', () => {
  const direct = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(list.length - 1);');
  assert.equal(direct.length, 1, 'at 的参数是 length - 1，取的仍是最后一条');
  const split = violations(`
    const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
    return list.at(list.length - 1);
  `);
  assert.equal(split.length, 1, '换成变量中转也一样');
  const slice = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).slice(list.length - 1);');
  assert.equal(slice.length, 1, '单参数 slice(length - 1) 也是最后一个元素');
});

test('复评 N1：减号与数字之间可以有空白（`.at(- 1)` / `.slice(- 1)`）', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(- 1);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at( - 1 );',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).slice(- 1)[0];',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
});

test('复评 N2：pop / findLast / reverse()[0] 都是同一语义，不能漏', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).pop();',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).findLast(item => item.session);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).reverse()[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).toReversed()[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).reverse().at(0);',
    'const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn list.findLast(item => item.session);',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
  // findLastIndex 返回下标，不是"最后一条会话"，不许误伤。
  assert.equal(
    violations('const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn list.findLastIndex(item => item.session);').length,
    0,
    'findLastIndex 返回下标，不是会话对象',
  );
});

test('原本就拦得住的写法继续拦：链式、跨行、slice(-1)[0]', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).filter(item => item.session).at(-1);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })\n      .sort(byPath)\n      .slice(-1)[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })?.at?.(-1);',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
});

test('正常遍历整张列表不红：for-of、传参、按 path 查找', () => {
  for (const body of [
    'for (const { session } of this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })) { if (session) return session; }',
    'return pick(this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }));',
    'const all = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn all.filter(item => item.session);',
  ]) {
    assert.equal(violations(body).length, 0, body);
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * G1–G4 与分层表的变异红证（§2.3）。
 *
 * 每条守卫至少一个「故意违规」夹具，并且刻意换写法：别名字符串拼接、`\u`/`\x` 转义、
 * 模板插值、跨行、`createRequire` / `getBuiltinModule`、静态 `file:` URL、中间多跳的
 * 解引用。夹具与真实文件走**同一条判据**（`architecture-guards.mjs`），所以红证证明的是
 * 「守卫解码后再判」，不是「某条正则碰巧命中了夹具」。
 * ══════════════════════════════════════════════════════════════════════════════ */

const ROOT = path.resolve(import.meta.dirname, '..');
const fileUrlOf = (relativePath) => pathToFileURL(path.join(ROOT, relativePath)).href;

/* ── G1 壳隔离 ─────────────────────────────────────────────────────────────── */

test('G1 变异：壳 import 一个 host 服务就红（单/双引号、跨行多行 import 都算）', () => {
  for (const source of [
    "import { SerialLogService } from '../host/serial-service.js';",
    'import x from "../host/host-server.js";',
    "import {\n  HostAuditLog,\n} from '../host/host-audit.js';",
    "export { createHostServices } from '../host/host-server.js';",
  ]) {
    assert.equal(shellHostImportViolations(source, 'shell/main.mjs').length, 1, source);
  }
});

test('G1 变异：转义 / 模板插值 / 拼接拼出来的模块名也红（先解码再判）', () => {
  for (const source of [
    String.raw`await import('\u002e\u002e/host/serial-service.js');`,
    String.raw`await import('\x2e\x2e/host/host-server.js');`,
    'await import(`../host/${"serial"}-service.js`);',
    "await import('../host/' + 'serial-service.js');",
  ]) {
    assert.equal(shellHostImportViolations(source, 'shell/main.mjs').length, 1, source);
  }
});

test('G1 变异：静态 file: URL 绕开相对路径也红（含 new URL 包一层）', () => {
  const spec = fileUrlOf('host/serial-service.js');
  assert.equal(shellHostImportViolations(`await import('${spec}');`, 'shell/main.mjs').length, 1);
  assert.equal(shellHostImportViolations(`await import(new URL('${spec}'));`, 'shell/main.mjs').length, 1);
});

test('G1 变异：壳里拉原生设备包（require / createRequire / getBuiltinModule 换写法）也红', () => {
  for (const source of [
    "import { SerialPort } from 'serialport';",
    "const { Client } = require('ssh2');",
    "const koffi = createRequire(import.meta.url)('koffi');",
    "const serial = process.getBuiltinModule('serialport');",
    String.raw`const { Client } = require('\u0073sh2');`,
  ]) {
    assert.equal(shellDeviceImportViolations(source, 'shell/main.mjs').length, 1, source);
  }
});

test('G1 变异：壳里 import host/*transport* 也红；两张纯数据表保持绿', () => {
  assert.equal(
    shellDeviceImportViolations("import { SerialPortTransport } from '../host/serial-transport.js';", 'shell/main.mjs').length,
    1,
    '设备路径按路径里的一段判，不只认 prefix',
  );
  const green = [
    "import { ACTION_NAMES } from '../host/protocol.js';",
    "import { failure } from '../host/operation-result.js';",
    "import { SHELL_TOKENS } from './tokens.mjs';",
  ].join('\n');
  assert.deepEqual(shellHostImportViolations(green, 'shell/main.mjs'), [], '还原后必须绿');
  assert.deepEqual(shellDeviceImportViolations(green, 'shell/main.mjs'), [], '还原后必须绿');
});

/* ── G2 代理隔离 ───────────────────────────────────────────────────────────── */

test('G2 变异：代理 import 白名单之外的 host 模块就红（转义 / 模板 / file: URL 都算）', () => {
  const spec = fileUrlOf('host/host-audit.js');
  for (const source of [
    "import { HostAuditLog } from '../host/host-audit.js';",
    String.raw`await import('\u002e\u002e/host/session-registry.js');`,
    'await import(`../host/${"host"}-services.js`);',
    `await import('${spec}');`,
    "const { HostAuditLog } = createRequire(import.meta.url)('../host/host-audit.js');",
  ]) {
    assert.equal(mcpHostImportViolations(source, 'mcp/proxy.mjs').length, 1, source);
  }
});

test('G2 变异：白名单三张表绿；中间多一跳的别名解引用照样红', () => {
  const green = [
    "import { TOOLS } from '../host/mcp-face.js';",
    "import { PROTOCOL_VERSION } from '../host/protocol.js';",
    "import { failure } from '../host/operation-result.js';",
  ].join('\n');
  assert.deepEqual(mcpHostImportViolations(green, 'mcp/proxy.mjs'), [], '还原后必须绿');
  // 先 import 一个服务模块到别名上再解引用：说明符还是那个说明符，跑不掉
  assert.equal(
    mcpHostImportViolations("const audit = (await import('../host/host-audit.js')).HostAuditLog;\nexport const log = audit;", 'mcp/host-client.mjs').length,
    1,
    '二阶解引用不是隐身衣',
  );
});

/* ── G3 单一组合根 ─────────────────────────────────────────────────────────── */

test('G3 变异：别名 / 跨行 / 拼接 / 动态 import 拿到服务类也红（说得出名字就是缺口）', () => {
  for (const [source, file] of [
    // 别名解引用：先把类名搬到一个短名字上，再 new 它
    ['const Registry = SessionRegistry;\nconst r = new Registry();', 'shell/main.mjs'],
    // 跨行 + 中间多一跳：new 与类名之间隔了换行
    ['const make = () =>\n  new\n    SessionRegistry\n    ();', 'mcp/proxy.mjs'],
    // 动态 import 后解构改名
    ["const { SessionRegistry: R } = await import('../host/session-registry.js');\nnew R();", 'shell/main.mjs'],
    // 模板插值拼路径，再取属性
    ['const C = (await import(`../host/${"serial"}-service.js`)).SerialLogService;\nnew C();', 'mcp/proxy.mjs'],
    // 相邻字面量拼出类名，再方括号取属性
    ["const key = 'Session' + 'Registry';\nnew (await import('../host/session-registry.js'))[key]();", 'shell/main.mjs'],
    // require 回来直接 new
    ["const { SshConnectService } = require('../host/ssh-connect.js');\nnew SshConnectService({});", 'mcp/proxy.mjs'],
  ]) {
    assert.ok(compositionRootViolations(source, file).length > 0, source);
  }
});

test('G3 不误伤：组合根里的三处 new 与散文里提到的类名都绿', () => {
  assert.deepEqual(
    compositionRootViolations([
      'const serial = new SerialLogService({ catalog });',
      'const ssh = new SshConnectService({ profiles });',
      'const registry = new SessionRegistry();',
    ].join('\n'), 'app/services.mjs'),
    [],
    'app/ 就是组合根，这里必须绿',
  );
  // 工具描述那类散文提到类名不是「拿类的手柄」（host/session-tool.js 真实存在这样一句）
  assert.deepEqual(
    compositionRootViolations("const TOOL_DESCRIPTION = 'shares the same single SerialLogService as the panel';", 'host/session-tool.js'),
    [],
    '散文不是手柄',
  );
  // 整串就是类名才是手柄
  assert.equal(
    compositionRootViolations("const key = 'SerialLogService';\nexport const handle = module[key];", 'host/stream.js').length,
    1,
    '整串等于类名就是动态取类',
  );
});

test('G3 变异：已登记的债按构造次数比对，多一处或少一处都红', () => {
  const once = "import { SessionRegistry } from './session-registry.js';\nexport class SerialLogService {}\n#registry = new SessionRegistry();";
  assert.deepEqual(compositionRootViolations(once, 'host/serial-service.js'), [], '登记 ×1、实际 ×1 必须绿');
  const twice = `${once}\nconst rogue = new SessionRegistry();`;
  const offenders = compositionRootViolations(twice, 'host/serial-service.js');
  assert.ok(offenders.length > 0, '文件内多构造一处 = 债的次数对不上，必须红');
  assert.match(offenders.join('\n'), /×2，登记 ×1/);
  const zero = "import { SessionRegistry } from './session-registry.js';\nexport class SerialLogService {}\n";
  assert.ok(compositionRootViolations(zero, 'host/serial-service.js').length > 0, '构造点被删掉 = 该销账，必须红');
});

test('解码器边界：说明符外层多包一层括号也要剥掉', () => {
  for (const source of [
    "await import(('../host/serial-service.js'));",
    "const x = require((\"../host/serial-service.js\"));",
    "await import(new URL(('file:///srv/host/serial-service.js')));",
  ]) {
    assert.ok(
      importSpecifiers(source).some((specifier) => specifier.includes('serial-service.js')),
      `说明符没剥掉外层括号：${source}`,
    );
  }
  assert.ok(
    mcpHostImportViolations("await import(('../host/serial-service.js'));", 'mcp/proxy.mjs').length > 0,
    'G2 判据同样看到剥括号后的说明符',
  );
});

/* ── item 86 旧扁平 RPC 表面 ────────────────────────────────────────────────── */

const RETIRED_ROUTE = '/api/serialLog/session/open';
const retired = (source, { scanMethods = false } = {}) => retiredRpcSurfaceViolations(source, 'host/actions.js', { scanMethods });

test('旧路由变异：普通字面量 / \\u / \\u{} / \\x / 拼接 / 常量模板都必须红', () => {
  const cases = [
    `const RETIRED_ROUTE_PROBE = '${RETIRED_ROUTE}';`,
    // 4 位 `\uXXXX`（与下一行 `\u{…}`、再下一行 `\xXX` 各是一种写法，不能重复普通字面量）。
    String.raw`const RETIRED_ROUTE_PROBE = '/api/serialL\u006fg/session/open';`,
    String.raw`const RETIRED_ROUTE_PROBE = '/api/serialL\u{006f}g/session/open';`,
    String.raw`const RETIRED_ROUTE_PROBE = '/api/serialL\x6fg/session/open';`,
    "const RETIRED_ROUTE_PROBE = '/api/' + 'serialLog/session/open';",
    'const RETIRED_ROUTE_PROBE = `/api/serial${"Log"}/session/open`;',
  ];
  for (const source of cases) {
    assert.equal(retired(source).length, 1, source);
  }
});

test('旧路由变异：createRequire 的嵌套括号与转义标识符也红', () => {
  for (const source of [
    "const load = createRequire(import.meta.url)('../host/rpc.js');",
    "const load = createRequire(new URL('.', import.meta.url))('../host/rpc.js');",
    // 转义标识符：`cre\u0061teRequire(...)` 与普通写法是同一个调用。
    String.raw`const load = cre\u0061teRequire(new URL('.', import.meta.url))('../host/rpc.js');`,
    String.raw`const load = require('../host/rpc.js');`,
    "const load = createRequire(import.meta.url)('../host/' + 'rpc.js');",
    "const spec = '../host/rpc.js';",
    "const spec = '../host/serial-cli-bridge.js';",
  ]) {
    assert.ok(retired(source).length > 0, source);
  }
});

test('旧路由变异：直接 import / 动态 import + 转义标识符也红；正常文件绿', () => {
  assert.ok(retired("import { SERIAL_LOG_ROUTES } from '../host/rpc.js';").length > 0);
  assert.ok(retired("await import('../host/rpc.js');").length > 0);
  assert.ok(retired(String.raw`await \u0069mport('../host/rpc.js');`).length > 0);
  const green = [
    "import { ACTION_NAMES } from '../host/protocol.js';",
    "const method = 'sessions.list';",
    "const stream = '/serialLog/stream';",
    "const code = 'serialLog/stream-error';",
  ].join('\n');
  assert.deepEqual(retired(green), [], '正常动作名、流路径与错误码不是旧路由');
});

test('旧方法方言变异：26 个端点名整串命中才红，错误码不误伤', () => {
  for (const method of [
    'serialLog/session/list',
    'serialLog/session/current',
    'serialLog/session/open',
    'serialLog/session/close',
    'serialLog/session/write',
    'serialLog/ssh/terminal/open',
    'serialLog/ssh/terminal/input',
    'serialLog/ssh/terminal/resize',
    'serialLog/ssh/terminal/active',
    'serialLog/ssh/terminal/archive',
    'serialLog/ssh/terminal/archive-now',
    'serialLog/ssh/guard/get',
    'serialLog/ssh/guard/set',
    'serialLog/ssh/profiles/list',
    'serialLog/ssh/profiles/create',
    'serialLog/ssh/profiles/update',
    'serialLog/ssh/profiles/repair',
    'serialLog/ssh/profiles/rotate',
    'serialLog/ssh/profiles/delete',
    'serialLog/ssh/profiles/audit',
    'serialLog/ssh/host-key/changes',
    'serialLog/logs/sessions',
    'serialLog/logs/prune',
    'serialLog/logs/read',
    'serialLog/logs/settings',
    'serialLog/ports/list',
  ]) {
    assert.equal(retired(`transport.rpc('${method}', params);`, { scanMethods: true }).length, 1, method);
  }
  for (const code of [
    'serialLog/stream-error',
    'serialLog/session-open-failed',
    'serialLog/ssh-unavailable',
    'serialLog/stream-invalid',
  ]) {
    assert.deepEqual(retired(`failure('${code}');`, { scanMethods: true }), [], code);
  }
  // 不开 scanMethods 时（主机面）方法方言不在射程；路由检查仍生效。
  assert.deepEqual(retired("transport.rpc('serialLog/session/list', params);"), [], '方法方言只在打包面扫');
});

test('已知边界：变量拼出来的路由/方法名静态判不了（记录在案，不假装能拦）', () => {
  // R2：这是守卫文件头声明的静态分析边界；更强需要 AST/数据流，另开卡。
  const route = [
    "const a = '/api/';",
    "const b = 'serialLog/session/open';",
    'const probe = a + b;',
  ].join('\n');
  assert.deepEqual(retired(route), [], '路由的变量拼接是已声明的边界');
  const source = [
    "const verb = 'list';",
    "const method = 'serialLog/session/' + verb;",
  ].join('\n');
  assert.deepEqual(retired(source, { scanMethods: true }), [], '方法名的变量拼接是已声明的边界');
});

/* ── G4 名字唯一来源 ───────────────────────────────────────────────────────── */

const TABLES = Object.freeze({ actionNames: ACTION_LIST, eventNames: EVENT_NAMES });

test('G4 变异：第 42 个动作名写成字面量就红（转义 / 拼接 / 模板插值都算）', () => {
  for (const source of [
    "call('serial.erase');",
    String.raw`call('\u0073erial.erase');`,
    "call('serial.' + 'erase');",
    'call(`serial.${"erase"}`);',
    "const a = 'host.reboot';",
    "const b = 'ssh.reconnect';",
  ]) {
    assert.equal(protocolNameViolations(source, 'host/actions.js', TABLES).length, 1, source);
  }
});

test('G4 不误伤：表里有的名字、文件名、别的族的名字都不红', () => {
  assert.deepEqual(protocolNameViolations("call('sessions.close');\nconst e = 'session.opened';", 'host/actions.js', TABLES), []);
  assert.deepEqual(
    protocolNameViolations("const f = 'host.lock.json';\nconst g = 'esptool.command';\nconst h = '../host/serial-service.js';", 'app/announce.mjs', TABLES),
    [],
    '文件名与路径常量不是动作名，否则守卫被路径淹没',
  );
});

test('G4 变异：协议表与登记表对不上就红（42 动作 / 16 事件 / 缺行 / 多行）', () => {
  const base = {
    actionNames: [...ACTION_LIST],
    eventNames: [...EVENT_NAMES],
    registryNames: Object.keys(ACTION_PARAMS),
  };
  assert.deepEqual(nameTableViolations(base), [], '基线必须是绿的');
  const registered = Object.keys(ACTION_PARAMS);
  assert.ok(nameTableViolations({ ...base, actionNames: [...ACTION_LIST, 'serial.erase'], registryNames: [...registered, 'serial.erase'] }).length > 0, '42 个动作');
  assert.ok(nameTableViolations({ ...base, eventNames: [...EVENT_NAMES, 'host.rebooted'] }).length > 0, '16 个事件');
  assert.ok(nameTableViolations({ ...base, registryNames: registered.slice(1) }).length > 0, '登记表缺一行');
  assert.ok(nameTableViolations({ ...base, registryNames: [...registered, 'serial.erase'] }).length > 0, '登记表多一行');
  assert.ok(nameTableViolations({ ...base, actionNames: [...ACTION_LIST.slice(0, -1), ACTION_LIST[0]] }).length > 0, '动作名重复');
});

/* ── 分层表 ───────────────────────────────────────────────────────────────── */

test('LAYERS 变异：反向/跨层依赖就红（壳回指渲染层、主机依赖客户端、渲染层碰壳主进程）', () => {
  for (const [source, file] of [
    ["import { render } from '../client-src/lib/model-helpers.js';", 'shell/main.mjs'],
    ["import { x } from '../client-src/ui/tree.js';", 'host/stream.js'],
    ["import { app } from '../../shell/main.mjs';", 'client-src/ui/tree.js'],
    ["import { x } from '../app/main.mjs';", 'host/stream.js'],
    ["import { x } from '../node_modules/ws/index.js';", 'host/stream.js'],
  ]) {
    assert.equal(layerViolations(source, file).length, 1, `${file}: ${source}`);
  }
});

test('LAYERS 变异：转义 / 模板 / file: URL 换写法也红', () => {
  for (const source of [
    String.raw`await import('\u002e\u002e/client-src/lib/transport.js');`,
    'await import(`../${"client-src"}/lib/transport.js`);',
    `await import('${fileUrlOf('client-src/lib/transport.js')}');`,
  ]) {
    assert.equal(layerViolations(source, 'shell/main.mjs').length, 1, source);
  }
});

test('LAYERS：登记的两条反向边绿，豁免不外溢到别的文件', () => {
  assert.deepEqual(
    layerViolations("import { SHELL_TOKENS } from '../../shell/tokens.mjs';", 'client-src/lib/shell-tokens.js'),
    [],
    '令牌桥读壳的取值表是登记过的唯一一条 client-src → shell 边',
  );
  assert.deepEqual(
    layerViolations("import { assertRootToken } from '../app/announce.mjs';", 'host/client-registry.js'),
    [],
    '令牌形状单源是登记过的唯一一条 host → app 边',
  );
  assert.equal(
    layerViolations("import { SHELL_TOKENS } from '../../shell/tokens.mjs';", 'client-src/ui/tree.js').length,
    1,
    '豁免只对写死的那一个文件对生效',
  );
  assert.equal(
    layerViolations("import { assertRootToken } from '../app/announce.mjs';", 'host/serial-service.js').length,
    1,
    '豁免只对写死的那一个文件对生效',
  );
});
