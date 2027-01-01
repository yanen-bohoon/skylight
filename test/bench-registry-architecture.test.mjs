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
  'node:buffer',
  'node:fs/promises',
  'node:path',
]);
const ALLOWED_RELATIVE_TARGETS = Object.freeze(['host/bench-contract.js']);

test('architecture: bench registry imports only node fs/path/buffer and P1 bench-contract', () => {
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
