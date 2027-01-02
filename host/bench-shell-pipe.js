import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mcpProjectKeyProblem } from './project-scope.js';

let owner;
let isolationFailed = false;

// Host composition only. withExclusiveLaunch must exclude all concurrent
// inheriting spawns in this process. The installed tree (including DLLs) must
// remain immutable to untrusted writers for its lifetime. No default trust.
// currentGrant returns the same Host object until scope/authority changes.
// Abort its signal synchronously on switch, revoke or emergency stop.
export function createBenchShellPipe({
  installRoot, sha256, trustedInstall, withExclusiveLaunch, currentGrant, onRequest,
}) {
  let active;
  let halted = false;
  function open(...args) {
    if (isolationFailed || halted || args.length || owner || typeof onRequest !== 'function') throw new Error('shell launch denied');
    const key = {};
    owner = key;
    let transport;
    let grant;
    let subscription;
    let timer;
    const controller = new AbortController();
    const closed = Promise.withResolvers();
    const revoked = () => stop('revoked');
    function stop(reason) {
      if (owner !== key || controller.signal.aborted) return;
      clearInterval(timer);
      subscription?.[Symbol.dispose]();
      controller.abort(reason);
      transport?.dispose();
      if (isolationFailed) {
        // Never admit another session after unconfirmed process teardown.
        closed.resolve('cleanup-unconfirmed');
        return;
      }
      active = owner = undefined;
      closed.resolve(reason);
    }
    try {
      grant = currentGrant();
      const { project, expiresAt, signal } = grant;
      if (mcpProjectKeyProblem(project) || !(signal instanceof AbortSignal)
          || !Number.isSafeInteger(expiresAt)) throw new Error('invalid grant');
      const deadline = performance.now() + (expiresAt - Date.now());
      function denied() {
        if (halted || owner !== key || controller.signal.aborted) return 'closed';
        if (Date.now() >= expiresAt || performance.now() >= deadline) return 'expired';
        if (signal.aborted || currentGrant() !== grant || grant.project !== project
            || grant.signal !== signal || grant.expiresAt !== expiresAt) return 'revoked';
        return transport?.status();
      }
      const image = path.join(installRoot, 'SkylightShell.exe');
      if (!/^[A-Za-z]:\\/.test(installRoot) || realpathSync.native(installRoot) !== installRoot
          || realpathSync.native(image) !== image || trustedInstall(image) !== true
          || createHash('sha256').update(readFileSync(image)).digest('hex') !== sha256
          || denied()) throw new Error('unverified launch');
      let launching = true;
      try {
        withExclusiveLaunch(() => {
          if (!launching || transport || denied()) throw new Error('launch denied');
          transport = launchShellPipe(image, installRoot);
        });
      } finally {
        launching = false;
      }
      if (!transport) throw new Error('missing transport');
      const context = Object.freeze({
        project, signal: controller.signal,
        isCurrent() {
          try { return !denied(); } catch { return false; }
        },
      });
      let pending = '';
      let busy = false;
      function poll() {
        try {
          const reason = denied();
          if (reason) return stop(reason);
          const chunk = transport.readAvailable();
          if (chunk === null) return stop('protocol');
          pending += chunk;
          if (pending.length > 1024) return stop('protocol');
          const end = pending.indexOf('\n');
          if (busy || end < 0) return;
          // Host-defined numbered choices only. No generic action, credentials,
          // caller identity, project, event envelope or external dispatch entry.
          const match = /^request ([1-9][0-9]{0,5})$/.exec(pending.slice(0, end));
          if (!match) return stop('protocol');
          pending = pending.slice(end + 1);
          if (!context.isCurrent()) return stop('invalidated');
          busy = true;
          Promise.resolve(onRequest(Number(match[1]), context)).then(
            () => { busy = false; }, () => stop('handler-failed'),
          );
        } catch { stop('unavailable'); }
      }
      active = stop;
      subscription = addAbortListener(signal, revoked);
      timer = setInterval(poll, 10);
      poll();
      return Object.freeze({ closed: closed.promise, close: () => stop('closed') });
    } catch {
      stop('denied');
      throw new Error('shell launch denied');
    }
  }
  function emergencyStop() {
    halted = true;
    active?.('emergency-stop');
  }
  return Object.freeze({ open, emergencyStop });
}

// Windows x64 only. Keep the anonymous pipe and process handle together.
// No PID lookup, shell, inherited environment, named listener or spawn fallback.
function launchShellPipe(image, directory) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('unsupported shell isolation');
  const koffi = createRequire(import.meta.url)('koffi');
  const kernel = koffi.load('kernel32.dll');
  const fn = signature => kernel.func(signature);
  const pipe = fn('int CreatePipe(void*, void*, void*, uint32)');
  const inherit = fn('int SetHandleInformation(uint64, uint32, uint32)');
  const init = fn('int InitializeProcThreadAttributeList(void*, uint32, uint32, void*)');
  const update = fn('int UpdateProcThreadAttribute(void*, uint32, uint64, void*, uint64, void*, void*)');
  const free = fn('void DeleteProcThreadAttributeList(void*)');
  const createJob = fn('uint64 CreateJobObjectW(void*, void*)');
  const limit = fn('int SetInformationJobObject(uint64, int, void*, uint32)');
  const start = fn('int CreateProcessW(str16, void*, void*, void*, int, uint32, void*, str16, void*, void*)');
  const close = fn('int CloseHandle(uint64)');
  const wait = fn('uint32 WaitForSingleObject(uint64, uint32)');
  const peek = fn('int PeekNamedPipe(uint64, void*, uint32, void*, void*, void*)');
  const read = fn('int ReadFile(uint64, void*, uint32, void*, void*)');
  const reader = Buffer.alloc(8);
  const writer = Buffer.alloc(8);
  const job = Buffer.alloc(8);
  const info = Buffer.alloc(24);
  const size = Buffer.alloc(8);
  const available = Buffer.alloc(4);
  const check = ok => { if (!ok) throw new Error('shell isolation unavailable'); };
  function release(slot, offset = 0) {
    const handle = slot.readBigUInt64LE(offset);
    if (handle) {
      if (!close(handle)) isolationFailed = true;
      slot.writeBigUInt64LE(0n, offset);
    }
  }
  function dispose() {
    release(job); // KILL_ON_JOB_CLOSE, including unexpected Host exit
    release(reader);
    const child = info.readBigUInt64LE();
    const exited = !child || wait(child, 1000) === 0;
    release(info);
    if (!exited) isolationFailed = true;
  }

  try {
    check(pipe(reader, writer, null, 4096));
    job.writeBigUInt64LE(BigInt(createJob(null, null)));
    check(job.readBigUInt64LE());
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(0x2000, 16);
    check(limit(job.readBigUInt64LE(), 9, limits, limits.length));

    init(null, 3, 0, size);
    check(size.readUInt32LE() > 0);
    const attributes = Buffer.alloc(size.readUInt32LE());
    check(init(attributes, 3, 0, size));
    try {
      const startup = Buffer.alloc(116); // STARTUPINFOEXW + policy DWORD
      startup.writeUInt32LE(1, 112);
      // HANDLE_LIST, CHILD_PROCESS_POLICY and JOB_LIST apply atomically at creation.
      check(update(attributes, 0, 0x20002, writer, 8, null, null));
      check(update(attributes, 0, 0x2000e, startup.subarray(112), 4, null, null));
      check(update(attributes, 0, 0x2000d, job, 8, null, null));
      startup.writeUInt32LE(112);
      startup.writeUInt32LE(0x100, 60); // STARTF_USESTDHANDLES, stdout only
      startup.writeBigUInt64LE(writer.readBigUInt64LE(), 88);
      startup.writeBigUInt64LE(koffi.address(attributes), 104);
      check(inherit(writer.readBigUInt64LE(), 1, 1));
      // EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT
      check(start(image, null, null, null, 1, 0x00080400, Buffer.alloc(4), directory, startup, info));
    } finally {
      release(writer);
      free(attributes);
      release(info, 8);
    }
    check(!isolationFailed);
    return {
      dispose,
      status() {
        if (wait(info.readBigUInt64LE(), 0) !== 258) return 'exit';
        if (!peek(reader.readBigUInt64LE(), null, 0, null, available, null)) return 'disconnect';
        return null;
      },
      readAvailable() {
        const count = available.readUInt32LE();
        if (!count) return '';
        if (count > 1024) return null;
        const data = Buffer.alloc(count);
        // One reader. Only consume bytes already reported by PeekNamedPipe.
        check(read(reader.readBigUInt64LE(), data, count, available, null));
        check(available.readUInt32LE() === count);
        return data.toString('latin1');
      },
    };
  } catch (error) {
    release(writer);
    dispose();
    throw error;
  }
}
