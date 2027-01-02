import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mcpProjectKeyProblem } from './project-scope.js';
import {
  BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION,
} from './bench-audit-actions.js';
import {
  LOGIC_TOOL_ACTIONS, LOGIC_SESSION_ACTIONS, LOGIC_CAPTURE_ACTIONS,
  LOGIC_READ_ACTIONS, LOGIC_EDGES_ACTIONS,
} from './logic-contract.js';

const writes = new Set(['bench.bind', 'bench.unbind']);
const selectors = new Map();
for (const action of [BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION, ...writes]) {
  selectors.set(action, Object.freeze({ action }));
}
for (const [action, operations] of [
  [LOGIC_TOOL_ACTIONS.logic_session, LOGIC_SESSION_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_capture, LOGIC_CAPTURE_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_read, LOGIC_READ_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_edges, LOGIC_EDGES_ACTIONS],
]) {
  for (const operation of operations) selectors.set(action + ' ' + operation, Object.freeze({ action, operation }));
}

export function shellSelector(action, operation) {
  if (typeof action !== 'string' || (operation !== undefined && typeof operation !== 'string')) return null;
  const selector = selectors.get(operation === undefined ? action : action + ' ' + operation);
  return selector?.action === action && selector.operation === operation ? selector : null;
}

let owner;
let generation = 0;
let isolationFailed = false;

// Host-only. Require an immutable installation including DLLs and a synchronous
// process-wide exclusion window for all inheriting launches. currentProject()
// is a stable local snapshot, invalidated synchronously even on switch-back.
// prepare is read-only. commit starts the
// scoped handler synchronously. Each later effect must check isCurrent again.
export function createBenchShellPipe({
  installRoot, sha256, trustedInstall, withExclusiveLaunch, currentProject,
  createGrants, createBinding, prepare, authorizeDevice, commit, bindWrites = false, onInvalidAction, publish,
}) {
  let active;
  let halted = false;
  function open(...args) {
    if (isolationFailed || halted || args.length || owner || !Number.isSafeInteger(generation + 1)
        || [prepare, createGrants, createBinding, commit].some(fn => typeof fn !== 'function')) {
      throw new Error('shell launch denied');
    }
    const connection = Object.freeze({});
    owner = connection;
    let transport;
    let subscription;
    let timer;
    const controller = new AbortController();
    const closed = Promise.withResolvers();
    function stop(reason) {
      if (owner !== connection || controller.signal.aborted) return;
      clearInterval(timer);
      subscription?.[Symbol.dispose]();
      controller.abort(reason);
      try { transport?.dispose(); } catch { isolationFailed = true; }
      if (isolationFailed) {
        closed.resolve('cleanup-unconfirmed');
        return;
      }
      active = owner = undefined;
      closed.resolve(reason);
    }
    try {
      const snapshot = currentProject();
      const { projectKey, folder, signal, expiresAt } = snapshot;
      if (!Object.isFrozen(snapshot) || Object.getPrototypeOf(snapshot) !== Object.prototype
          || Reflect.ownKeys(snapshot).some(k => !['projectKey', 'folder', 'signal', 'expiresAt'].includes(k)
            || !Object.hasOwn(Object.getOwnPropertyDescriptor(snapshot, k), 'value'))
          || mcpProjectKeyProblem(projectKey) || projectKey !== projectKey.trim()
          || !(signal instanceof AbortSignal) || !path.isAbsolute(folder)
          || (expiresAt !== undefined && !Number.isSafeInteger(expiresAt))) throw new Error('invalid project');
      const deadline = expiresAt === undefined ? Infinity : performance.now() + (expiresAt - Date.now());
      const initial = statSync(folder, { bigint: true });
      if (!initial.ino || !initial.isDirectory()) throw new Error('invalid folder');
      function denied() {
        if (halted || owner !== connection || controller.signal.aborted) return 'closed';
        if (signal.aborted || currentProject() !== snapshot || snapshot.projectKey !== projectKey
            || snapshot.folder !== folder || snapshot.signal !== signal || snapshot.expiresAt !== expiresAt
            || realpathSync.native(folder) !== folder) return 'revoked';
        const live = statSync(folder, { bigint: true });
        if (live.dev !== initial.dev || live.ino !== initial.ino || live.birthtimeNs !== initial.birthtimeNs
            || !live.isDirectory()) return 'revoked';
        if (Date.now() >= expiresAt || performance.now() >= deadline) return 'expired';
        if (signal.aborted || halted || owner !== connection || controller.signal.aborted) return 'closed';
        return transport?.status();
      }
      const image = path.join(installRoot, 'SkylightShell.exe');
      let launching = true;
      try {
        const exclusive = withExclusiveLaunch(() => {
          if (!launching || transport || denied() || !/^[A-Za-z]:\\/.test(installRoot)
              || realpathSync.native(installRoot) !== installRoot || realpathSync.native(image) !== image
              || trustedInstall(image) !== true || denied()) throw new Error('launch denied');
          transport = launchShellPipe(image, installRoot, sha256);
        });
        if (exclusive !== true || !transport || denied()) throw new Error('unverified launch');
      } finally {
        launching = false;
      }
      const session = Object.freeze({
        kind: 'shell', actor: 'human', projectKey, folder, pid: transport.pid,
        generation: ++generation, signal: controller.signal,
      });
      let pending = '';
      let activeCheck;
      let sequence = 0;
      let lastFrame;
      function current() {
        try {
          const reason = denied();
          if (reason) stop(reason);
          return !reason;
        } catch {
          stop('unavailable');
          return false;
        }
      }
      // One gate per frame. Never reuse a captured connection lookup for a
      // later request, even within the same process and project generation.
      async function dispatch(selector) {
        const write = writes.has(selector.action);
        let bound;
        let committing = false;
        const isCurrent = () => activeCheck === authorized && current();
        const request = Object.freeze({ connection, session, selector });
        const pipe = Object.freeze({
          hostCreated: true, privatePipe: true, sameUser: true, sameLoginSession: true,
          session, request, isCurrent,
        });
        const authenticatedPipe = peer => peer === connection && isCurrent() ? pipe : null;
        activeCheck = authorized;
        const gate = createGrants({ connection, selector, authenticatedPipe });
        function authorized() {
          if (!isCurrent()) return false;
          const check = write ? gate.hasWriteAccess : gate.hasAccess;
          if (bound && check(session, bound) === true && isCurrent()) return true;
          stop('revoked');
          return false;
        }
        function context() {
          return Object.freeze({
            ...bound, connection, selector, pid: session.pid, isCurrent: authorized,
            // Invoke once at the final synchronous effect inside device/CAS guards.
            start: effect => committing && authorized() && gate.commit(connection, bound, effect),
          });
        }
        async function finish(ctx, prepared) {
          if (!authorized()) return false;
          committing = true;
          try {
            const result = await commit(ctx, prepared);
            return authorized() && result;
          } finally { committing = false; }
        }
        if (write && !bindWrites) {
          bound = Object.freeze({ ...selector, projectKey, generation: session.generation, signal: session.signal });
          if (!authorized()) return;
          const ctx = context();
          const prepared = await prepare(ctx);
          await finish(ctx, prepared);
        } else {
          // The binding owns the context identity used by the one-use grant.
          const binding = createBinding({
            authenticatedShell: gate.authenticatedShell,
            hasAccess(candidate, candidateContext) {
              if (candidate !== session || (bound && bound !== candidateContext)) return false;
              bound = candidateContext;
              return authorized();
            },
          });
          const ticket = binding.capture(connection, selector);
          if (!ticket || !authorized()) return stop('revoked');
          const ctx = context();
          const result = await binding.run(connection, ticket, {
            prepare: () => authorized() && prepare(ctx),
            authorizeDevice,
            commit: (_, prepared) => finish(ctx, prepared),
          });
          if (publish && authorized()) publish(ctx, result);
        }
        if (authorized()) activeCheck = undefined;
      }
      function poll() {
        try {
          if (activeCheck ? !activeCheck() : !current()) return;
          const chunk = transport.readAvailable();
          if (chunk === null) return stop('protocol');
          pending += chunk;
          if (pending.length > 1024) return stop('protocol');
          // A pipe read may coalesce retries with the next frame. Consume
          // only byte-identical retries, never mint a replacement grant.
          while (lastFrame && pending.startsWith(lastFrame)) pending = pending.slice(lastFrame.length);
          if (activeCheck && !lastFrame.startsWith(pending)) return stop('protocol');
          const end = pending.indexOf('\n');
          if (end < 0) return;
          // The wire counter only orders frames within this pipe. It never
          // supplies the request identity used by the Host grant registry.
          const match = /^([1-9][0-9]{0,14}) (.+)$/.exec(pending.slice(0, end));
          const selector = match && selectors.get(match[2]);
          if (!selector) {
            try { onInvalidAction?.(session); } finally { stop('protocol'); }
            return;
          }
          const next = Number(match[1]);
          if (activeCheck || next !== sequence + 1) return stop('protocol');
          lastFrame = pending.slice(0, end + 1);
          while (pending.startsWith(lastFrame)) pending = pending.slice(lastFrame.length);
          if (!lastFrame.startsWith(pending)) return stop('protocol');
          sequence = next;
          dispatch(selector).catch(() => stop('handler-failed'));
        } catch { stop('unavailable'); }
      }
      active = stop;
      subscription = addAbortListener(signal, () => stop('revoked'));
      transport.resume();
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
export function launchProductShell(directory) {
  return launchShellPipe(path.join(directory, '明窗.exe'), directory, null, true);
}

function launchShellPipe(image, directory, sha256, duplex = false) {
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
  const resume = fn('uint32 ResumeThread(uint64)');
  const openFile = fn('uint64 CreateFileW(str16, uint32, uint32, void*, uint32, uint32, void*)');
  const queryImage = fn('int QueryFullProcessImageNameW(uint64, uint32, void*, void*)');
  const self = fn('uint64 GetCurrentProcess()');
  const security = koffi.load('advapi32.dll');
  const openToken = security.func('int OpenProcessToken(uint64, uint32, void*)');
  const tokenInfo = security.func('int GetTokenInformation(uint64, int, void*, uint32, void*)');
  const equalSid = security.func('int EqualSid(uint64, uint64)');
  const close = fn('int CloseHandle(uint64)');
  const wait = fn('uint32 WaitForSingleObject(uint64, uint32)');
  const peek = fn('int PeekNamedPipe(uint64, void*, uint32, void*, void*, void*)');
  const read = fn('int ReadFile(uint64, void*, uint32, void*, void*)');
  const write = fn('int WriteFile(uint64, void*, uint32, void*, void*)');
  const input = Buffer.alloc(8), replies = Buffer.alloc(8);
  const urgent = Buffer.alloc(8), alerts = Buffer.alloc(8);
  const reader = Buffer.alloc(8);
  const pinned = Buffer.alloc(8);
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
  function identity(processHandle) {
    const token = Buffer.alloc(8);
    check(openToken(processHandle, 8, token)); // TOKEN_QUERY
    try {
      const query = type => {
        const result = Buffer.alloc(256);
        check(tokenInfo(token.readBigUInt64LE(), type, result, result.length, size));
        return result;
      };
      return {
        user: query(1), // TOKEN_USER contains a pointer into this buffer
        logon: query(10).readBigUInt64LE(8), // TOKEN_STATISTICS.AuthenticationId
        desktopSession: query(12).readUInt32LE(), // TokenSessionId
      };
    } finally { release(token); }
  }
  function dispose() {
    release(job); // KILL_ON_JOB_CLOSE, including unexpected Host exit
    release(info, 8);
    release(reader);
    release(replies);
    release(alerts);
    const child = info.readBigUInt64LE();
    const exited = !child || wait(child, 1000) === 0;
    release(info);
    release(pinned);
    if (!exited) isolationFailed = true;
  }

  try {
    // Deny replacement or writing through another handle from hash to exit.
    const file = BigInt(openFile(image, 0x80000000, 1, null, 3, 0, null));
    check(file !== 0xffffffffffffffffn && file !== 0n);
    pinned.writeBigUInt64LE(file);
    if (!duplex) check(createHash('sha256').update(readFileSync(image)).digest('hex') === sha256);
    const host = identity(self());
    check(pipe(reader, writer, null, 4096));
    if (duplex) {
      check(pipe(input, replies, null, 65536));
      check(pipe(alerts, urgent, null, 4096));
    }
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
      const handles = duplex ? Buffer.concat([writer, input, urgent]) : writer;
      check(update(attributes, 0, 0x20002, handles, handles.length, null, null));
      check(update(attributes, 0, 0x2000e, startup.subarray(112), 4, null, null));
      check(update(attributes, 0, 0x2000d, job, 8, null, null));
      startup.writeUInt32LE(112);
      startup.writeUInt32LE(0x100, 60); // STARTF_USESTDHANDLES, stdout only
      startup.writeBigUInt64LE(writer.readBigUInt64LE(), 88);
      if (duplex) {
        startup.writeBigUInt64LE(input.readBigUInt64LE(), 80);
        startup.writeBigUInt64LE(urgent.readBigUInt64LE(), 96);
        check(inherit(input.readBigUInt64LE(), 1, 1));
        check(inherit(urgent.readBigUInt64LE(), 1, 1));
      }
      startup.writeBigUInt64LE(koffi.address(attributes), 104);
      check(inherit(writer.readBigUInt64LE(), 1, 1));
      // EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
      const command = duplex ? Buffer.from('"'+ image + '" --private-shell\0', 'utf16le') : null;
      check(start(image, command, null, null, 1, 0x00080404, Buffer.alloc(4), directory, startup, info));
    } finally {
      release(writer); release(input); release(urgent);
      free(attributes);
    }
    const child = identity(info.readBigUInt64LE());
    check(equalSid(host.user.readBigUInt64LE(), child.user.readBigUInt64LE()));
    check(host.logon === child.logon && host.desktopSession === child.desktopSession);
    const actual = Buffer.alloc(65536);
    size.writeUInt32LE(actual.length / 2);
    check(queryImage(info.readBigUInt64LE(), 0, actual, size));
    check(actual.toString('utf16le', 0, size.readUInt32LE() * 2) === image);
    check(!isolationFailed);
    return {
      pid: info.readUInt32LE(16),
      resume() {
        check(resume(info.readBigUInt64LE(8)) === 1);
        release(info, 8);
        check(!isolationFailed);
      },
      dispose() { dispose(); return !isolationFailed; },
      status() {
        if (wait(info.readBigUInt64LE(), 0) !== 258) return 'exit';
        if (!peek(reader.readBigUInt64LE(), null, 0, null, available, null)) return 'disconnect';
        return null;
      },
      readChunk(stop) {
        const handle = (stop ? alerts : reader).readBigUInt64LE();
        check(peek(handle, null, 0, null, available, null));
        const count = Math.min(65536, available.readUInt32LE());
        if (!count) return null;
        const data = Buffer.alloc(count);
        check(read(handle, data, count, available, null));
        return data.subarray(0, available.readUInt32LE());
      },
      send(data) {
        const sent = Buffer.alloc(4);
        return new Promise((resolve, reject) => {
          write.async(replies.readBigUInt64LE(), data, data.length, sent, null, (error, ok) => {
            if (error || !ok || sent.readUInt32LE() !== data.length) reject(new Error('reply failed'));
            else resolve();
          });
        });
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
    release(writer); release(input); release(urgent);
    dispose();
    throw error;
  }
}
