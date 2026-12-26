import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath) {
  return readFileSync(path.join(root, relativePath), 'utf8');
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath));
}

test('package.json declares the Rune entry, exports, and files contract', () => {
  const pkg = readJson('package.json');

  assert.equal(pkg.name, '@local/skylight');
  assert.equal(pkg.version, '0.5.0');
  assert.equal(pkg.type, 'module');

  assert.equal(pkg.main, 'app/main.mjs');
  assert.equal(Object.hasOwn(pkg, 'build'), false, 'electron-builder 配置已随 B7 移除');
  assert.equal(Object.hasOwn(pkg, 'dsh'), false, 'package.json 不得再声明 dsh 插件段');

  assert.deepEqual(pkg.exports, {
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
  });

  assert.deepEqual(pkg.files, [
    'app',
    'host',
    'mcp',
    'scripts/serial-cli.mjs',
    'locale/*.json',
    'icon.svg',
  ]);
  for (const entry of pkg.files) {
    const target = path.join(root, entry.split('*')[0]);
    assert.ok(existsSync(target), `package.json files entry ${entry} must exist`);
  }
});

test('B7: package scripts and files never lead back to the retired Electron frontend', () => {
  const pkg = readJson('package.json');
  const forbidden = ['shell', 'client.js', 'client-src', 'electron shell/main.mjs'];

  for (const name of ['main', 'start', 'dev']) {
    const value = pkg[name];
    if (value === undefined) continue;
    for (const needle of forbidden) {
      assert.equal(String(value).includes(needle), false, `package.json ${name} 不得再指向 ${needle}`);
    }
  }
  for (const script of ['start', 'dev']) {
    const value = pkg.scripts?.[script];
    if (value === undefined) continue;
    assert.doesNotMatch(value, /\belectron\b/i, `scripts.${script} 不得再启动 Electron`);
  }
  for (const needle of forbidden) {
    assert.equal(pkg.files.includes(needle), false, `files 不得包含 ${needle}`);
  }
  assert.equal(Object.hasOwn(pkg.scripts ?? {}, 'pack:win'), false, '不再分发 Electron 安装包');
  assert.equal(Object.hasOwn(pkg.scripts ?? {}, 'dist:win'), false, '不再分发 Electron 安装包');
  assert.equal(pkg.devDependencies?.['electron-builder'], undefined, 'electron-builder 已移除');
  assert.equal(pkg.devDependencies?.electron, undefined, 'electron devDependency 已随 Rune 切换移除');
  assert.equal(Object.hasOwn(pkg.scripts ?? {}, 'postinstall'), false, '不再有 electron postinstall');
  assert.equal(Object.hasOwn(pkg.scripts ?? {}, 'ensure-electron'), false, 'ensure-electron 已随 Electron 移除');

  const hostEntry = read('app/main.mjs');
  assert.doesNotMatch(hostEntry, /from\s+['"]\.\.\/shell\//, 'app/main.mjs 不得静态 import shell/');
  assert.doesNotMatch(hostEntry, /import\(\s*['"]electron['"]\s*\)/, 'app/main.mjs 不得再动态 import electron');
  assert.match(hostEntry, /from\s+['"]\.\/window-show\.mjs['"]/, 'app/main.mjs 的窗口去抖实现应来自 app/window-show.mjs');
  assert.equal(existsSync(path.join(root, 'shell')), false, '旧 Electron shell/ 目录已随 Rune 切换删除，不得回流');
  assert.equal(existsSync(path.join(root, 'client-src')), false, '旧 Web 渲染层 client-src/ 已删除，不得回流');
  assert.equal(existsSync(path.join(root, 'client.js')), false, '旧 Web 渲染产物 client.js 已删除，不得回流');
  assert.equal(existsSync(path.join(root, 'scripts/build-client.mjs')), false, 'client.js 构建脚本已删除，不得回流');
});

test('locale metadata is complete in English and Chinese', () => {
  const locales = {};

  for (const locale of ['en', 'zh']) {
    const file = `locale/${locale}.json`;
    assert.ok(existsSync(path.join(root, file)), `${file} must exist`);
    const meta = readJson(file).meta;

    assert.ok(meta && typeof meta === 'object', `${file} must contain a meta object`);
    for (const field of ['title', 'description']) {
      assert.equal(typeof meta[field], 'string', `${file} meta.${field} must be a string`);
      assert.ok(meta[field].trim().length > 0, `${file} meta.${field} must not be empty`);
    }

    locales[locale] = meta;
  }

  assert.notEqual(locales.en.description, locales.zh.description, 'English and Chinese descriptions must be localized');
});

test('icon.svg is a small, well-formed SVG asset', () => {
  const iconPath = path.join(root, 'icon.svg');
  assert.ok(existsSync(iconPath), 'icon.svg must exist');

  const size = statSync(iconPath).size;
  assert.ok(size > 0, 'icon.svg must not be empty');
  assert.ok(size < 256 * 1024, 'icon.svg must be smaller than 256 KiB');

  const svg = readFileSync(iconPath, 'utf8');
  assert.ok(svg.startsWith('<svg'), 'icon.svg must start with <svg');
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 256 256"/);
  assert.match(svg, /<\/svg>\s*$/);
  assert.doesNotMatch(svg, /<script\b/i, 'icon.svg must not contain scripts');
});

test('port discovery is read-only: listPorts only enumerates through the injected list callback', async () => {
  const { listPorts } = await import(pathToFileURL(path.join(root, 'host/port-catalog.js')).href);
  const calls = [];
  const ports = await listPorts({
    list: async () => {
      calls.push('list');
      return [{ path: 'COM3', vendorId: '303A', productId: '1001' }];
    },
  });
  assert.deepEqual(calls, ['list']);
  assert.deepEqual(ports.map((port) => port.path), ['COM3']);
});

test('已删旧插件入口不得回流', async () => {
  const pkg = readJson('package.json');

  // package.json：不再声明 DSH 插件段与根导出；发布清单不得重新带上旧插件入口文件。
  assert.equal(Object.hasOwn(pkg, 'dsh'), false, 'package.json 不得再声明 dsh 插件段');
  assert.equal(Object.hasOwn(pkg.exports, '.'), false, 'package.json exports 不得再有 "." 插件入口');
  for (const listName of ['files']) {
    const list = pkg.files;
    assert.ok(Array.isArray(list), `${listName} 必须是数组`);
    assert.equal(list.includes('index.js'), false, `${listName} 不得包含 index.js`);
    assert.equal(list.includes('cordis.patch.yml'), false, `${listName} 不得包含 cordis.patch.yml`);
  }

  // 仓库根：旧插件入口文件本身已删除，不得回流。
  assert.equal(existsSync(path.join(root, 'index.js')), false, '仓库根不得再有 index.js');
  assert.equal(existsSync(path.join(root, 'cordis.patch.yml')), false, '仓库根不得再有 cordis.patch.yml');

  // .gitattributes：不得再为 cordis 补丁文件钉行尾规则。
  assert.doesNotMatch(read('.gitattributes'), /cordis/i, '.gitattributes 不得再有 cordis 行');

  // 四个工具模块：只保留 create* 工厂，不得重新导出 register* 插件入口。
  const toolModules = [
    ['host/agent-tool.js', ['registerSerialLogTool']],
    ['host/flash-tool.js', ['registerSerialFlashTool']],
    ['host/session-tool.js', ['registerSerialSessionTool']],
    ['host/ssh-tool.js', ['registerSshTerminalTool']],
  ];
  for (const [file, forbidden] of toolModules) {
    const mod = await import(pathToFileURL(path.join(root, file)).href);
    for (const name of forbidden) {
      assert.equal(mod[name], undefined, `${file} 不得再导出 ${name}`);
    }
    const registerExports = Object.keys(mod).filter((key) => key.startsWith('register'));
    assert.deepEqual(registerExports, [], `${file} 不得导出任何 register* 入口`);
  }
});

test('Rune 壳的 include_bytes 资产都真实存在', {
  skip: !existsSync(path.join(root, 'deliverables/rune-prototype/app/src/main.rs')) && 'Rune 源码只在 split/c-rune-ci 层提供',
}, () => {
  const src = read('deliverables/rune-prototype/app/src/main.rs');
  const refs = [...src.matchAll(/include_bytes!\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(refs.length > 0, 'main.rs 至少引用一份内嵌资产');
  for (const rel of refs) {
    const target = path.resolve(root, 'deliverables/rune-prototype/app/src', rel);
    assert.equal(existsSync(target), true, `main.rs include_bytes 指向不存在的文件：${rel}`);
  }
});
