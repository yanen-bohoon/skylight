import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';

/** Minimal session the service can register and describe. */
class FakeSession {
  constructor(options) {
    this.options = options;
    this.state = 'connected';
  }

  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      kind: 'native',
      state: this.state,
    };
  }

  getState() {
    return this.state;
  }

  async open() {}

  async close() {}

  subscribe() {
    return () => {};
  }
}

const workspace = 'C:\\work\\a';

test('service: a record opened for a caller session carries that caller project', async () => {
  const service = new SerialLogService({ createSession: (options) => new FakeSession(options) });
  service.setCallerScopeResolver((dshSessionId) => (dshSessionId === 's1' ? workspace : null));

  await service.open({ path: 'COM1', baudRate: 115200, dshSessionId: 's1' });

  const [session] = service.listSessions({ scope: GLOBAL });
  assert.equal(session.project, workspace, '落盘键仍叫 projectKey，出口统一叫 project（§3.1）');

  service.dispose();
});

test('service: an explicit project key wins over the derived one', async () => {
  const service = new SerialLogService({ createSession: (options) => new FakeSession(options) });
  service.setCallerScopeResolver(() => workspace);

  await service.open({ path: 'COM1', baudRate: 115200, projectKey: 'C:\\work\\b', dshSessionId: 's1' });

  const [session] = service.listSessions({ scope: GLOBAL });
  assert.equal(session.project, 'C:\\work\\b');

  service.dispose();
});

test('service: D9 rejects a new session with no resolvable project instead of placing it in uncategorized', async () => {
  const service = new SerialLogService({ createSession: (options) => new FakeSession(options) });
  service.setCallerScopeResolver(() => null);

  await assert.rejects(
    () => service.open({ path: 'COM1', baudRate: 115200, dshSessionId: 'missing' }),
    (error) => error.code === 'session/validation-failed',
  );
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);

  service.dispose();
});

test('service: without a resolver a new session must pass an explicit project key', async () => {
  const service = new SerialLogService({ createSession: (options) => new FakeSession(options) });

  await assert.rejects(
    () => service.open({ path: 'COM1', baudRate: 115200, dshSessionId: 's1' }),
    (error) => error.code === 'session/validation-failed',
  );
  await service.open({ path: 'COM1', baudRate: 115200, dshSessionId: 's1', projectKey: workspace });
  const [session] = service.listSessions({ scope: GLOBAL });
  assert.equal(session.project, workspace);

  service.dispose();
});
