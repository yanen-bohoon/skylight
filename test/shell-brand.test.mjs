import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_USER_MODEL_ID, PRODUCT_NAME } from '../shell/main.mjs';

/**
 * 0042 品牌与启动配置：操作系统层面的产品身份统一为 `dsh-pane`。
 *
 * 仓库目录名、npm 包名与 DSH 插件身份不跟品牌改（它们是仓库/插件标识，不是产品名）；
 * 顶栏品牌（图标 + 文案）归 0040，这里只守窗口/任务栏/启动配置这一面。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

test('brand: window title, app name and AppUserModelId use dsh-pane', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.main, 'shell/main.mjs', 'electron . 直接启动桌面壳（0042）');
  assert.equal(pkg.productName, 'dsh-pane');
  assert.equal(PRODUCT_NAME, 'dsh-pane');
  assert.equal(APP_USER_MODEL_ID, 'local.dsh-pane');

  assert.match(read('shell/window.html'), /<title>dsh-pane<\/title>/, 'HTML title 是产品名');

  const main = read('shell/main.mjs');
  assert.match(main, /app\.setName\?\.\(PRODUCT_NAME\)/, 'app name 在 ready 前落定');
  assert.match(main, /app\.setAppUserModelId\?\.\(APP_USER_MODEL_ID\)/);
  assert.match(main, /title: PRODUCT_NAME/, 'BrowserWindow title 取产品名常量');
  assert.ok(!/local\.dsh-io-workbench/.test(main), 'AppUserModelId 不再用旧产品名');
  assert.ok(!/title: 'dsh-io-workbench'/.test(main), '窗口标题不再用旧产品名');
});

test('brand: window icon is a 256px RGBA PNG wired into BrowserWindow', () => {
  const png = readFileSync(path.join(ROOT, 'shell', 'icon.png'));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  assert.equal(png.readUInt32BE(16), 256, 'width');
  assert.equal(png.readUInt32BE(20), 256, 'height');
  assert.equal(png[24], 8, '8-bit');
  assert.equal(png[25], 6, 'RGBA（透明底，任务栏/Alt-Tab 可读）');
  assert.ok(png.length > 1024, '不是占位空文件');

  assert.match(
    read('shell/main.mjs'),
    /icon: fileURLToPath\(new URL\('\.\/icon\.png', import\.meta\.url\)\)/,
    'BrowserWindow 创建时指定任务栏/窗口图标',
  );
});

test('brand: boot contract unchanged — hidden until ready-to-show', () => {
  const main = read('shell/main.mjs');
  assert.match(main, /show: false/);
  assert.match(main, /once\('ready-to-show', \(\) => window\.show\(\)\)/);
});
