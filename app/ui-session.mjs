import { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { shellHandlers } from '../host/ui-operations.js';
import { createShellProjectGrants } from '../host/shell-project-grants.js';
import { auditRejectedSelector, createShellProjectBinding } from '../host/shell-project-binding.js';

const denied = Object.freeze({ ok: false, error: { code: 'session/scope-required' } });
const lifetime = 5 * 60_000;
const record = Object.freeze({ kind: 'shell' });
const scope = projectKey => ({ level: 'project', projectKey });
const object = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

// The launch secret is delivered once to Rune on stdin. It is never registered
// with the ordinary Host token registry or written into discovery.
export function createUiSession(options) {
  const { projects, audit, controlAuthorizer, policy, now } = options;
  const handlers = shellHandlers(options);
  let connection, selected, serial = 0, halted = false, busy = false;
  let emergency;
  async function bounded(task, pending = false) {
    let timer;
    try {
      return await Promise.race([task, new Promise(resolve => {
        timer = setTimeout(() => resolve(pending), 250);
      })]);
    } finally { clearTimeout(timer); }
  }
  let cleanup = Promise.resolve(true);
  const allowed = ctx => !ctx.signal.aborted && !controlAuthorizer.isRevoked(scope(ctx.projectKey), record);
  function revoke() {
    serial++;
    const old = selected;
    selected = null;
    if (old) {
      old.controller.abort();
      // Close owned leases immediately. Check again after an in-flight open
      // settles, since it may have acquired a transport before cancellation.
      const release = () => handlers.cleanup(old.session);
      cleanup = Promise.all([cleanup, Promise.resolve().then(release), old.operation])
        .then(([prior, released]) => prior && released && (!old.operation || release())).catch(() => false);
    }
    return cleanup;
  }
  function detach(peer) {
    if (peer !== connection) return;
    clearInterval(peer.timer);
    connection = null;
    revoke();
  }
  const offChange = projects.onChanging(revoke);
  const offRevoke = controlAuthorizer.onRevoke(() => {
    if (selected && !allowed(selected.session)) revoke();
  });
  function attach(child) {
    if (halted || connection || !(child instanceof ChildProcess) || !child.pid || child.exitCode !== null
      || child.signalCode !== null || !child.stdin?.writable) throw new Error('UI launch denied');
    const peer = { pid: child.pid, token: randomBytes(32).toString('base64url'), expires: now() + lifetime };
    connection = peer;
    child.once('exit', () => detach(peer));
    peer.timer = setInterval(() => {
      if (now() >= peer.expires) detach(peer);
      else if (selected && !selected.valid()) revoke();
    }, 1000).unref();
    return peer.token;
  }
  function authenticated(token) {
    if (!connection || token !== connection.token) return false;
    if (now() >= connection.expires) { detach(connection); return false; }
    return true;
  }
  const current = state => !halted && selected === state && connection === state.peer
    && now() < connection.expires && !projects.changing && allowed(state.session);
  function grants(state, selector, active = () => true) {
    const { peer, session, rows } = state;
    const request = Object.freeze({ connection: peer, session, selector });
    const admission = Object.freeze({ hostCreated: true, request, session, isCurrent: () => active() && current(state) });
    return createShellProjectGrants({ connection: peer, selector,
      authenticatedRequest: candidate => candidate === peer ? admission : null, registeredProjects: () => rows });
  }
  async function select(peer, key) {
    const drained = revoke();
    const generation = serial;
    if (!await bounded(drained)) return denied;
    const rows = Object.freeze((await projects.list()).filter(p => !p.legacy).map(({ key, folders }) =>
      Object.freeze({ key, folders: Object.freeze([...folders]) })));
    const row = rows.find(p => p.key === key);
    if (generation !== serial || connection !== peer || halted || row?.folders.length !== 1) return denied;
    const controller = new AbortController();
    const session = Object.freeze({ ...record, actor: 'human', pid: peer.pid, projectKey: key,
      folder: row.folders[0], signal: controller.signal, generation });
    const state = { peer, session, rows, controller };
    selected = state;
    const gate = grants(state, Object.freeze({ action: 'bench.list' }));
    state.valid = () => gate.authenticatedShell(peer) === session;
    if (!state.valid()) { revoke(); return denied; }
    return { ok: true, value: { generation, projectKey: key } };
  }
  async function dispatch(token, frame) {
    if (!authenticated(token) || halted || !object(frame) || !object(frame.params)
      || Object.keys(frame).some(k => !['action','params','generation'].includes(k))) return denied;
    const peer = connection;
    const { action, generation, params } = frame;
    if (action === 'projects' && generation === 0 && !Object.keys(params).length) {
      const rows = await projects.list();
      return authenticated(token) && !halted ? { ok: true, value: { projects: rows } } : denied;
    }
    if (action === 'select' && generation === 0 && Object.keys(params).length === 1) {
      return select(peer, params.key).catch(() => denied);
    }
    const state = selected;
    if (!state || busy || generation !== state.session.generation || !state.valid()) return denied;
    const { session } = state;
    const reject = () => { auditRejectedSelector(audit, session); return denied; };
    if (typeof action !== 'string' || (action === 'logic.capture' && params.action === 'stop')) return reject();
    const project = action.startsWith('bench.') ? 'project' : 'projectKey';
    if (params[project] !== session.projectKey) return reject();
    const args = { ...params };
    delete args[project];
    delete args.action;
    if (['project','projectKey','agent','scope','client','root','token','kind','actor'].some(k => Object.hasOwn(args, k))) return reject();
    const selector = Object.freeze({ action, operation: params.action });
    let active = true;
    const gate = grants(state, selector, () => active && state.valid());
    const hasAccess = ['bench.bind', 'bench.unbind'].includes(action) ? gate.hasWriteAccess : gate.hasAccess;
    const binding = createShellProjectBinding({ authenticatedShell: gate.authenticatedShell,
      hasAccess, audit, bindWrites: policy.benchBind, projects });
    if (!gate.authenticatedShell(peer)) return reject();
    const ticket = binding.capture(peer, selector);
    if (!ticket) return denied;
    busy = true;
    try {
      return await binding.run(peer, ticket, {
        prepare: () => Object.freeze(args), authorizeDevice: allowed,
        commit(context, input) {
          const isCurrent = () => hasAccess(session, context);
          const start = effect => isCurrent() && gate.commit(peer, context, effect);
          const operation = handlers.commit(Object.freeze({ ...context, pid: peer.pid, isCurrent, start,
            grant: { gate, connection: peer, context } }), input);
          // Enumeration can stall independently of closing the owned device.
          if (action !== 'bench.list' && !(action === 'logic.session' && selector.operation === 'list')) {
            state.operation = operation;
          }
          return operation;
        },
      });
    } finally { active = false; busy = false; }
  }
  async function stop(token) {
    if (!authenticated(token)) return denied;
    if (!emergency) {
      halted = true;
      const session = selected?.session;
      const pid = connection.pid;
      const drained = revoke();
      const sessionId = 'ui-stop-' + serial;
      const log = reason => {
        const failed = reason === 'unconfirmed';
        try {
          Promise.resolve(audit?.recordBestEffort({
            sessionId, sessionType: 'device', project: session?.projectKey ?? 'global',
            client: { kind: 'shell', pid }, action: 'shell-emergency-stop',
            outcome: failed ? 'failed' : 'succeeded', details: { reason },
            ...(failed ? { code: 'logic/state-unknown' } : {}),
          })).catch(() => {});
        } catch { /* Audit failures must not block emergency cleanup. */ }
      };
      log('accepted');
      emergency = drained.then(confirmed => {
        log(confirmed ? 'stopped' : 'unconfirmed');
        return confirmed
          ? { ok: true, value: { accepted: true, captureState: 'idle', dirty: false, stopped: true } }
          : { ok: false, error: { code: 'logic/state-unknown' },
            value: { accepted: true, captureState: 'unknown', dirty: true, stopped: false } };
      });
    }
    return bounded(emergency, { ok: false, error: { code: 'logic/state-unknown' },
      value: { accepted: true, captureState: 'stopping', dirty: true, stopped: false } });
  }
  function dispose() {
    halted = true;
    offChange();
    offRevoke();
    if (connection) detach(connection);
    return bounded(cleanup);
  }
  return Object.freeze({ attach, dispatch, stop, dispose });
}
