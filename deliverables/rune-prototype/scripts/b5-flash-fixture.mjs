// B5 flash fixture: in-memory `serial.flash` transport semantics for the Rune windowed E2E.
// Mirrors the observable Host contract (host/flash-tool.js + host/actions.js + serial-service.js):
// - raw tool envelope `{ok:true, action, ...}` / `{ok:false, error}` (never wrapped in `value`),
// - x-skylight-operation-id retention/replay + `session/already-active` while running,
// - cancel = client disconnect (finish policy: honoured only at pre-write safe points),
// - session presence suspended/online around the flash window,
// - strict session device loss -> state error/offline; intermittent -> open/offline (waiting-device),
// - bounded output tails (8 KiB) + real log lines tagged source flash/agent.
// No child_process, no serialport, no esptool, no OpenOCD, no hardware or network I/O.
import { createHash } from 'node:crypto';

const MAX_OUTPUT_BYTES = 8 * 1024;
const STREAM_TAIL_CHARS = 64 * 1024;
const MAX_RETAINED_OPS = 64;

const baseName = (value) => String(value ?? '').split(/[\\/]/).pop() ?? '';

function normalizeChip(value) {
  return String(value ?? '').toLowerCase().replace(/[\s_-]+/g, '');
}

function fail(code, message, details) {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } };
}

function outputTail(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_OUTPUT_BYTES) return { text: value, truncated: false, omitted: 0 };
  const tail = value.slice(value.length - MAX_OUTPUT_BYTES);
  return { text: tail, truncated: true, omitted: value.length - tail.length };
}

function boundedProcess({ stdout = '', stderr = '', exitCode = 0 }) {
  const out = outputTail(stdout);
  const err = outputTail(stderr);
  const omitted = out.omitted + err.omitted;
  return {
    exitCode,
    stdout: out.text,
    stderr: err.text,
    outputTruncated: out.truncated || err.truncated || omitted > 0,
    ...(omitted > 0 ? { outputOmittedChars: omitted } : {}),
    ...(String(stdout).length + String(stderr).length > STREAM_TAIL_CHARS
      ? { outputStreamRetainedChars: STREAM_TAIL_CHARS }
      : {}),
  };
}

export function flashFixture({ sessions, pushLog, record, broadcast }) {
  const ops = new Map(); // operationId -> { fingerprint, status, payload, httpStatus }
  let inFlight = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function activeSerial() {
    return sessions.find((session) => session.sessionType === 'serial' && session.active) ?? null;
  }

  function setPresence(session, state, presence, message = '') {
    const prevState = session.state;
    const prevPresence = session.presence;
    session.state = state;
    session.presence = presence;
    if (state === 'error') {
      broadcast('session.error', {
        session: { ...session, openedAt: 1700000000000 },
        error: { code: 'device/offline', message: message || '烧录期间设备离线' },
      });
      return;
    }
    if (state !== prevState || presence !== prevPresence) {
      broadcast('session.presence', {
        id: session.id,
        presence,
        ...(presence === 'offline' ? { reason: 'device/offline' } : {}),
      });
    }
  }

  function workflow(session, text, kind = 'event') {
    for (const part of String(text).split(/\r\n|\n|\r/)) {
      if (part !== '') pushLog(session.id, { text: part, source: 'agent', kind });
    }
  }

  function output(session, text) {
    for (const part of String(text).split(/\r\n|\n|\r/)) {
      if (part !== '') pushLog(session.id, { text: part, source: 'flash' });
    }
  }

  function firmwareMeta(path) {
    const base = baseName(path);
    const size = base === 'huge.bin' ? 48000 : base === 'fail.bin' ? 2048 : 4096;
    const sha256 = createHash('sha256').update(`rune-b5-fixture:${base}:${size}`).digest('hex');
    return { path, size, sha256 };
  }

  function buildPlan(params, session) {
    const firmwarePath = params.firmwarePath;
    const offset = params.offset;
    const port = params.portPath ?? session?.path ?? null;
    if (typeof firmwarePath !== 'string' || firmwarePath === ''
      || typeof offset !== 'string' || offset === '' || port === null) {
      return {
        ok: false,
        result: fail('flash/invalid-plan', 'plan and flash require firmwarePath, an explicit offset, and a portPath or active session'),
      };
    }
    if (baseName(firmwarePath) === 'missing.bin') {
      return { ok: false, result: fail('flash/firmware-missing', `Firmware is missing: ${firmwarePath}`) };
    }
    const firmware = firmwareMeta(firmwarePath);
    const chip = params.expectedChip ?? 'esp32';
    const baudRate = params.baudRate ?? 115200;
    const verify = params.verify !== false;
    const args = [
      '-m', 'esptool', '--chip', chip, '--port', port, '--baud', String(baudRate),
      'write_flash', ...(verify ? [] : ['--no-verify']), offset, firmwarePath,
    ];
    return {
      ok: true,
      plan: {
        firmwarePath,
        firmware,
        size: firmware.size,
        sha256: firmware.sha256,
        hash: firmware.sha256,
        firmwareSize: firmware.size,
        firmwareHash: firmware.sha256,
        port,
        chip,
        baudRate,
        offset,
        verify,
        command: { command: 'python', args },
        commandPreview: ['python', ...args].join(' '),
      },
    };
  }

  function remember(operationId, entry) {
    if (!operationId) return;
    ops.set(operationId, entry);
    while (ops.size > MAX_RETAINED_OPS) {
      const oldest = ops.keys().next().value;
      ops.delete(oldest);
    }
  }

  function respond(res, httpStatus, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(httpStatus, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  async function streamWrite(session, base, { huge = false, delayMs = 0, onBatch } = {}) {
    const chipLine = 'Chip is ESP32-S3 (QFN56) (revision v0.2)';
    output(session, 'esptool.py v4.7.0-fixture');
    output(session, `Serial port ${session.path}`);
    output(session, 'Connecting....');
    output(session, chipLine);
    output(session, 'Crystal is 40MHz');
    await sleep(120);
    if (huge) {
      const lines = [];
      for (let i = 0; i < 2100; i += 1) {
        lines.push(`Writing at 0x${(0x10000 + i * 0x100).toString(16).padStart(8, '0')}... (${Math.min(100, Math.floor((i / 2100) * 100))} %)`);
      }
      for (let i = 0; i < lines.length; i += 25) {
        const batch = lines.slice(i, i + 25);
        for (const line of batch) output(session, line);
        if (onBatch) onBatch();
        await sleep(12);
      }
      output(session, 'Wrote 48000 bytes (fixture) at 0x00010000 in 2.0 seconds');
      output(session, 'Hash of data verified.');
      output(session, 'Leaving...');
      output(session, 'Hard resetting via RTS pin...');
      return { stdout: lines.join('\n'), stderr: '' };
    }
    const steps = ['Writing at 0x00010000... (25 %)', 'Writing at 0x00010000... (50 %)', 'Writing at 0x00010000... (75 %)', 'Writing at 0x00010000... (100 %)'];
    for (const step of steps) {
      output(session, step);
      await sleep(delayMs || 220);
      if (onBatch) onBatch();
    }
    output(session, 'Wrote 4096 bytes (fixture) at 0x00010000 in 1.0 seconds');
    output(session, 'Hash of data verified.');
    output(session, 'Leaving...');
    output(session, 'Hard resetting via RTS pin...');
    return { stdout: steps.join('\n'), stderr: '' };
  }

  async function runPlan(session, params) {
    if (session !== null && (session.state !== 'open' || session.presence !== 'online')) {
      return { httpStatus: 400, payload: fail('device/offline', `Session ${session.id} is not online`) };
    }
    const built = buildPlan(params, session);
    if (!built.ok) return { httpStatus: 400, payload: built.result };
    return { httpStatus: 200, payload: { ok: true, action: 'plan', ...built.plan } };
  }

  async function runFlash({ action, params, session, operationId, isCancelled, cancelledResult }) {
    if (session === null) return fail('session/not-found', '请先在 Serial Log 面板连接设备');
    if (session.state !== 'open' || session.presence !== 'online') {
      return fail('device/offline', `Session ${session.id} is not online (state=${session.state}, presence=${session.presence})`);
    }
    if (isCancelled()) return cancelledResult();
    const built = buildPlan(params, session);
    if (!built.ok) {
      if (action === 'flash') workflow(session, `Flash plan failed: ${built.result.error.message}`, 'failure');
      return built.result;
    }
    const plan = built.plan;
    const base = baseName(plan.firmwarePath);
    workflow(
      session,
      `Flash plan ready: ${plan.firmwarePath} (${plan.size} bytes, SHA-256 ${plan.sha256}) to ${plan.port} at ${plan.offset} with ${plan.chip}.`,
      'plan',
    );
    if (isCancelled()) return cancelledResult();

    const startedAt = Date.now();
    setPresence(session, 'open', 'suspended');
    workflow(session, `${action} started; serial session suspended for esptool.`, 'start');
    let deviceLostReason = null;
    let result = null;
    try {
      if (isCancelled()) return cancelledResult();
      if (params.expectedChip !== undefined && params.expectedChip !== null) {
        workflow(session, `${action} will verify expected chip ${params.expectedChip} while suspended.`, 'start');
        output(session, 'esptool.py v4.7.0-fixture');
        output(session, `Serial port ${plan.port}`);
        output(session, 'Connecting....');
        await sleep(220);
        const detected = base === 'mismatch.bin' ? 'esp32' : params.expectedChip;
        output(session, `Chip is ${detected} (revision v0.2)`);
        if (isCancelled()) {
          result = cancelledResult();
          workflow(session, `${action} cancelled before writing (safe point).`, 'failure');
          return result;
        }
        if (normalizeChip(detected) !== normalizeChip(params.expectedChip)) {
          result = fail('flash/chip-mismatch', `Expected chip ${params.expectedChip}, detected ${detected}`, {
            probe: { chip: detected },
          });
          workflow(session, `${action} blocked: expected chip ${params.expectedChip}, detected ${detected}.`, 'failure');
          return result;
        }
        workflow(session, `Chip probe matched ${detected}.`, 'probe');
      }
      // 写前最后一个安全点：取消到达这里就停，不写入。
      if (isCancelled()) {
        result = cancelledResult();
        workflow(session, `${action} cancelled before writing (safe point).`, 'failure');
        return result;
      }
      if (base === 'cancel-pre.bin') {
        for (let i = 0; i < 30 && !isCancelled(); i += 1) await sleep(100);
        if (isCancelled()) {
          result = cancelledResult();
          workflow(session, `${action} cancelled before writing (safe point).`, 'failure');
          return result;
        }
      }

      // 写入阶段：finish 策略——取消不再中断本次写入。
      if (base === 'fail.bin') {
        output(session, 'esptool.py v4.7.0-fixture');
        output(session, `Serial port ${plan.port}`);
        output(session, 'Connecting....');
        output(session, 'Chip is ESP32 (revision v0.2)');
        await sleep(420);
        const stderr = 'A fatal error occurred: Failed to write to target Flash\n';
        output(session, stderr.trim());
        result = {
          ...fail('flash/write-failed', 'esptool exited with code 2'),
          ...boundedProcess({ stdout: 'Writing at 0x00010000...', stderr, exitCode: 2 }),
          durationMs: Date.now() - startedAt,
        };
        workflow(session, `${action} failed: flash/write-failed.`, 'failure');
        return result;
      }
      if (base === 'lost.bin') {
        const streamed = await streamWrite(session, base, {
          delayMs: 140,
          onBatch: () => { /* keep streaming even if cancel arrives: write phase */ },
        });
        const stderr = 'A fatal error occurred: Lost connection\n';
        output(session, stderr.trim());
        result = {
          ...fail('flash/device-lost', 'esptool exited with code 2'),
          ...boundedProcess({ stdout: streamed.stdout, stderr, exitCode: 2 }),
          durationMs: Date.now() - startedAt,
        };
        deviceLostReason = '烧录期间设备离线，等待重新出现';
        workflow(session, `${action} failed: flash/device-lost.`, 'failure');
        return result;
      }
      if (base === 'cancel-write.bin') {
        const streamed = await streamWrite(session, base, { delayMs: 420 });
        result = {
          ok: true,
          action,
          plan,
          port: plan.port,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          verification: plan.verify ? 'passed' : 'skipped',
          ...boundedProcess({ stdout: streamed.stdout, stderr: '', exitCode: 0 }),
        };
        workflow(session, `${action} succeeded (exit code 0).`, 'success');
        return result;
      }
      if (base === 'huge.bin') {
        const streamed = await streamWrite(session, base, { huge: true });
        result = {
          ok: true,
          action,
          plan,
          port: plan.port,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          verification: plan.verify ? 'passed' : 'skipped',
          ...boundedProcess({ stdout: streamed.stdout, stderr: '', exitCode: 0 }),
        };
        workflow(session, `${action} succeeded (exit code 0).`, 'success');
        return result;
      }
      const streamed = await streamWrite(session, base, { delayMs: 200 });
      result = {
        ok: true,
        action,
        plan,
        port: plan.port,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        verification: plan.verify ? 'passed' : 'skipped',
        ...boundedProcess({ stdout: streamed.stdout, stderr: '', exitCode: 0 }),
      };
      workflow(session, `${action} succeeded (exit code 0).`, 'success');
      return result;
    } finally {
      if (deviceLostReason !== null) {
        // noteDeviceLost：严格会话 -> error/offline；间歇会话 -> open/offline（waiting-device）。
        if (session.id === 'B') {
          setPresence(session, 'open', 'offline', deviceLostReason);
        } else {
          setPresence(session, 'error', 'offline', deviceLostReason);
        }
        workflow(session, deviceLostReason, 'offline');
      } else {
        setPresence(session, 'open', 'suspended');
        await sleep(120);
        setPresence(session, 'open', 'online');
        workflow(session, `Serial session resumed after ${action}.`, 'resume');
      }
    }
  }

  async function handleFlashRequest({ req, res, headers, body, sendReply }) {
    const params = body?.params && typeof body.params === 'object' ? body.params : {};
    const action = typeof params.action === 'string' ? params.action : '';
    const operationIdHeader = headers['x-skylight-operation-id'];
    const operationId = typeof operationIdHeader === 'string' && operationIdHeader !== '' ? operationIdHeader : null;
    const fingerprint = JSON.stringify(params);
    const reply = (httpStatus, payload) => {
      settled = true;
      sendReply(res, httpStatus, payload);
    };
    let settled = false;
    let cancelRequested = false;
    res.on('close', () => {
      if (!settled) {
        cancelRequested = true;
        record({ event: 'flash.cancel.requested', operationId, action });
      }
    });

    if (!['probe', 'plan', 'flash', 'erase'].includes(action)) {
      reply(400, fail('flash/invalid-plan', 'action must be one of probe, plan, flash, erase'));
      return;
    }
    if (action === 'erase' || action === 'probe') {
      reply(400, fail('flash/invalid-plan', `fixture does not implement ${action} (Rune B5 UI only sends plan/flash)`));
      return;
    }
    if (action === 'flash' && (typeof params.firmwarePath !== 'string' || params.firmwarePath === '')) {
      reply(400, fail('flash/invalid-plan', 'flash requires firmwarePath and offset'));
      return;
    }
    if (typeof params.offset !== 'string' || params.offset === '') {
      reply(400, fail('flash/invalid-plan', 'flash requires firmwarePath and offset'));
      return;
    }

    if (operationId !== null) {
      const existing = ops.get(operationId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          reply(400, fail('session/validation-failed', 'operation id reused with different params', {
            operationId,
            reason: 'operation-mismatch',
          }));
          return;
        }
        if (existing.status === 'running') {
          reply(400, fail('session/already-active', `operation ${operationId} is still in progress`, {
            operationId,
            reason: 'operation-in-progress',
          }));
          return;
        }
        record({ event: 'flash.replayed', operationId, action, outcome: existing.payload?.ok === true ? 'ok' : existing.payload?.error?.code });
        reply(existing.httpStatus, existing.payload);
        return;
      }
    }
    if (inFlight !== null) {
      reply(400, fail('flash/port-busy', `another flash is already in flight (${inFlight})`));
      return;
    }

    const operation = { status: 'running', fingerprint };
    if (operationId !== null) {
      remember(operationId, { fingerprint, status: 'running', payload: null, httpStatus: 400 });
    }
    inFlight = operationId ?? `${action}@${Date.now()}`;
    const cancelledResult = () => ({
      ok: false,
      error: {
        code: 'session/aborted',
        message: 'operation cancelled',
        details: { reason: 'caller', ...(operationId !== null ? { operationId } : {}) },
      },
      cancelled: true,
    });
    let httpStatus = 400;
    let payload;
    try {
      const session = activeSerial();
      if (action === 'plan') {
        ({ httpStatus, payload } = await runPlan(session, params));
      } else {
        payload = await runFlash({
          action,
          params,
          session,
          operationId,
          isCancelled: () => cancelRequested,
          cancelledResult,
        });
        httpStatus = payload?.ok === true ? 200 : 400;
      }
    } catch (error) {
      payload = fail('flash/write-failed', error instanceof Error ? error.message : String(error));
      httpStatus = 400;
    } finally {
      inFlight = null;
      if (operationId !== null) {
        remember(operationId, { fingerprint, status: 'settled', payload, httpStatus });
      }
      const active = activeSerial();
      record({
        event: 'flash.settled',
        operationId,
        action,
        httpStatus,
        outcome: payload?.ok === true ? 'ok' : payload?.error?.code ?? 'unknown',
        cancelled: payload?.cancelled === true,
        cancelRequested,
        ...(active === null ? {} : { sessionId: active.id, sessionState: active.state, sessionPresence: active.presence }),
        ...(payload?.outputTruncated === true
          ? { outputTruncated: true, outputOmittedChars: payload.outputOmittedChars ?? 0 }
          : {}),
      });
    }
    reply(httpStatus, payload);
  }

  return { handleFlashRequest };
}
