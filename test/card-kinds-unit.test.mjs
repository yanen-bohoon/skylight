import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

/**
 * 传输接缝（U23）：模型只认 `rpc / events / stream` 三个能力，测试也照这三条供给。
 * 不需要真连主机时 `stream()` 交回一条不动任何事件的假连接。
 */
function createSeam(socket = { addEventListener() {}, close() {} }) {
  return {
    rpc: async () => ({ ok: false, error: { code: 'transport/not-connected', message: 'test seam' } }),
    events: () => ({ socket, close() {} }),
    stream: () => ({ socket, close() {} }),
  };
}
function createModel(overrides = {}) {
  const portModel = {
    getSnapshot: () => ({
      status: 'ready',
      ports: [],
      error: null,
      selectedStableId: null,
      lastUpdated: null,
    }),
    subscribe: () => () => {},
    refresh: () => {},
  };
  return new SerialLogModel({
    portModel,
    openSession: async () => ({
      ok: false,
      error: { code: 'serialLog/session-open-failed', message: 'no device' },
    }),
    closeSession: async () => ({ ok: true }),
    transport: createSeam(),
    settingsStore: new SerialLogSettingsStore(createStorage()),
    historyStore: new SerialLogHistoryStore(createStorage()),
    projectKey: 'io-workbench-default',
    now: () => 1000,
    ...overrides,
  });
}

const SESSION_FIELDS = [
  'cardId', 'sessionId', 'transport', 'kind', 'state', 'streamFrozen',
  'origin', 'dshSessionId', 'expanded', 'active', 'error',
];
const SSH_ONLY = ['host', 'user', 'port', 'label', 'identityFile', 'profileId'];
const SSH_SESSION_ONLY = ['keyStatus', 'hostKeyNotice'];
const SSH_DRAFT_ONLY = ['authMode', 'password', 'sshProfiles', 'fields'];
const SERIAL_SESSION_ONLY = ['lastSeen', 'offlineSince', 'reconnectAttempt', 'offlineDurationMs', 'restoredAt', 'restoredFromPath', 'external'];
const SESSION_ONLY = ['streamFrozen', 'origin', 'dshSessionId'];

/**
 * 一张「种类 × 必需字段」表。`kind` 是卡片的种类，UI 只按它分支；
 * 每种种类只带自己的字段，别的种类的专属字段不许漏进来。
 */
const CARD_CASES = [
  {
    label: 'new-session card',
    kind: 'new-session',
    transport: 'new',
    prepare: (model) => { model.newSession(); },
    required: [
      'cardId', 'sessionId', 'transport', 'kind', 'stage', 'path', 'baudRate',
      'presencePolicy', 'state', 'expanded', 'active', 'error',
    ],
    forbidden: [
      ...SSH_ONLY, ...SSH_SESSION_ONLY, ...SSH_DRAFT_ONLY, ...SERIAL_SESSION_ONLY,
      ...SESSION_ONLY, 'name', 'stableId', 'absenceTimeoutMs', 'reconnectDelaysMs',
      'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr', 'autoReconnect',
    ],
  },
  {
    label: 'SSH draft card',
    kind: 'ssh-draft',
    transport: 'ssh',
    prepare: (model) => { model.openSshLogin(); },
    required: [
      'cardId', 'sessionId', 'transport', 'kind', 'host', 'user', 'port', 'label',
      'name', 'identityFile', 'password', 'authMode', 'profileId', 'sshProfiles',
      'fields', 'state', 'expanded', 'active', 'error',
    ],
    forbidden: [
      'stage', ...SSH_SESSION_ONLY, ...SERIAL_SESSION_ONLY, ...SESSION_ONLY,
      'path', 'portKind', 'baudRate', 'stableId', 'presencePolicy',
      'absenceTimeoutMs', 'reconnectDelaysMs', 'dataBits', 'parity', 'stopBits',
      'flow', 'rts', 'dtr', 'autoReconnect',
    ],
  },
  {
    label: 'serial draft card',
    kind: 'draft',
    transport: 'serial',
    prepare: async (model) => { await model.openPort({ path: 'COM18', stableId: 'COM18' }); },
    required: [
      'cardId', 'sessionId', 'transport', 'kind', 'portKind', 'path', 'name',
      'baudRate', 'stableId', 'presencePolicy', 'absenceTimeoutMs', 'reconnectDelaysMs',
      'state', 'expanded', 'active', 'dataBits', 'parity', 'stopBits', 'flow',
      'rts', 'dtr', 'autoReconnect', 'error',
    ],
    forbidden: [
      'stage', ...SSH_ONLY, ...SSH_SESSION_ONLY, ...SSH_DRAFT_ONLY,
      ...SERIAL_SESSION_ONLY, ...SESSION_ONLY,
    ],
  },
  {
    label: 'serial session card',
    kind: 'session',
    transport: 'serial',
    prepare: (model) => {
      // 会话带着自己归属的项目：没有键的条目按「默认项目」解析，本模型用的是另一个项目。
      model.attachSession({ session: {
        id: 's1', path: 'COM18', baudRate: 115200, kind: 'native', state: 'connected',
        projectKey: 'io-workbench-default',
      } });
    },
    required: [
      ...SESSION_FIELDS, 'portKind', 'path', 'name', 'baudRate', 'stableId',
      'presencePolicy', 'absenceTimeoutMs', 'reconnectDelaysMs',
      ...SERIAL_SESSION_ONLY, 'dataBits', 'parity', 'stopBits', 'flow',
      'rts', 'dtr', 'autoReconnect',
    ],
    forbidden: [
      'stage', ...SSH_ONLY, ...SSH_SESSION_ONLY, ...SSH_DRAFT_ONLY,
    ],
  },
  {
    label: 'SSH session card',
    kind: 'session',
    transport: 'ssh',
    prepare: (model) => {
      model.attachSession({ session: {
        id: 'ssh1', transport: 'ssh', host: 'h', user: 'u', port: 22, state: 'connected',
        projectKey: 'io-workbench-default',
      } });
    },
    required: [
      ...SESSION_FIELDS, ...SSH_ONLY, ...SSH_SESSION_ONLY,
    ],
    forbidden: [
      'stage', ...SSH_DRAFT_ONLY, ...SERIAL_SESSION_ONLY, 'path', 'name',
      'portKind', 'baudRate', 'stableId', 'presencePolicy', 'absenceTimeoutMs',
      'reconnectDelaysMs', 'dataBits', 'parity', 'stopBits', 'flow', 'rts',
      'dtr', 'autoReconnect',
    ],
  },
];

function cardsOfKind(model, kind, transport) {
  return model.getSnapshot().sessionCards.filter(card => card.kind === kind
    && (transport === undefined || card.transport === transport));
}

test('cards: every projection carries its kind, and the kind alone selects the shape', async () => {
  for (const testCase of CARD_CASES) {
    const model = createModel();
    await testCase.prepare(model);
    const cards = cardsOfKind(model, testCase.kind, testCase.transport);
    assert.equal(cards.length, 1, `${testCase.label}: exactly one card of kind ${testCase.kind}/${testCase.transport}`);
    const card = cards[0];

    for (const field of testCase.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(card, field), `${testCase.label}: missing required field ${field}`);
    }
    // 类型收窄：别的种类的专属字段不能出现。
    for (const field of testCase.forbidden) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(card, field),
        false,
        `${testCase.label}: field ${field} belongs to another kind`,
      );
    }
    model.dispose();
  }
});

test('cards: the serial card shows the port kind under portKind, never under kind', async () => {
  const model = createModel();
  model.attachSession({ session: {
    id: 's1', path: 'COM18', baudRate: 115200, kind: 'native', state: 'connected',
    projectKey: 'io-workbench-default',
  } });
  const [card] = cardsOfKind(model, 'session', 'serial');
  assert.equal(card.portKind, 'native');
  assert.equal(card.kind, 'session');
  model.dispose();
});

test('cards: the SSH draft publishes its own field descriptors and drops identityFile in managed mode', async () => {
  const model = createModel();
  model.openSshLogin();
  let [card] = cardsOfKind(model, 'ssh-draft');
  assert.deepEqual(card.fields.map(field => field.name), ['name', 'host', 'user', 'port', 'identityFile', 'password']);
  assert.deepEqual(card.fields.map(field => field.type), ['text', 'text', 'text', 'number', 'text', 'password']);

  model.updateSshForm({ authMode: 'managed' });
  [card] = cardsOfKind(model, 'ssh-draft');
  assert.deepEqual(card.fields.map(field => field.name), ['name', 'host', 'user', 'port', 'password']);
  model.dispose();
});
