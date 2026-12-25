import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionHarness } from './action-harness.mjs';

function intermittentSessions({ sessionState = 'waiting-device', presence = 'offline' } = {}) {
  const calls = [];
  const session = {
    id: 'serial-int-1',
    async waitForPresence(options) {
      calls.push(options);
      return {
        status: 'timeout',
        timeout: true,
        elapsedMs: 5,
        state: sessionState,
        presence,
        session: { id: 'serial-int-1', path: 'COM7', state: 'open', presence },
      };
    },
  };
  const projection = {
    id: 'serial-int-1',
    sessionType: 'serial',
    path: 'COM7',
    project: 'test-project',
    state: 'suspended',
    presence,
  };
  return {
    calls,
    service: {
      listSessions({ scope }) {
        assert.ok(scope && typeof scope === 'object', 'listSessions must receive an explicit scope');
        return [projection];
      },
      getSession(id, { scope }) {
        assert.ok(scope && typeof scope === 'object', 'getSession must receive an explicit scope');
        return id === session.id ? session : null;
      },
    },
  };
}

test('G2 intermittent tools: serial.wait forwards explicit devSessionId and keeps suspended/offline axes', async () => {
  const { calls, service } = intermittentSessions({ sessionState: 'flashing', presence: 'suspended' });
  const { call } = actionHarness({ services: { sessions: service } });
  const result = await call('serial.wait', {
    devSessionId: 'serial-int-1',
    event: 'online',
    afterCursor: 3,
    timeoutMs: 25,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].event, 'online');
  assert.equal(calls[0].afterCursor, 3);
  assert.equal(calls[0].timeoutMs, 25);
  assert.equal(result.value.status, 'timeout');
  assert.equal(result.value.session.state, 'open');
  assert.equal(result.value.session.presence, 'suspended');
});

test('G2 intermittent tools: serial.wait never selects a session by stableId or implicit latest', async () => {
  const { service } = intermittentSessions();
  const { call } = actionHarness({ services: { sessions: service } });
  for (const params of [{}, { stableId: 'PNP-1' }, { devSessionId: '' }]) {
    const result = await call('serial.wait', params);
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, 'session/validation-failed');
  }
});
