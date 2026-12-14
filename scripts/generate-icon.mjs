#!/usr/bin/env node
/**
 * 0042 资源脚本（一次性，不进产品依赖）：把产品矢量图 `icon.svg` 栅格化成
 * Windows 窗口/任务栏用的 256px PNG（`shell/icon.png`）。
 *
 * 用法（开发机，Electron 是 devDependency）：
 *
 *   electron scripts/generate-icon.mjs
 *
 * 为什么用 Electron：仓库里没有 SVG 光栅化依赖，也不该为了生成一张提交进仓库的
 * 静态资源新增运行时依赖。Electron 本身就是本项目的开发依赖，用它加载 SVG 再截一张
 * 透明底图即可；产物提交后，启动路径不再需要这个脚本。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow } from 'electron';

const SVG_FILE = fileURLToPath(new URL('../icon.svg', import.meta.url));
const OUT_FILE = fileURLToPath(new URL('../shell/icon.png', import.meta.url));
const SIZE = 256;

const page = (svg) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: ${SIZE}px; height: ${SIZE}px; background: transparent; overflow: hidden; }
  svg { display: block; width: ${SIZE}px; height: ${SIZE}px; }
</style>
</head>
<body>${svg}</body>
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
  await writeFile(OUT_FILE, image.toPNG());
  window.destroy();
  console.log(`[generate-icon] ${OUT_FILE} ${width}x${height}, transparent pixels: ${transparentPixels}`);
}

main().then(
  () => app.quit(),
  (error) => {
    console.error(`[generate-icon] ${error?.stack ?? error}`);
    app.exit(1);
  },
);
