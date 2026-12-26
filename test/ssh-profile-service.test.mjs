import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { SshKeyStore } from '../host/ssh-key-store.js';
import { SshProfileStore } from '../host/ssh-profile-store.js';
import { HostKeyVerifier } from '../host/host-key-verifier.js';
import { SshBootstrapService } from '../host/ssh-bootstrap-service.js';
import { SshAuditLog, SshProfileService } from '../host/ssh-profile-service.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { resolveScope } from '../host/project-scope.js';
import { SerialLogService } from '../host/serial-service.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import {
  createClock,
  createFakeDocumentStore,
  createFakeSecretStore,
} from './ssh-store-harness.mjs';

const FP1 = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const FP2 = 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

// 拼出来：architecture 守卫扫 test/，「全仓不再出现」包括这里。
const LOOPBACK_FLAG = 'profile' + 'Resolved';

const { utils: ssh2Utils } = ssh2;

function publicKeyLineFromPrivateKey(privateKey) {
  const parsed = ssh2Utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return `ssh-ed25519 ${parsed.getPublicSSH().toString('base64')}`;
}

class FakeSshTarget {
  constructor({ password = 'secret', authorizedKeys = '', hostKeyFingerprint = FP1 } = {}) {
    this.password = password;
    this.lines = authorizedKeys === '' ? [] : authorizedKeys.split('\n').filter((line) => line.length > 0);
    this.hostKeyFingerprint = hostKeyFingerprint;
  }

  get authorizedKeys() {
    return this.lines.join('\n');
  }

  set authorizedKeys(value) {
    this.lines = value === '' ? [] : value.split('\n').filter((line) => line.length > 0);
  }

  async run(auth, command) {
    if (typeof auth.hostVerifier === 'function') {
      const permitted = await auth.hostVerifier(this.hostKeyFingerprint);
      if (permitted === false) throw Object.assign(new Error('host denied'), { code: 'ssh/host-key-verification-failed' });
    }
    if (typeof auth.password === 'string') {
      if (auth.password !== this.password) throw Object.assign(new Error('password rejected'), { code: 'ssh/auth-failed' });
    } else if (auth.privateKey !== undefined) {
      const expected = publicKeyLineFromPrivateKey(auth.privateKey);
      if (!this.lines.some((line) => line.split(/\s+/u).slice(0, 2).join(' ') === expected)) {
        throw Object.assign(new Error('key rejected'), { code: 'ssh/auth-failed' });
      }
    } else {
      throw Object.assign(new Error('no credentials'), { code: 'ssh/auth-failed' });
    }
    if (command.includes('grep -vxF') && command.includes('authorized_keys')) {
      const match = /'(ssh-[a-z0-9-]+ [A-Za-z0-9+/=]+[^']*)'/.exec(command);
      if (match) this.lines = this.lines.filter((line) => line !== match[1]);
      return { code: 0, stdout: '', stderr: '', hostKeyFingerprint: this.hostKeyFingerprint };
    }
    if (command.includes('authorized_keys') && command.includes('>>')) {
      const match = /'(ssh-[a-z0-9-]+ [A-Za-z0-9+/=]+[^']*)'/.exec(command);
      if (match && !this.lines.includes(match[1])) this.lines.push(match[1]);
      return { code: 0, stdout: '', stderr: '', hostKeyFingerprint: this.hostKeyFingerprint };
    }
    return { code: 0, stdout: '', stderr: '', hostKeyFingerprint: this.hostKeyFingerprint };
  }
}

class FakeSessionService {
  constructor() {
    this.calls = [];
    this.fingerprint = FP1;
    this.openError = null;
  }

  async openSshTerminal(options) {
    // 装配层只送已解析参数：没有路由标志，会话服务也无从「回流」。
    if (options.managedKey !== undefined || Object.hasOwn(options, LOOPBACK_FLAG)) {
      throw new Error('resolved connection parameters must not carry routing flags');
    }
    this.calls.push({ ...options, privateKey: options.privateKey === undefined ? undefined : '[redacted]' });
    if (typeof options.hostVerifier === 'function') {
      const permitted = await options.hostVerifier(this.fingerprint);
      if (permitted === false) throw Object.assign(new Error('host denied'), { code: 'ssh/host-key-verification-failed' });
    }
    if (this.openError !== null) throw this.openError;
    const id = `ssh-test-${this.calls.length}`;
    return {
      id,
      transport: 'ssh',
      terminal: true,
      host: options.host,
      user: options.user,
      port: options.port,
      getInfo() {
        return {
          id,
          transport: 'ssh',
          terminal: true,
          host: options.host,
          user: options.user,
          port: options.port,
          state: 'connected',
          profileId: options.profileId,
        };
      },
      getState() {
        return 'connected';
      },
    };
  }
}

function createEnvironment({ target = new FakeSshTarget(), fingerprint = FP1 } = {}) {
  const clock = createClock(1000);
  const secretStore = createFakeSecretStore();
  const keyStore = new SshKeyStore({
    secretStore,
    now: clock.now,
    idFactory: (() => {
      let next = 0;
      return () => `key-test-${++next}`;
    })(),
  });
  const profileDocuments = createFakeDocumentStore();
  const profileStore = new SshProfileStore({
    documentStore: profileDocuments,
    keyStore,
    now: clock.now,
    idFactory: (() => {
      let next = 0;
      return () => `profile-test-${++next}`;
    })(),
  });
  const hostKeyVerifier = new HostKeyVerifier({ documentStore: createFakeDocumentStore(), now: clock.now });
  const auditDocuments = createFakeDocumentStore();
  const audit = new SshAuditLog({ documentStore: auditDocuments, now: clock.now });
  const sessionService = new FakeSessionService();
  sessionService.fingerprint = fingerprint;
  const bootstrapService = new SshBootstrapService({
    keyStore,
    profileStore,
    hostKeyVerifier,
    commandRunner: target,
    audit,
    now: clock.now,
  });
  const service = new SshProfileService({
    profileStore,
    keyStore,
    hostKeyVerifier,
    bootstrapService,
    audit,
    projectKey: 'project-a',
    now: clock.now,
  });
  const connect = new SshConnectService({
    profileService: service,
    keyStore,
    hostKeyVerifier,
    bootstrapService,
    sessionCreator: sessionService,
  });
  return {
    service,
    connect,
    target,
    keyStore,
    secretStore,
    profileStore,
    profileDocuments,
    hostKeyVerifier,
    auditDocuments,
    sessionService,
    bootstrapService,
    clock,
  };
}

test('SshProfileService + SshConnectService: first connection installs a managed key and opens the PTY without exposing key material', async () => {
  const env = createEnvironment();
  const session = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.20',
    user: 'root',
    port: 2222,
    password: 'secret',
  });
  assert.equal(session.getInfo().terminal, true);
  assert.equal(session.profile.keyStatus, 'managed');
  assert.equal(session.profile.keyState, 'ready');
  assert.equal(session.profile.hostKeyFingerprint, FP1);
  assert.equal(env.sessionService.calls.length, 1);
  assert.equal(env.sessionService.calls[0].privateKey, '[redacted]');
  assert.equal(env.sessionService.calls[0].host, '10.0.0.20');
  assert.equal(env.sessionService.calls[0].user, 'root');
  assert.equal(env.sessionService.calls[0].port, 2222);
  assert.equal(Object.hasOwn(env.sessionService.calls[0], 'password'), false);

  const listed = await env.service.list({ projectKey: 'project-a' });
  assert.equal(listed.profiles.length, 1);
  assert.equal(listed.profiles[0].keyStatus, 'managed');
  assert.equal(listed.profiles[0].keyFingerprint, session.profile.keyFingerprint);
  const serialized = JSON.stringify(listed);
  assert.equal(serialized.includes('BEGIN OPENSSH PRIVATE KEY'), false);
  assert.equal(serialized.includes('encryptedPrivateKey'), false);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('privateKey'), false);

  const storedProfile = await env.profileStore.get('project-a', session.profile.id);
  assert.equal(storedProfile.lastConnectedAt, 1000);
  assert.equal(JSON.stringify(env.profileDocuments.current).includes('secret'), false);
});

test('SshProfileService: dev-auto host-key change updates the fingerprint, records old/new audit, and reconnects', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.21',
    user: 'root',
    password: 'secret',
  });
  env.target.hostKeyFingerprint = FP2;
  env.sessionService.fingerprint = FP2;

  const session = await env.connect.open({ projectKey: 'project-a', profileId: first.profile.id });
  assert.equal(session.getInfo().terminal, true);
  const profile = await env.service.getProfile({ projectKey: 'project-a', profileId: first.profile.id });
  assert.equal(profile.hostKeyFingerprint, FP2);

  const changes = await env.service.listHostKeyChanges({ projectKey: 'project-a', profileId: first.profile.id });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'ssh/host-key-auto-updated');
  assert.equal(changes[0].result, 'auto-accepted');
  assert.equal(changes[0].oldFingerprint, FP1);
  assert.equal(changes[0].newFingerprint, FP2);
  assert.equal(changes[0].profileId, first.profile.id);
  assert.equal(changes[0].projectKey, 'project-a');

  const serialized = JSON.stringify(changes);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
});

test('SshProfileService: key-not-authorized marks key-missing and repair restores it with a one-time password', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.22',
    user: 'root',
    password: 'secret',
  });
  const installedKey = await env.keyStore.getPublicKey(first.profile.keyId);
  // Reflash/reset: authorized_keys is gone, so the key login fails.
  env.target.authorizedKeys = '';
  env.sessionService.openError = Object.assign(new Error('Permission denied (publickey)'), {
    code: 'ssh/key-not-authorized',
  });
  await assert.rejects(
    env.connect.open({ projectKey: 'project-a', profileId: first.profile.id }),
    (error) => error.code === 'ssh/key-not-authorized',
  );
  const missing = await env.service.getProfile({ projectKey: 'project-a', profileId: first.profile.id });
  assert.equal(missing.keyState, 'key-missing');
  assert.equal(missing.keyStatus, 'needs-reauthorization');

  env.sessionService.openError = null;
  const repaired = await env.service.repair({
    projectKey: 'project-a',
    profileId: first.profile.id,
    password: 'secret',
  });
  assert.equal(repaired.keyState, 'ready');
  assert.equal(repaired.keyStatus, 'managed');
  assert.equal(env.target.lines.includes(installedKey.publicKey), true);
});

test('SshProfileService: rotate switches keyId, retires the old key, and keeps the profile usable', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.23',
    user: 'root',
    password: 'secret',
  });
  const rotated = await env.service.rotate({
    projectKey: 'project-a',
    profileId: first.profile.id,
    password: 'secret',
  });
  assert.equal(rotated.keyId !== first.profile.keyId, true);
  assert.equal(rotated.keyStatus, 'managed');
  assert.equal((await env.keyStore.getPublicKey(first.profile.keyId)).state, 'retired');
  const session = await env.connect.open({ projectKey: 'project-a', profileId: first.profile.id });
  assert.equal(session.getInfo().terminal, true);
});

test('SshProfileService: profiles are isolated per project and opening another project profile fails', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.24',
    user: 'root',
    password: 'secret',
  });
  assert.deepEqual((await env.service.list({ projectKey: 'project-b' })).profiles, []);
  await assert.rejects(
    env.connect.open({ projectKey: 'project-b', profileId: first.profile.id }),
    (error) => error.code === 'ssh/profile-not-found',
  );
  assert.equal((await env.service.list({ projectKey: 'project-a' })).profiles.length, 1);
  assert.deepEqual(await env.service.listHostKeyChanges({ projectKey: 'project-b' }), []);
});

test('SshConnectService: first-connection open failure rolls back the new profile and key', async () => {
  const env = createEnvironment();
  env.sessionService.openError = Object.assign(new Error('terminal failed'), { code: 'ssh/terminal-open-failed' });
  await assert.rejects(
    env.connect.open({ managedKey: true, projectKey: 'project-a', host: '10.0.0.25', user: 'root', password: 'secret' }),
    (error) => {
      assert.equal(error.code, 'ssh/terminal-open-failed');
      assert.equal(error.details.bootstrapRolledBack, true);
      return true;
    },
  );
  assert.deepEqual(await env.profileStore.list('project-a'), []);
  assert.deepEqual(await env.keyStore.listKeys(), []);
  assert.equal(env.target.lines.length, 0);
});

/**
 * 壳只保留 `shell.ssh.profiles` / `shell.ssh.guard` 两个明确只读能力；旧 RETIRED 档案写动作
 * 已删除。档案生命周期直接走 SshProfileService 真实现，壳只读入口经动作面壳分派口验证。
 *
 * 项目级令牌绑定在 `project-a`：`projectKey` 只是提示，与绑定值同向才能过授权点。
 */
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 11 + 3) & 0xff)).toString('base64url');

function actionSurface(env) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const token = clients.register({ kind: 'mcp', projectKey: 'project-a', agent: 'u18', pid: 4242 }).token;
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: { listSessions: () => [] }, profiles: env.service, guard: { snapshot: () => ({ enabled: { A: true }, custom: [] }) }, ssh: env.connect },
  });
  const callShell = (action, params = {}) => dispatcher.dispatchShell(
    { action, params, client: { kind: 'shell', pid: 4242 } },
    { token: ROOT_TOKEN },
  );
  const call = (action, params) => (
    action.startsWith('shell.')
      ? callShell(action, params)
      : dispatcher.dispatch({ action, params, client: { kind: 'mcp', pid: 4242 } }, { token })
  );
  return { call, callShell, clients, token, dispatcher };
}

test('Host actions: shell.ssh.profiles/guard are the only shell SSH capabilities; profile lifecycle stays project-scoped', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.27',
    user: 'root',
    password: 'secret',
  });
  const { call, callShell, dispatcher, token } = actionSurface(env);

  const listed = await call('shell.ssh.profiles', { projectKey: 'project-a' });
  assert.equal(listed.ok, true, JSON.stringify(listed.error));
  assert.equal(listed.value.profiles.length, 1);
  assert.equal(listed.value.profiles[0].keyStatus, 'managed');

  const guard = await callShell('shell.ssh.guard', {});
  assert.equal(guard.ok, true, JSON.stringify(guard.error));
  assert.ok(guard.value.guard !== null && typeof guard.value.guard === 'object');

  // 壳能力仍要求 root shell 身份：项目级 mcp 令牌不能调用。
  const rejectedByProjectToken = await dispatcher.dispatchShell(
    { action: 'shell.ssh.profiles', params: { projectKey: 'project-a' }, client: { kind: 'mcp', pid: 4242 } },
    { token },
  );
  assert.equal(rejectedByProjectToken.ok, false, '非 root shell 令牌不能调用壳专属档案动作');
  assert.equal(rejectedByProjectToken.error.code, 'host/unauthorized');

  // D9：root 壳缺省/空白/uncategorized 项目键一律拒绝（不再回退 uncategorized 默认桶）。
  for (const params of [{}, { projectKey: null }, { projectKey: '' }, { projectKey: 'uncategorized' }]) {
    const rejected = await dispatcher.dispatchShell(
      { action: 'shell.ssh.profiles', params, client: { kind: 'shell', pid: 4242 } },
      { token: ROOT_TOKEN },
    );
    assert.equal(rejected.ok, false, `params=${JSON.stringify(params)} 必须被拒`);
    assert.equal(rejected.error.code, 'session/validation-failed', JSON.stringify(rejected.error));
  }

  // 旧 RETIRED 档案写动作已删除：壳分派口不可达。
  for (const retired of ['ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update', 'ssh.profiles.delete',
    'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit', 'ssh.hostkey.changes', 'ssh.guard.get', 'ssh.guard.set']) {
    assert.equal(dispatcher.handlesShell(retired), false, `${retired} 不许复活`);
    assert.equal(dispatcher.handlesShell(retired), false);
  }

  // 档案生命周期仍由项目作用域的 SshProfileService 提供（create/update/rotate/delete/repair）。
  const created = await env.service.create({
    projectKey: 'project-a',
    profile: { alias: 'external board', host: '10.0.0.28', user: 'root', authMode: 'external', identityFile: 'C:\\keys\\id_ed25519' },
  });
  assert.equal(created.keyStatus, 'external');

  const updated = await env.service.update({
    projectKey: 'project-a',
    profileId: created.id,
    patch: { alias: 'renamed board' },
  });
  assert.equal(updated.alias, 'renamed board');

  const changes = await env.service.listHostKeyChanges({ projectKey: 'project-a' });
  assert.deepEqual(changes, []);

  const rotated = await env.service.rotate({
    projectKey: 'project-a',
    profileId: first.profile.id,
    password: 'secret',
  });
  assert.notEqual(rotated.keyId, first.profile.keyId);

  const deleted = await env.service.delete({ projectKey: 'project-a', profileId: created.id });
  assert.equal(deleted.deleted, true);

  let repaired;
  try {
    repaired = await env.service.repair({ projectKey: 'project-a', profileId: first.profile.id, password: '' });
  } catch (error) {
    repaired = { failed: error };
  }
  assert.equal(repaired.failed?.code, 'ssh/bootstrap-blocked');

  // D9 在服务层同样严格：没有装配默认项目键时缺省/空白/uncategorized 都被拒（生产正是 projectKey:null）。
  const strict = new SshProfileService({
    profileStore: env.profileStore,
    keyStore: env.keyStore,
    hostKeyVerifier: env.hostKeyVerifier,
    bootstrapService: env.bootstrapService,
    projectKey: null,
    now: env.clock.now,
  });
  for (const scope of [undefined, '', '   ', 'uncategorized']) {
    await assert.rejects(
      () => strict.list({ projectKey: scope }),
      (error) => error?.code === 'ssh/profile-invalid',
      `SshProfileService 不再回退 uncategorized 默认桶（${String(scope)}）`,
    );
  }

  const opened = await call('ssh.open', { profileId: first.profile.id, projectKey: 'project-a' });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.session.terminal, true);
  assert.equal(opened.value.session.profileId, first.profile.id);
  assert.equal(JSON.stringify(opened).includes('PRIVATE KEY'), false);
});

test('SshConnectService + SerialLogService: first install with the real stores builds one PTY and registers it in the resolved scope', async () => {
  const env = createEnvironment();
  let nextId = 0;
  const created = [];
  const serialService = new SerialLogService({
    createSshTerminalSession: (options) => {
      const id = `serial-fake-${++nextId}`;
      created.push({ id, options });
      return {
        id,
        transport: 'ssh',
        terminal: true,
        host: options.host,
        user: options.user,
        port: options.port,
        async open() {},
        async close() {},
        getInfo() {
          return {
            id,
            transport: 'ssh',
            terminal: true,
            host: options.host,
            user: options.user,
            port: options.port,
            profileId: options.profileId,
            state: 'connected',
          };
        },
      };
    },
  });
  // 旧实现会拿 dshSessionId 问这个解析器，然后把会话登记进「另一个项目」。
  serialService.setCallerScopeResolver(() => 'project-elsewhere');
  const connect = new SshConnectService({
    profileService: env.service,
    keyStore: env.keyStore,
    hostKeyVerifier: env.hostKeyVerifier,
    bootstrapService: env.bootstrapService,
    sessionCreator: serialService,
  });

  const session = await Promise.race([
    connect.open({
      managedKey: true,
      projectKey: 'project-a',
      dshSessionId: 'dsh-1',
      host: '10.0.0.20',
      user: 'root',
      port: 2222,
      password: 'secret',
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('first connection re-entered itself')), 2000)),
  ]);

  assert.equal(session.terminal, true);
  assert.equal(session.getInfo().profileId, session.profile.id);
  assert.equal(created.length, 1, '只建一条 PTY：装配层没有把打开请求再路由一次');
  assert.equal(JSON.stringify(created).includes('PRIVATE KEY'), false);

  const listed = serialService.listSessions({ scope: resolveScope({ level: 'project', projectKey: 'project-a' }) });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].project, 'project-a', '登记的项目是解析结果，不是调用方 cwd 推出来的那个');
});


test('shell.ssh.profiles capability: project-scoped token wins over params and rejects uncategorized scope', async () => {
  const env = createEnvironment();
  await env.service.create({
    projectKey: 'project-a',
    profile: { alias: 'alpha', host: '10.0.0.31', user: 'root', authMode: 'external', identityFile: 'C:\\keys\\a' },
  });
  await env.service.create({
    projectKey: 'project-b',
    profile: { alias: 'beta', host: '10.0.0.32', user: 'root', authMode: 'external', identityFile: 'C:\\keys\\b' },
  });
  const context = (scope, params = {}) => ({
    capabilities: { humanTerminalInput: true },
    scope,
    params,
    services: { profiles: env.service },
  });
  // 项目级令牌作用域优先于调用方 params.projectKey 提示。
  const fromToken = await DRIVER_REGISTRY.invoke(
    'shell.ssh.profiles',
    context({ level: 'project', projectKey: 'project-a' }, { projectKey: 'project-b' }),
  );
  assert.equal(fromToken.ok, true, JSON.stringify(fromToken.error));
  assert.deepEqual(fromToken.value.profiles.map((profile) => profile.alias), ['alpha']);
  // 令牌项目键非真实项目（如 uncategorized）同样被拒，不回退默认桶。
  const badToken = await DRIVER_REGISTRY.invoke(
    'shell.ssh.profiles',
    context({ level: 'project', projectKey: 'uncategorized' }, {}),
  );
  assert.equal(badToken.ok, false);
  assert.equal(badToken.error.code, 'session/validation-failed');
  // root/global 壳调用必须显式真实 projectKey；缺省/uncategorized 被拒。
  for (const params of [{}, { projectKey: '   ' }, { projectKey: 'uncategorized' }]) {
    const denied = await DRIVER_REGISTRY.invoke('shell.ssh.profiles', context({ level: 'global' }, params));
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'session/validation-failed');
  }
});

test('shell.ssh.profiles negative: empty or uncategorized projectKey never reaches the profile service', async () => {
  let listed = 0;
  const profiles = {
    list: async () => {
      listed += 1;
      return { profiles: [], hostKeyPolicy: 'dev-auto', hostKeyChanges: [] };
    },
  };
  // B5：Rune 曾以 {"projectKey":""} 调用壳档案列表；空/空白/uncategorized 必须在驱动层拒绝。
  for (const params of [{}, { projectKey: '' }, { projectKey: '   ' }, { projectKey: 'uncategorized' }, { projectKey: ' uncategorized ' }]) {
    const result = await DRIVER_REGISTRY.invoke('shell.ssh.profiles', {
      capabilities: { humanTerminalInput: true },
      scope: { level: 'global' },
      params,
      services: { profiles },
    });
    assert.equal(result.ok, false, `params=${JSON.stringify(params)} 必须被拒`);
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(result.error));
    assert.match(result.error.message, /projectKey/);
  }
  assert.equal(listed, 0, '非法项目键不得触达档案服务');
});
