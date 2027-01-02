import { fork } from 'node:child_process';
import { join } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { payload, protectedProjects } from './shell-install.mjs';
import { shellHandlers } from '../host/private-shell.js';
import { shellSelector } from '../host/bench-shell-pipe.js';
import { createShellProjectGrants } from '../host/shell-project-grants.js';
import { auditRejectedSelector, createShellProjectBinding } from '../host/shell-project-binding.js';

let owner, poisoned = false;
const denied = Object.freeze({ ok: false, error: { code: 'session/scope-required' } });
const identity = folder => {
  if (realpathSync.native(folder) !== folder) throw new Error('redirected project');
  const st = statSync(folder, { bigint: true });
  if (!st.ino || !st.isDirectory()) throw new Error('invalid project');
  return [st.dev, st.ino, st.birthtimeNs].join('/');
};

export function createProductShell(options) {
  const { audit, policy, controlAuthorizer, projects } = options;
  let broker, halted = false, selected, serial = 0, cleanup = Promise.resolve(true);
  const record = Object.freeze({ kind: 'shell' });
  const scope = key => ({ level: 'project', projectKey: key });
  const allowed = ctx => !ctx.signal.aborted && !controlAuthorizer.isRevoked(scope(ctx.projectKey), record);
  const handlers = shellHandlers({ ...options, source: { authorizeDevice: allowed, cleanup() {} } });
  function revoke() {
    const old = selected;
    selected = null;
    if (!old) return cleanup;
    clearInterval(old.watch);
    old.controller.abort();
    cleanup = Promise.all([cleanup, Promise.resolve().then(() => handlers.cleanup(old.session)), old.pending, old.operation])
      .then(([previous, released]) => previous && released, () => false);
    cleanup.then(ok => { if (!ok) poisoned = true; });
    return cleanup;
  }
  const unsubscribe = controlAuthorizer.onRevoke(({ projectKey }) => {
    if (selected?.session.projectKey === projectKey && !allowed(selected.session)) revoke();
  });
  const changing = projects.onChanging(() => { serial++; revoke(); });

  async function open() {
    if (owner || halted || poisoned) throw new Error('private shell unavailable');
    const connection = Object.freeze({});
    owner = connection;
    let catalog;
    try {
      catalog = await protectedProjects();
      if (halted) throw new Error('stopped');
      broker = fork(join(payload, 'host', 'shell-broker.js'), [], {
        cwd: payload, env: { SystemRoot: 'C:\\Windows' }, execArgv: ['--no-global-search-paths'], windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch (err) {
      owner = undefined;
      throw err;
    }
    const child = broker;
    const ready = Promise.withResolvers();
    let pid, normal = 0, urgent = 0, busy = false;
    const respond = (id, generation, result, stop = false) => {
      if (child.connected) child.send({ id, generation, result, stop }, error => { if (error) close(); });
    };
    function close() {
      if (owner !== connection) return;
      revoke();
      if (child.connected) child.disconnect();
    }
    const timer = setTimeout(() => { close(); child.kill(); }, 15000);
    child.on('error', close);
    child.on('disconnect', () => { if (owner === connection) revoke(); });
    child.once('close', async code => {
      clearTimeout(timer);
      ready.reject(new Error('private launch failed'));
      const confirmed = await revoke();
      if (code !== 0 || !confirmed) poisoned = true;
      if (owner === connection) owner = broker = undefined;
    });
    const catalogIdentity = () => JSON.stringify(catalog.rows.map(row => row.folders.map(identity)));
    const current = state => {
      try {
        return !halted && owner === connection && child.connected && selected === state
          && !projects.changing && allowed(state.session) && catalog.current() && catalogIdentity() === state.identity;
      } catch { return false; }
    };
    async function select(key) {
      const generation = ++serial;
      if (!await revoke() || halted || generation !== serial || !child.connected || !catalog.current()) return denied;
      const row = catalog.rows.find(item => item.key === key);
      if (row?.folders.length !== 1 || controlAuthorizer.isRevoked(scope(key), record)) return denied;
      const folder = row.folders[0];
      const controller = new AbortController();
      const session = Object.freeze({ kind: 'shell', actor: 'human', projectKey: key, folder, pid,
        generation, signal: controller.signal });
      const state = { session, controller, identity: catalogIdentity() };
      selected = state;
      const selector = shellSelector('bench.list');
      const gate = grants(state, selector, () => current(state));
      if (!gate.authenticatedShell(connection)) { revoke(); return denied; }
      state.watch = setInterval(() => { if (selected === state && !current(state)) revoke(); }, 500).unref();
      return { ok: true, value: { generation, projectKey: key } };
    }
    function grants(state, selector, isCurrent) {
      const { session } = state;
      const request = Object.freeze({ connection, session, selector });
      const pipe = Object.freeze({ hostCreated: true, privatePipe: true, sameUser: true,
        sameLoginSession: true, request, session, isCurrent });
      return createShellProjectGrants({ connection, selector, authenticatedPipe: peer =>
        peer === connection && isCurrent() ? pipe : null, registeredProjects: () => catalog.rows });
    }
    async function execute(state, frame) {
      const { session } = state;
      const selector = shellSelector(frame.action, frame.params.action);
      if (!selector || (selector.action === 'logic.capture' && selector.operation === 'stop')) { auditRejectedSelector(audit, session); return denied; }
      const writing = ['bench.bind', 'bench.unbind'].includes(selector.action);
      const args = { ...frame.params };
      const project = selector.action.startsWith('bench.') ? 'project' : 'projectKey';
      if (args[project] !== session.projectKey) return denied;
      delete args[project];
      delete args.action;
      if (['project','projectKey','agent','scope','client','root','token'].some(k => Object.hasOwn(args, k))) return denied;
      let active = true;
      const gate = grants(state, selector, () => active && current(state));
      const hasAccess = writing ? gate.hasWriteAccess : gate.hasAccess;
      const binding = createShellProjectBinding({
        authenticatedShell: gate.authenticatedShell, hasAccess, audit, bindWrites: policy.benchBind,
        projects: { list: () => catalog.rows },
      });
      const ticket = binding.capture(connection, selector);
      if (!ticket) return denied;
      try {
        return await binding.run(connection, ticket, {
          prepare: () => Object.freeze(args), authorizeDevice: allowed,
          commit(context, input) {
            const isCurrent = () => hasAccess(session, context);
            const start = effect => isCurrent() && gate.commit(connection, context, effect);
            state.operation = handlers.commit(Object.freeze({ ...context, pid, isCurrent, start }), input);
            return state.operation;
          },
        });
      } finally { active = false; }
    }
    async function receive({ body, stop }) {
      const frame = JSON.parse(body);
      const { id, generation, action, params } = frame;
      if (!Number.isSafeInteger(id) || id !== (stop ? ++urgent : ++normal)
          || !Number.isSafeInteger(generation) || !params || Object.getPrototypeOf(params) !== Object.prototype
          || Object.keys(frame).some(k => !['id','generation','action','params'].includes(k))) return close();
      if (stop) {
        if (action !== 'stop' || Object.keys(params).length) return close();
        halted = true;
        const drained = revoke();
        respond(id, generation, { ok: true, value: { accepted: true } }, true);
        const confirmed = await drained;
        return respond(id, generation, confirmed
          ? { ok: true, value: { captureState: 'idle', dirty: false, stopped: true } }
          : { ok: false, error: { code: 'logic/state-unknown' } }, true);
      }
      if (halted) return respond(id, generation, denied);
      if (action === 'select') {
        if (generation !== 0 || Object.keys(params).length !== 1) return respond(id, generation, denied);
        const result = await select(params.key).catch(() => denied);
        return respond(id, generation, result);
      }
      const state = selected;
      if (busy || !state || generation !== state.session.generation || !current(state)) {
        return respond(id, generation, denied);
      }
      busy = true;
      try {
        state.pending = execute(state, frame);
        const result = await state.pending;
        respond(id, generation, current(state) ? result : denied);
      } finally { busy = false; }
    }
    child.on('message', message => {
      if (!pid) {
        if (!Number.isSafeInteger(message.pid) || message.pid <= 0) return close();
        pid = message.pid;
        clearTimeout(timer);
        respond(0, 0, { ok: true, value: { projects: catalog.rows, discovery: options.discovery } });
        ready.resolve({ pid });
      } else receive(message).catch(close);
    });
    return ready.promise;
  }
  return Object.freeze({
    open, invalidate: revoke,
    emergencyStop() {
      halted = true;
      unsubscribe();
      changing();
      const drained = revoke();
      if (broker?.connected) broker.disconnect();
      return drained;
    },
  });
}
