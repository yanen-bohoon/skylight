/**
 * item350 P2（B8）架构守卫：bench 注册表存储模块必须保持 L4 内部存储边界——
 * 不依赖 MCP/工具面、设备适配器、原生模块、Rune、SSH/项目存储装配或隐式默认路径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  importSpecifiers,
  resolveImportTarget,
  stripJsComments,
  stringLiterals,
} from './architecture-guards.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODULE = 'host/bench-registry.js';
const source = readFileSync(path.join(ROOT, MODULE), 'utf8');
const code = stripJsComments(source);

const ALLOWED_BUILTINS = Object.freeze([
  'node:fs/promises',
  'node:path',
]);
const ALLOWED_RELATIVE_TARGETS = Object.freeze(['host/bench-contract.js']);
// 静态 import 闭包只允许这四个 L0/存储模块；bench-contract 只依赖 project-scope 与只读证据登记表。
const ALLOWED_IMPORT_GRAPH = Object.freeze([
  'host/bench-registry.js',
  'host/bench-contract.js',
  'host/bench-host-evidence.js',
  'host/project-scope.js',
]);
const ALLOWED_BUILTINS_BY_MODULE = Object.freeze({
  'host/bench-registry.js': ALLOWED_BUILTINS,
  'host/bench-contract.js': [],
  'host/bench-host-evidence.js': [],
  'host/project-scope.js': [],
});
const FORBIDDEN_MODULE_LOADING_PATTERNS = Object.freeze([
  [/\bimport\s*\(/u, 'dynamic import()'],
  [/\brequire\s*\(/u, 'require()'],
  [/\bcreateRequire\b/u, 'createRequire'],
  [/\bgetBuiltinModule\b/u, 'getBuiltinModule'],
  [/\bprocess\s*\.\s*binding\b/u, 'process.binding'],
  [/\beval\s*\(/u, 'eval()'],
  [/\bnew\s+Function\b/u, 'new Function'],
  [/\bFunction\s*\(/u, 'Function()'],
  [/\bmodule\s*\.\s*constructor\b/u, 'module.constructor'],
]);

test('architecture: bench registry imports only node fs/path and P1 bench-contract', () => {
  const specs = importSpecifiers(source);
  assert.ok(specs.length > 0, 'bench registry should import its explicit dependencies');
  const offenders = [];
  for (const spec of specs) {
    if (spec.startsWith('.')) {
      const target = resolveImportTarget(spec, MODULE);
      if (target === null || !ALLOWED_RELATIVE_TARGETS.includes(target)) {
        offenders.push(`${MODULE} -> ${target ?? spec}`);
      }
      continue;
    }
    if (!ALLOWED_BUILTINS.includes(spec)) offenders.push(`${MODULE} -> ${spec}`);
  }
  assert.deepEqual(offenders, [], 'bench registry must stay free of MCP, adapters, native modules, Rune and other storage assembly');
  assert.ok(specs.includes('./bench-contract.js'), 'reuses the merged P1 contract instead of forking types/validation');
});

test('architecture: bench registry never imports MCP face, device adapters, native modules or Rune', () => {
  const specs = importSpecifiers(source);
  const forbiddenPatterns = [
    [/^\.\/mcp-face\.js$/u, 'MCP face'],
    [/^mcp\//u, 'MCP proxy'],
    [/mcp-face/u, 'MCP face'],
    [/^\.\/protocol\.js$/u, 'public action/event table'],
    [/^\.\/actions\.js$/u, 'action dispatcher'],
    [/^\.\/(?:serial|debug|power|logic|flash|ssh)-/u, 'device/service adapter'],
    [/^\.\/device-/u, 'device service/adapter'],
    [/^\.\/drivers\//u, 'driver adapters'],
    [/serialport|koffi|ssh2|winusb|node-gyp/u, 'native module'],
    [/rune|deliverables/u, 'Rune prototype'],
    [/client-src|app\//u, 'UI/composition root'],
  ];
  const offenders = [];
  for (const spec of specs) {
    for (const [pattern, reason] of forbiddenPatterns) {
      if (pattern.test(spec)) offenders.push(`${MODULE} -> ${spec} (${reason})`);
    }
  }
  assert.deepEqual(offenders, []);
  for (const token of [
    'mcp-face', 'mcp/proxy', 'registerHostEvidenceSnapshot', 'bench-host-evidence.js',
    'bench-host-issuer.js', 'koffi', 'ssh2', 'deliverables/rune-prototype',
  ]) {
    assert.equal(code.includes(token), false, `${MODULE} must not reference ${token}`);
  }
  // 'serialport' appears only as a rejected persisted runtime field name; it must
  // never be loaded as a dependency through require()/dynamic import().
  assert.equal(/\brequire\s*\(\s*['"]serialport['"]/u.test(code), false);
  assert.equal(/\bimport\s*\(\s*['"]serialport['"]/u.test(code), false);
});

test('architecture: bench registry path is injected only; no hidden default root, SSH storage or claims coupling', () => {
  assert.equal(code.includes("'benches.json'"), true, 'the document filename is owned by this module');
  const forbiddenTokens = [
    'createSshStorage', 'JsonFileDocumentStore', 'resolveStorageRoot', 'resolveHostDirectory',
    'storage-paths', 'device-claims', 'projects.json', 'homedir', 'process.env', 'localStorage',
    'dataDir', 'createSshStorage',
  ];
  for (const token of forbiddenTokens) {
    assert.equal(code.includes(token), false, `${MODULE} must not depend on ${token}`);
  }
  // 中文注释可能提概念；代码区必须没有隐式根目录/旧存储调用。
  assert.equal(/\bprocess\s*\.\s*env\b/u.test(code), false);
  assert.equal(/\bhomedir\s*\(/u.test(code), false);
  assert.equal(/\bnew\s+JsonFileDocumentStore\b/u.test(code), false);
});

test('architecture: bench registry exposes no MCP tool surface or dotted action literals', () => {
  // 该模块只暴露存储 API/文档守卫；动作名/工具面仍只来自 protocol.js / mcp-face.js。
  const literals = stringLiterals(source);
  const actionShape = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
  const filenameLike = /\.(?:json|js|mjs)$/u;
  const offenders = literals.filter((value) => actionShape.test(value) && !filenameLike.test(value));
  assert.deepEqual([...new Set(offenders)], [], 'bench registry must not mint tool/action names');
  for (const exportedName of ['bench_registry', 'bench_list', 'bench_create', 'bench_delete']) {
    assert.equal(code.includes(exportedName), false, `${exportedName} is not part of this storage module`);
  }
});


/**
 * L1 静态边界说明：上面的 importSpecifiers 只能看静态可提取说明符；本测试额外禁止所有
 * 动态/间接模块加载写法（import()/require()/createRequire/getBuiltinModule/process.binding/
 * eval/Function/module.constructor），并用传递静态导入闭包钉住运行时依赖集合。
 * 仍未覆盖的边界：原生扩展加载、外部进程/宿主注入模块或在字符串里拼装后交给未列入
 * 检查的反射入口（当前模块没有这类入口）——出现新反射面时必须先在此登记。
 */
test('architecture: bench registry forbids computed or dynamic module loading', () => {
  const offenders = [];
  for (const [pattern, label] of FORBIDDEN_MODULE_LOADING_PATTERNS) {
    if (pattern.test(code)) offenders.push(`${MODULE}: ${label}`);
  }
  assert.deepEqual(offenders, [], 'bench registry must not load modules dynamically or indirectly');
  // 变异红证：数组拼接出的动态 import 也必须被守卫识别。
  const mutation = "const name = ['node', 'child_process'].join(':');\nconst mod = await import(name);";
  assert.equal(/\bimport\s*\(/u.test(stripJsComments(mutation)), true);
});

test('architecture: transitive static import graph stays inside the bench storage closure', () => {
  const allowedSet = new Set(ALLOWED_IMPORT_GRAPH);
  const seen = new Set();
  const queue = [MODULE];
  const offenders = [];
  while (queue.length > 0) {
    const modulePath = queue.shift();
    if (seen.has(modulePath)) continue;
    seen.add(modulePath);
    if (!allowedSet.has(modulePath)) {
      offenders.push(`unexpected module ${modulePath}`);
      continue;
    }
    const fileSource = readFileSync(path.join(ROOT, modulePath), 'utf8');
    const fileCode = stripJsComments(fileSource);
    for (const [pattern, label] of FORBIDDEN_MODULE_LOADING_PATTERNS) {
      if (pattern.test(fileCode)) offenders.push(`${modulePath}: ${label}`);
    }
    const allowedBuiltins = ALLOWED_BUILTINS_BY_MODULE[modulePath] ?? [];
    for (const spec of importSpecifiers(fileSource)) {
      if (spec.startsWith('.')) {
        const target = resolveImportTarget(spec, modulePath);
        if (target === null || !allowedSet.has(target)) offenders.push(`${modulePath} -> ${target ?? spec}`);
        else queue.push(target);
        continue;
      }
      if (!allowedBuiltins.includes(spec)) offenders.push(`${modulePath} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.deepEqual([...seen].sort(), [...ALLOWED_IMPORT_GRAPH].sort());
});
