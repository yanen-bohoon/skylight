#!/usr/bin/env node
/**
 * 0042 资源脚本（一次性，不进产品依赖）：把产品矢量图 `icon.svg` 栅格化成
 * Windows 窗口/任务栏用的 256px PNG（`shell/icon.png`），并生成 electron-builder
 * 打包用的多尺寸 `build/icon.ico`（含 256px）。
 *
 * 渲染模板是「白底圆角方块 + 黑色 logo」（对齐 DSH 桌面端风格）：256×256 白色
 * 圆角方块铺满画布（border-radius 56px），`icon.svg` 缩到 234×234 居中（margin
 * 11px，内容宽约 180px），再用 CSS `filter: brightness(0)` 把标志整体压成黑色。
 * `icon.svg` 本身保持蓝色品牌图不动（它是插件 `./icon` 导出）。
 *
 * 用法（开发机，Electron 是 devDependency）：
 *
 *   electron scripts/generate-icon.mjs
 *
 * 为什么用 Electron：仓库里没有 SVG 光栅化依赖，也不该为了生成一张提交进仓库的
 * 静态资源新增运行时依赖。Electron 本身就是本项目的开发依赖，用它加载 SVG 再截一张
 * 透明底图即可；产物提交后，启动路径不再需要这个脚本。
 *
 * ICO 容器按 Windows 的 PNG 压缩条目格式手写（Vista 起支持）：每个尺寸一帧 PNG，
 * 256px 那一帧的宽高字段写 0（该字段只有 1 字节，256 用它表示）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow } from 'electron';

const SVG_FILE = fileURLToPath(new URL('../icon.svg', import.meta.url));
const OUT_FILE = fileURLToPath(new URL('../shell/icon.png', import.meta.url));
const ICO_FILE = fileURLToPath(new URL('../build/icon.ico', import.meta.url));
const SIZE = 256;
/** Windows 资源管理器/任务栏/Alt-Tab 实际会用到的尺寸；256 是 ICO 里必须有的那一帧。 */
const ICO_SIZES = Object.freeze([16, 24, 32, 48, 64, 128, 256]);

/**
 * 把若干张 PNG 帧装进一个 ICO 文件。
 *
 * @param {{ size: number, png: Buffer }[]} frames 按尺寸升序
 * @returns {Buffer}
 */
export function icoOf(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(frames.length, 4);

  const directory = Buffer.alloc(16 * frames.length);
  let offset = header.length + directory.length;
  frames.forEach(({ size, png }, index) => {
    if (size < 1 || size > 256) throw new RangeError(`ICO frame size out of range: ${size}`);
    const at = index * 16;
    directory.writeUInt8(size === 256 ? 0 : size, at); // width（0 = 256）
    directory.writeUInt8(size === 256 ? 0 : size, at + 1); // height（0 = 256）
    directory.writeUInt8(0, at + 2); // palette colors
    directory.writeUInt8(0, at + 3); // reserved
    directory.writeUInt16LE(1, at + 4); // color planes
    directory.writeUInt16LE(32, at + 6); // bits per pixel
    directory.writeUInt32LE(png.length, at + 8);
    directory.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });

  return Buffer.concat([header, directory, ...frames.map((frame) => frame.png)]);
}

const page = (svg) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: ${SIZE}px; height: ${SIZE}px; background: transparent; overflow: hidden; }
  .tile { width: ${SIZE}px; height: ${SIZE}px; background: #ffffff; border-radius: 56px; overflow: hidden; }
  .mark { width: 234px; height: 234px; margin: 11px; filter: brightness(0); }
  .mark svg { display: block; width: 234px; height: 234px; }
</style>
</head>
<body><div class="tile"><div class="mark">${svg}</div></div></body>
</html>`;

async function main() {
  app.disableHardwareAcceleration();
  await app.whenReady();

  const svg = await readFile(SVG_FILE, 'utf8');
  const window = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  window.webContents.setFrameRate(60);
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(svg))}`);
  // 隐藏窗口也要真的画一帧：两帧 rAF + 一小段等待，避免截到还没上屏的空白。
  await window.webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await new Promise((resolve) => { setTimeout(resolve, 200); });

  const image = await window.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
  if (image.isEmpty()) throw new Error('capturePage returned an empty image');
  const { width, height } = image.getSize();
  if (width !== SIZE || height !== SIZE) throw new Error(`expected ${SIZE}x${SIZE}, got ${width}x${height}`);
  const bitmap = image.toBitmap();
  let transparentPixels = 0;
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] < 255) transparentPixels += 1;
  }
  if (transparentPixels === 0) throw new Error('captured icon has no transparent pixels; background is not transparent');

  const frames = ICO_SIZES.map((size) => ({
    size,
    png: size === SIZE ? image.toPNG() : image.resize({ width: size, height: size, quality: 'best' }).toPNG(),
  }));
  await mkdir(dirname(ICO_FILE), { recursive: true });
  await writeFile(OUT_FILE, image.toPNG());
  await writeFile(ICO_FILE, icoOf(frames));
  window.destroy();
  console.log(`[generate-icon] ${OUT_FILE} ${width}x${height}, transparent pixels: ${transparentPixels}`);
  console.log(`[generate-icon] ${ICO_FILE} frames: ${frames.map((frame) => frame.size).join(', ')}`);
}

main().then(
  () => app.quit(),
  (error) => {
    console.error(`[generate-icon] ${error?.stack ?? error}`);
    app.exit(1);
  },
);
