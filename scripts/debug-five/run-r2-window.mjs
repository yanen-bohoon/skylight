#!/usr/bin/env node
/**
 * R2 S11 窗口证据：隔离 Host（假 OpenOCD，无真机）+ 真实 Electron 窗口。
 *
 * 验证既有 [data-sh-device-summary] 在真实 Electron 渲染进程里显示同一 operationId、
 * 真实 observedAt、snapshotId/evidenceRef，并可用真实点击与键盘展开完整结果；
 * 输出 DOM JSON 与页面截图到 deliverables/evidence/debug-five/rework-r2/。
 * 不接真机、不打开 COM 口、不运行真实 OpenOCD。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createHome, launchFixtureHost, removeHome, sleep, waitFor, ROOT, PROJECT, DEVICE,
  PROBE_REF, GRANT_ID,
} from './r2-host-harness.mjs';

const OUT = resolve(ROOT, 'deliverables', 'evidence', 'debug-five', 'rework-r2');
const require = createRequire(import.meta.url);
const nowIso = () => new Date().toISOString();

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function startWindow(home) {
  let electronPath = null;
  try { electronPath = require('electron'); } catch { electronPath = null; }
  if (typeof electronPath !== 'string' || !existsSync(electronPath)) return { status: 'skipped', reason: 'electron missing' };
  const port = await freePort();
  const child = spawn(electronPath, [
    join(ROOT, 'shell', 'main.mjs'),
    `--user-data-dir=${join(home, 'ud')}`,
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      SKYLIGHT_HOME: home,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'appdata'),
      LOCALAPPDATA: join(home, 'localappdata'),
      TEMP: join(home, 'tmp'),
      TMP: join(home, 'tmp'),
      IO_WORKBENCH_SHELL_SPAWN: 'never',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-32 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-32 * 1024); });
  const result = { status: 'starting', port, pid: child.pid, logs };
  let socket = null;
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
    const id = ++sequence;
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) rejectCall(new Error(message.error.message));
      else resolveCall(message.result);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
  try {
    const target = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
        const targets = await response.json();
        return targets.find((entry) => entry.type === 'page' && String(entry.url).includes('window.html'))
          ?? targets.find((entry) => entry.type === 'page') ?? null;
      } catch { return null; }
    }, 'electron CDP target', 35_000);
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true });
      socket.addEventListener('error', rejectOpen, { once: true });
    });
    await call('Page.enable');
    await call('Runtime.enable');
    result.status = 'ready';
    const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
    result.evaluate = evaluate;
    result.call = call;
    result.readDom = async () => evaluate(`(() => {
      const slot = document.querySelector('[data-sh-device-summary]');
      const details = document.querySelector('[data-sh-device-feedback-details]');
      const summary = details ? details.querySelector('summary') : null;
      const full = document.querySelector('[data-sh-device-feedback-full]');
      const op = document.querySelector('[data-sh-device-operation-id]');
      const observed = document.querySelector('[data-sh-device-feedback-observed-at]');
      const snapshot = document.querySelector('[data-sh-device-snapshot-id]');
      const expired = document.querySelector('[data-sh-device-feedback-expired="true"]');
      const evidence = document.querySelector('[data-sh-device-evidence]');
      const summaryRect = summary ? summary.getBoundingClientRect() : null;
      return {
        hasSlot: slot !== null,
        text: slot ? slot.innerText : '',
        bodyText: document.body.innerText.slice(0, 6000),
        operationIdAttr: op ? op.getAttribute('data-sh-device-operation-id') : null,
        operationIdText: op ? op.innerText : null,
        observedAtAttr: observed ? observed.getAttribute('data-sh-device-feedback-observed-at') : null,
        observedAtText: observed ? observed.innerText : null,
        snapshotIdAttr: snapshot ? snapshot.getAttribute('data-sh-device-snapshot-id') : null,
        expiredVisible: expired !== null,
        evidenceKind: evidence ? evidence.getAttribute('data-sh-device-evidence') : null,
        evidenceText: evidence ? evidence.innerText : null,
        detailsExists: details !== null,
        detailsOpen: details ? details.open === true : false,
        detailsSummaryText: summary ? summary.innerText : null,
        detailsFullText: full ? full.innerText : null,
        summaryRect: summaryRect ? { x: summaryRect.x, y: summaryRect.y, width: summaryRect.width, height: summaryRect.height } : null,
        detailsRect: details ? (() => { const r = details.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() : null,
      };
    })()`);
    result.clickSummary = async (rect) => {
      const x = rect.x + Math.max(1, Math.min(rect.width - 1, rect.width / 2));
      const y = rect.y + Math.max(1, Math.min(rect.height - 1, rect.height / 2));
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    result.keyboardToggle = async () => {
      await call('Page.bringToFront').catch(() => {});
      const focused = await evaluate(`(() => {
        const details = document.querySelector('[data-sh-device-feedback-details]');
        if (!details) return false;
        details.open = false;
        const summary = details.querySelector('summary');
        if (summary) {
          summary.setAttribute('tabindex', '0');
          summary.focus();
        }
        return document.activeElement === summary;
      })()`);
      const isOpen = () => evaluate(`(() => { const d = document.querySelector('[data-sh-device-feedback-details]'); return d ? d.open === true : false; })()`);
      // 真实键盘 Enter。
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await call('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await sleep(200);
      if (await isOpen()) return { method: 'Enter', focused, open: true };
      // 回落：真实键盘 Space。
      await evaluate(`(() => { const d = document.querySelector('[data-sh-device-feedback-details]'); if (d) d.open = false; const s = d?.querySelector('summary'); if (s) s.focus(); return true; })()`);
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
      await call('Input.dispatchKeyEvent', { type: 'char', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
      await sleep(200);
      return { method: 'Space', focused, open: await isOpen() };
    };
    result.screenshot = async (file) => {
      const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      if (typeof shot?.data === 'string' && shot.data !== '') {
        await writeFile(file, Buffer.from(shot.data, 'base64'));
        return true;
      }
      return false;
    };
    result.close = async () => {
      try { socket?.close(); } catch { /* ignore */ }
      child.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((resolveExit) => child.once('exit', resolveExit)),
        sleep(5000).then(() => 'timeout'),
      ]);
      if (exited === 'timeout' || child.exitCode === null) {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
      }
      result.exit = child.exitCode;
    };
    return result;
  } catch (error) {
    result.status = 'failed';
    result.reason = error instanceof Error ? error.message : String(error);
    try { socket?.close(); } catch { /* ignore */ }
    child.kill('SIGTERM');
    return result;
  }
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const home = await createHome('skylight-r2-window-');
  const host = await launchFixtureHost(home);
  const evidence = {
    schema: 'skylight-debug-five-window-r2/1',
    generatedAt: nowIso(),
    scope: 'offline-isolated-host-fake-openocd + real electron window',
    environment: { platform: process.platform, node: process.version, electron: null },
    checks: [],
    failures: [],
  };
  const check = (name, ok, detail = undefined) => {
    evidence.checks.push({ name, ok: ok === true, ...detail === undefined ? {} : { detail } });
    if (ok !== true) evidence.failures.push(name);
  };
  try {
    const token = await host.registerMcp();
    const open = await host.mcp(token, 'debug_session', {
      project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF,
      profileRef: 'esp32s3', requestId: 'win-open', grantRef: GRANT_ID,
    }, { operationId: 'op-r2-window-open' });
    check('MCP open ok', open.ok === true, open.ok ? undefined : open.error);
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capture = await host.mcp(token, 'debug_control', {
      project: PROJECT, action: 'capture', sessionId, generation, requestId: 'win-cap',
      include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: GRANT_ID,
    }, { operationId: 'op-r2-window-capture' });
    check('MCP capture ok', capture.ok === true, capture.ok ? undefined : capture.error);
    const stateReply = await host.rpc({ action: 'devices.state', params: { deviceId: DEVICE } });
    const feedback = stateReply.ok === true ? stateReply.value?.recent?.feedback : null;
    evidence.mcp = {
      capture: capture.ok === true ? {
        operationId: capture.value.operationId, snapshotId: capture.value.snapshotId,
        observedAt: capture.value.observedAt, after: capture.value.after,
        restore: capture.value.restore, capture: capture.value.capture,
        core: capture.value.core, stopId: capture.value.stopId,
      } : capture.error,
      feedback: feedback ?? null,
    };
    // 读取归档/审计中的同一 operationId 行。
    let auditRow = null;
    try {
      const auditText = await readFile(join(home, 'ssh', 'host-audit.json'), 'utf8');
      const audit = JSON.parse(auditText);
      auditRow = (audit.entries ?? []).find((row) => row?.details?.operationId === 'op-r2-window-capture') ?? null;
    } catch { auditRow = null; }
    evidence.archive = { auditRow };
    check('archive audit has same capture operationId', auditRow !== null);
    check('feedback matches MCP capture operationId/observedAt/snapshotId/restore/core/source',
      feedback !== null
      && feedback.operationId === capture.value.operationId
      && feedback.observedAt === capture.value.observedAt
      && feedback.hostTime === capture.value.observedAt
      && feedback.snapshotId === capture.value.snapshotId
      && feedback.result.restore === capture.value.restore.status
      && feedback.result.coreState === capture.value.after
      && feedback.source === 'debug'
      && feedback.result.source === 'real');

    const window = await startWindow(home);
    evidence.window = { status: window.status, port: window.port, pid: window.pid, reason: window.reason ?? null };
    if (window.status === 'ready') {
      evidence.environment.electron = process.env.npm_config_electron_version ?? null;
      await waitFor(async () => {
        const dom = await window.readDom();
        return dom.hasSlot && String(dom.text).includes('op-r2-window-capture');
      }, 'window device summary with capture operationId', 20_000).catch(async () => {
        const dom = await window.readDom();
        if (!dom.hasSlot || !String(dom.text).includes('op-r2-window-capture')) {
          await window.evaluate(`(() => { const b = document.querySelector('[data-sh-device-refresh]'); if (b) b.click(); return true; })()`);
          await sleep(1200);
        }
      });
      const domBefore = await window.readDom();
      evidence.domBefore = domBefore;
      check('window has existing device summary slot', domBefore.hasSlot === true);
      check('window shows operation id outside 52ch truncation', domBefore.operationIdAttr === 'op-r2-window-capture' && String(domBefore.text).includes('op-r2-window-capture'), {
        operationIdAttr: domBefore.operationIdAttr,
      });
      check('window shows real observedAt matching MCP', String(domBefore.observedAtAttr) === String(capture.value.observedAt), {
        domObservedAt: domBefore.observedAtAttr, mcpObservedAt: capture.value.observedAt,
      });
      check('window shows snapshotId and snapshot evidenceRef',
        domBefore.snapshotIdAttr === capture.value.snapshotId
        && domBefore.evidenceKind === 'snapshot'
        && String(domBefore.evidenceText).includes(capture.value.snapshotId), {
          snapshotIdAttr: domBefore.snapshotIdAttr, evidenceKind: domBefore.evidenceKind, evidenceText: domBefore.evidenceText,
        });
      check('window shows core/restore/source consistent with MCP',
        /core=running/.test(domBefore.text) && /restore=resumed/.test(domBefore.text) && /source=real/.test(domBefore.text));
      check('window feedback details starts collapsed', domBefore.detailsExists === true && domBefore.detailsOpen === false);
      const shotBefore = await window.screenshot(join(OUT, 'window-r2-collapsed.png'));
      check('screenshot captured', shotBefore === true);

      // 真实鼠标点击 summary 展开。
      if (domBefore.summaryRect) await window.clickSummary(domBefore.summaryRect);
      await sleep(250);
      const domClick = await window.readDom();
      evidence.domAfterClick = domClick;
      check('real click expands full result details', domClick.detailsOpen === true);
      check('expanded full result contains operation/snapshot/observedAt/evidence fields',
        typeof domClick.detailsFullText === 'string'
        && domClick.detailsFullText.includes('operationId=op-r2-window-capture')
        && domClick.detailsFullText.includes(`snapshotId=${capture.value.snapshotId}`)
        && domClick.detailsFullText.includes(`observedAt=${capture.value.observedAt}`)
        && domClick.detailsFullText.includes('evidenceRef=')
        && domClick.detailsFullText.includes('restore=resumed'), {
          fullText: String(domClick.detailsFullText ?? '').slice(0, 1200),
        });
      const shotOpen = await window.screenshot(join(OUT, 'window-r2-expanded.png'));
      check('expanded screenshot captured', shotOpen === true);

      // 真实键盘 Enter 展开（先关闭）。
      const keyboardExpanded = await window.keyboardToggle();
      evidence.keyboardExpanded = keyboardExpanded;
      check('real keyboard (Enter/Space on focused summary) expands details', keyboardExpanded?.open === true, keyboardExpanded);
      await window.close();
      evidence.window.exit = window.exit ?? null;
      evidence.window.logs = { stderrTail: window.logs?.stderr?.slice(-2000) ?? '', stdoutTail: window.logs?.stdout?.slice(-1000) ?? '' };
    } else if (window.status === 'skipped') {
      evidence.failures.push('electron window skipped');
    } else {
      evidence.failures.push(`electron window failed: ${window.reason ?? 'unknown'}`);
      evidence.window.logs = { stderrTail: window.logs?.stderr?.slice(-2000) ?? '', stdoutTail: window.logs?.stdout?.slice(-1000) ?? '' };
    }

    const close = await host.mcp(token, 'debug_session', {
      project: PROJECT, action: 'close', sessionId, generation, reason: 'r2-window',
    }, { operationId: 'op-r2-window-close' });
    check('MCP close ok', close.ok === true, close.ok ? undefined : close.error);
    evidence.hostStop = await host.stop();
  } finally {
    await removeHome(home);
  }
  evidence.ok = evidence.failures.length === 0;
  await writeFile(join(OUT, 'window-r2.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`WINDOW ${join(OUT, 'window-r2.json')} ok=${evidence.ok} checks=${evidence.checks.length} failures=${evidence.failures.length}`);
  if (!evidence.ok) process.exitCode = 1;
}

await main();
