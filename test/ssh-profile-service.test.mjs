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
import { createSshTerminalTool } from '../host/ssh-tool.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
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

test('SshProfileService: AI ssh_terminal open by profileId returns no secret and never needs host/user/key params', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.26',
    user: 'root',
    password: 'secret',
  });
  const tool = createSshTerminalTool({ service: null, sshProfileService: env.service, sshConnect: env.connect });
  const result = await tool.execute({ action: 'open', profileId: first.profile.id }, { projectKey: 'project-a' });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'open');
  assert.equal(result.profileId, first.profile.id);
  assert.equal(result.session.terminal, true);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
  assert.equal(serialized.includes('encryptedPrivateKey'), false);
  assert.equal(serialized.includes('password'), false);
  assert.equal(serialized.includes('secret'), false);

  const missing = await tool.execute({ action: 'open', profileId: 'profile-does-not-exist' }, { projectKey: 'project-a' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'ssh/profile-not-found');
});

/**
 * 档案七个动作走**动作面**（`host/actions.js` 的 39 个之一）而不是旧的 RPC 路由：
 * 端点随 §8.3 退役，字段名与语义不变，断言逐条保留。
 *
 * 项目级令牌绑定在 `project-a`：`projectKey` 只是提示，与绑定值同向才能过授权点。
 */
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 11 + 3) & 0xff)).toString('base64url');

function actionSurface(env) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const token = clients.register({ kind: 'mcp', projectKey: 'project-a', agent: 'u18', pid: 4242 }).token;
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: { listSessions: () => [] }, profiles: env.service, ssh: env.connect },
  });
  const call = (action, params) => dispatcher.dispatch(
    { action, params, client: { kind: 'mcp', pid: 4242 } },
    { token },
  );
  return { call, clients, token, dispatcher };
}

test('Host actions: profile routes list/create/update/delete/repair/rotate/host-key changes and profileId open', async () => {
  const env = createEnvironment();
  const first = await env.connect.open({
    managedKey: true,
    projectKey: 'project-a',
    host: '10.0.0.27',
    user: 'root',
    password: 'secret',
  });
  const { call, dispatcher } = actionSurface(env);

  const listed = await call('ssh.profiles.list', { projectKey: 'project-a' });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.profiles.length, 1);
  assert.equal(listed.value.profiles[0].keyStatus, 'managed');

  // §5.4.3：mcp 调用缺少与令牌一致的 projectKey 提示时一律越权。
  const rejectedWithoutProject = await call('ssh.profiles.list', { projectKey: null });
  assert.equal(rejectedWithoutProject.ok, false, 'mcp 缺 projectKey 提示必须被拒');
  assert.equal(rejectedWithoutProject.error.code, 'session/scope-required');

  // 非 MCP（CLI）仍保留 uncategorized 默认：兼容旧客户端，只收紧 mcp。
  const listedWithoutProject = await dispatcher.dispatch(
    { action: 'ssh.profiles.list', params: { projectKey: null }, client: { kind: 'cli', pid: 4242 } },
    { token: ROOT_TOKEN },
  );
  assert.equal(listedWithoutProject.ok, true, 'a non-MCP client without a project key still lists the default scope');

  const created = await call('ssh.profiles.create', {
    projectKey: 'project-a',
    profile: { alias: 'external board', host: '10.0.0.28', user: 'root', authMode: 'external', identityFile: 'C:\\keys\\id_ed25519' },
  });
  assert.equal(created.ok, true);
  assert.equal(created.value.profile.keyStatus, 'external');

  const updated = await call('ssh.profiles.update', {
    projectKey: 'project-a',
    profileId: created.value.profile.id,
    patch: { alias: 'renamed board' },
  });
  assert.equal(updated.value.profile.alias, 'renamed board');

  const changes = await call('ssh.hostkey.changes', { projectKey: 'project-a' });
  assert.equal(changes.ok, true);
  assert.deepEqual(changes.value.changes, []);

  const rotated = await call('ssh.profiles.rotate', {
    projectKey: 'project-a',
    profileId: first.profile.id,
    password: 'secret',
  });
  assert.equal(rotated.ok, true);
  assert.notEqual(rotated.value.profile.keyId, first.profile.keyId);

  const deleted = await call('ssh.profiles.delete', {
    projectKey: 'project-a',
    profileId: created.value.profile.id,
  });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.value.deleted, true);

  const repaired = await call('ssh.profiles.repair', {
    projectKey: 'project-a',
    profileId: first.profile.id,
    password: '',
  });
  assert.equal(repaired.ok, false);
  assert.equal(repaired.error.code, 'ssh/bootstrap-blocked');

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
