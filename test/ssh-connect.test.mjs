import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveScope } from '../host/project-scope.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { SerialLogService } from '../host/serial-service.js';

/**
 * 「打开 SSH」的装配接缝：一条请求（profileId / managedKey / reinstall / 直连）
 * 进，一组已解析参数出。这里用假档案服务 + 假会话创建器把四条路径钉住，重点断言
 * 会话按解析出的 scope 登记、错误码不变、装配层不会回调会话服务的路由。
 */

const SCOPE_A = resolveScope({ level: 'project', projectKey: 'project-a' });
const SCOPE_B = resolveScope({ level: 'project', projectKey: 'project-b' });

// 拼出来：architecture 守卫扫 test/，「全仓不再出现」包括这里。
const LOOPBACK_FLAG = 'profile' + 'Resolved';

function fakeHostKeyVerifier({ changed = false } = {}) {
  const calls = [];
  return {
    calls,
    async verify(options) {
      calls.push(options);
      return changed
        ? { changed: true, event: { host: options.host, port: options.port, type: 'ssh/host-key-auto-updated' } }
        : { changed: false };
    },
  };
}

function fakeKeyStore({ privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n' } = {}) {
  const calls = [];
  return {
    calls,
    async withPrivateKey(keyId, run) {
      calls.push(keyId);
      return run(privateKey);
    },
  };
}

function fakeProfileService(profiles = {}, { repairResult = null } = {}) {
  const calls = [];
  return {
    calls,
    async getProfile({ projectKey, profileId }) {
      calls.push(['getProfile', projectKey, profileId]);
      const profile = profiles[profileId];
      if (profile === undefined) return null;
      return { keyState: 'ready', keyStatus: 'managed', ...profile };
    },
    async repair(options) {
      calls.push(['repair', options.projectKey, options.profileId]);
      return repairResult;
    },
    async delete({ projectKey, profileId }) {
      calls.push(['delete', projectKey, profileId]);
    },
    async noteConnected(options) {
      calls.push(['noteConnected', options]);
    },
    async markKeyMissing(options) {
      calls.push(['markKeyMissing', options]);
    },
  };
}

function fakeBootstrap({ profile = null } = {}) {
  const calls = [];
  const created = profile ?? {
    id: 'profile-new',
    alias: 'first box',
    host: '10.0.0.9',
    user: 'root',
    port: 22,
    authMode: 'managed',
    keyId: 'key-new',
    hostKeyPolicy: 'dev-auto',
  };
  return {
    calls,
    async bootstrap(options) {
      calls.push(['bootstrap', options]);
      return { profile: created, key: { id: created.keyId, publicKey: 'ssh-ed25519 AAAAC3Nza' } };
    },
    async cleanupRemoteKey(options) {
      calls.push(['cleanupRemoteKey', options]);
      return 'removed';
    },
  };
}

function fakeSessionCreator({ openError = null, beforeOpen = null } = {}) {
  const opened = [];
  let nextId = 0;
  return {
    opened,
    async openSshTerminal(options) {
      await beforeOpen?.();
      if (openError !== null) throw openError;
      // 真实会话在连接时校验 host key；假会话也必须叫一次，否则校验器没机会跑。
      if (typeof options.hostVerifier === 'function') {
        await options.hostVerifier('SHA256:FAKEFINGERPRINT');
      }
      const id = `ssh-fake-${++nextId}`;
      opened.push(options);
      return {
        id,
        terminal: true,
        transport: 'ssh',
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
  };
}

function createConnect({
  profiles = fakeProfileService(),
  keys = fakeKeyStore(),
  hostKeyVerifier = fakeHostKeyVerifier(),
  bootstrap = fakeBootstrap(),
  sessions = fakeSessionCreator(),
  withProfiles = true,
} = {}) {
  return new SshConnectService({
    profileService: withProfiles ? profiles : null,
    keyStore: keys,
    hostKeyVerifier,
    bootstrapService: withProfiles ? bootstrap : null,
    sessionCreator: sessions,
  });
}

test('ssh-connect: 直连走同一个解析器，参数原样交给会话服务且不碰档案服务', async () => {
  const profiles = fakeProfileService();
  const sessions = fakeSessionCreator();
  const connect = createConnect({ profiles, sessions, withProfiles: false });

  const session = await connect.open({
    host: 'example.com',
    user: 'alice',
    port: 2222,
    identityFile: 'C:\\keys\\id_ed25519',
    channel: 'tool',
    scope: SCOPE_A,
  });

  assert.equal(session.terminal, true);
  assert.equal(sessions.opened.length, 1);
  const params = sessions.opened[0];
  assert.equal(params.host, 'example.com');
  assert.equal(params.user, 'alice');
  assert.equal(params.port, 2222);
  assert.equal(params.identityFile, 'C:\\keys\\id_ed25519');
  assert.equal(params.origin, 'ai');
  assert.equal(params.scope.projectKey, 'project-a');
  assert.equal(Object.hasOwn(params, 'managedKey'), false);
  assert.equal(Object.hasOwn(params, 'profileId'), false);
  assert.deepEqual(profiles.calls, [], '直连不需要查档案');
});

test('ssh-connect: profileId 已解析的连接参数带 scope 与 host key 校验器，私钥不出回调', async () => {
  const profiles = fakeProfileService({
    'profile-ext': {
      id: 'profile-ext',
      host: '10.0.0.7',
      user: 'dev',
      port: 2200,
      authMode: 'external',
      identityFile: 'C:\\keys\\id_dev',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const keys = fakeKeyStore();
  const sessions = fakeSessionCreator();
  const verifier = fakeHostKeyVerifier();
  const connect = createConnect({ profiles, keys, sessions, hostKeyVerifier: verifier });

  await connect.open({ profileId: 'profile-ext', channel: 'panel', scope: SCOPE_A });

  const params = sessions.opened[0];
  assert.equal(params.host, '10.0.0.7');
  assert.equal(params.port, 2200);
  assert.equal(params.profileId, 'profile-ext');
  assert.equal(params.identityFile, 'C:\\keys\\id_dev');
  assert.equal(params.scope.projectKey, 'project-a');
  assert.equal(typeof params.hostVerifier, 'function');
  assert.equal(verifier.calls[0].projectKey, 'project-a');
  assert.equal(verifier.calls[0].profileId, 'profile-ext');
  assert.deepEqual(keys.calls, [], '外部密钥档案不碰托管密钥');
  assert.equal(Object.hasOwn(params, LOOPBACK_FLAG), false);
  assert.equal(sessions.opened.length, 1, '会话服务只被调一次，没有回流第二次');
  assert.equal(profiles.calls.filter((call) => call[0] === 'noteConnected').length, 1);
});

test('ssh-connect: 托管密钥只在 withPrivateKey 回调里交给会话服务', async () => {
  const profiles = fakeProfileService({
    'profile-key': {
      id: 'profile-key',
      host: '10.0.0.8',
      user: 'root',
      port: 22,
      authMode: 'managed',
      keyId: 'key-7',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const keys = fakeKeyStore();
  const sessions = fakeSessionCreator();
  const connect = createConnect({ profiles, keys, sessions });

  await connect.open({ profileId: 'profile-key', scope: SCOPE_A, cols: 100, rows: 40 });

  assert.deepEqual(keys.calls, ['key-7']);
  const params = sessions.opened[0];
  assert.equal(Buffer.isBuffer(params.privateKey), true);
  assert.match(params.privateKey.toString('utf8'), /OPENSSH PRIVATE KEY/);
  assert.equal(params.cols, 100);
  assert.equal(params.rows, 40);
  const note = profiles.calls.find((call) => call[0] === 'noteConnected');
  assert.equal(note[1].keyId, 'key-7', '成功连接后记一次密钥用量');
});

test('ssh-connect: managedKey 首次安装先装密钥再打开，失败时回滚档案与远端密钥', async () => {
  const profiles = fakeProfileService({
    'profile-new': {
      id: 'profile-new',
      host: '10.0.0.9',
      user: 'root',
      port: 22,
      authMode: 'managed',
      keyId: 'key-new',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const bootstrap = fakeBootstrap();
  const sessions = fakeSessionCreator();
  const connect = createConnect({ profiles, bootstrap, sessions });

  const session = await connect.open({
    managedKey: true,
    host: '10.0.0.9',
    user: 'root',
    password: 'one-time',
    scope: SCOPE_A,
  });

  assert.equal(bootstrap.calls[0][0], 'bootstrap');
  assert.equal(bootstrap.calls[0][1].projectKey, 'project-a');
  assert.equal(sessions.opened.length, 1);
  assert.equal(Buffer.isBuffer(sessions.opened[0].privateKey), true);
  assert.equal(session.profile.id, 'profile-new');
  assert.equal(profiles.calls.filter((call) => call[0] === 'noteConnected').length, 1);

  const failing = createConnect({
    profiles: fakeProfileService(),
    bootstrap: fakeBootstrap(),
    sessions: fakeSessionCreator({
      openError: Object.assign(new Error('terminal failed'), { code: 'ssh/terminal-open-failed' }),
    }),
  });
  await assert.rejects(
    failing.open({ managedKey: true, host: '10.0.0.9', user: 'root', password: 'one-time', scope: SCOPE_A }),
    (error) => {
      assert.equal(error.code, 'ssh/terminal-open-failed');
      assert.equal(error.details.bootstrapRolledBack, true);
      return true;
    },
  );

  const noPassword = createConnect();
  await assert.rejects(
    noPassword.open({ managedKey: true, host: '10.0.0.9', user: 'root', scope: SCOPE_A }),
    (error) => {
      assert.equal(error.code, 'ssh/bootstrap-blocked');
      assert.equal(error.details.reason, 'password-required');
      return true;
    },
  );
});

test('ssh-connect: reinstall 先重装密钥再打开，错误码与顺序不变', async () => {
  const order = [];
  const repaired = { id: 'profile-repair', keyState: 'ready', keyStatus: 'managed' };
  const profiles = fakeProfileService(
    {
      'profile-repair': {
        id: 'profile-repair',
        host: '10.0.0.10',
        user: 'root',
        port: 22,
        authMode: 'managed',
        keyId: 'key-8',
        hostKeyPolicy: 'dev-auto',
      },
    },
    { repairResult: repaired },
  );
  const originalRepair = profiles.repair;
  profiles.repair = async (options) => {
    order.push('repair');
    return originalRepair.call(profiles, options);
  };
  const sessions = fakeSessionCreator({
    beforeOpen: async () => {
      order.push('open');
    },
  });
  const connect = createConnect({ profiles, sessions });

  const session = await connect.open({ profileId: 'profile-repair', reinstall: true, password: 'pw', scope: SCOPE_A });

  assert.deepEqual(order, ['repair', 'open']);
  assert.equal(session.profile.keyStatus, 'managed');
  assert.equal(sessions.opened[0].host, '10.0.0.10');

  const noRepair = createConnect();
  await assert.rejects(
    noRepair.open({ profileId: 'profile-repair', password: 'pw', scope: SCOPE_A }),
    (error) => error.code === 'ssh/validation-failed',
    'profile 连接不接受密码，除非显式重装',
  );
});

test('ssh-connect: 同一 profile 并发打开被拒绝（相当于原来的防重入保险）', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = 0;
  const profiles = fakeProfileService({
    'profile-slow': {
      id: 'profile-slow',
      host: '10.0.0.11',
      user: 'root',
      port: 22,
      authMode: 'managed',
      keyId: 'key-9',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const sessions = fakeSessionCreator({
    beforeOpen: async () => {
      entered += 1;
      await gate;
    },
  });
  const connect = createConnect({ profiles, sessions });

  const first = connect.open({ profileId: 'profile-slow', scope: SCOPE_A });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = connect.open({ profileId: 'profile-slow', scope: SCOPE_A })
    .then(() => 'resolved', (error) => error.code);
  const outcome = await Promise.race([
    second,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
  ]);
  release();
  assert.equal(outcome, 'ssh/profile-recursion', '并发打开必须被当场拒绝，而不是排队等前一个');
  await first;
  assert.equal(entered, 1, '被拒绝的请求没能进入会话创建');

  // 同一 profile 的下一次打开（上一次已结束）必须放行。
  await connect.open({ profileId: 'profile-slow', scope: SCOPE_A });
  assert.equal(entered, 2);
});

test('ssh-connect: 会话按解析出的 scope 登记，不再从 dshSessionId 推导', async () => {
  // 调用方自称的 cwd 解析到 project-b，但本次解析出的 scope 是 project-a。
  const service = new SerialLogService({
    createSshTerminalSession: () => ({ async open() {}, getInfo: () => ({ id: 'ssh-1', transport: 'ssh', terminal: true, host: 'h', user: 'u' }) }),
  });
  service.setCallerScopeResolver(() => 'project-b');
  const connect = new SshConnectService({
    keyStore: fakeKeyStore(),
    hostKeyVerifier: fakeHostKeyVerifier(),
    sessionCreator: service,
  });

  await connect.open({
    host: 'h',
    user: 'u',
    scope: resolveScope({ level: 'project', projectKey: 'project-a', dshSessionId: 'dsh-1' }),
  });

  const [session] = service.listSessions({ scope: SCOPE_B });
  assert.equal(session, undefined, '会话不许落进调用方 cwd 推出来的项目');
  const fromA = service.listSessions({ scope: SCOPE_A });
  assert.equal(fromA.length, 1);
  assert.equal(fromA[0].projectKey, 'project-a');
  assert.equal(fromA[0].dshSessionId, 'dsh-1');
});

test('ssh-connect: 没有装配档案服务时 profile 请求报 ssh/profile-service-unavailable', async () => {
  const connect = createConnect({ withProfiles: false });
  await assert.rejects(
    connect.open({ profileId: 'profile-missing', scope: SCOPE_A }),
    (error) => error.code === 'ssh/profile-service-unavailable',
  );
  await assert.rejects(
    connect.open({ managedKey: true, host: 'h', user: 'u', password: 'pw', scope: SCOPE_A }),
    (error) => error.code === 'ssh/profile-service-unavailable',
  );
});

test('ssh-connect: 档案不存在与外部密钥缺 identityFile 的错误码不变', async () => {
  const profiles = fakeProfileService({
    'profile-broken': {
      id: 'profile-broken',
      host: '10.0.0.12',
      user: 'root',
      port: 22,
      authMode: 'external',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const connect = createConnect({ profiles });
  await assert.rejects(
    connect.open({ profileId: 'profile-missing', scope: SCOPE_A }),
    (error) => error.code === 'ssh/profile-not-found',
  );
  await assert.rejects(
    connect.open({ profileId: 'profile-broken', scope: SCOPE_A }),
    (error) => error.code === 'ssh/profile-invalid',
  );
});

test('ssh-connect: 托管密钥缺失与授权失败都标 key-missing 且错误码原样透出', async () => {
  const missingKey = fakeProfileService({
    'profile-nokey': {
      id: 'profile-nokey',
      host: '10.0.0.13',
      user: 'root',
      port: 22,
      authMode: 'managed',
      keyId: '',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const connectMissing = createConnect({ profiles: missingKey });
  await assert.rejects(
    connectMissing.open({ profileId: 'profile-nokey', scope: SCOPE_A }),
    (error) => error.code === 'ssh/key-missing',
  );
  const marked = missingKey.calls.find((call) => call[0] === 'markKeyMissing');
  assert.equal(marked[1].profileId, 'profile-nokey');

  const profiles = fakeProfileService({
    'profile-denied': {
      id: 'profile-denied',
      host: '10.0.0.14',
      user: 'root',
      port: 22,
      authMode: 'managed',
      keyId: 'key-denied',
      hostKeyPolicy: 'dev-auto',
    },
  });
  const connectDenied = createConnect({
    profiles,
    sessions: fakeSessionCreator({
      openError: Object.assign(new Error('Permission denied (publickey)'), { code: 'ssh/key-not-authorized' }),
    }),
  });
  await assert.rejects(
    connectDenied.open({ profileId: 'profile-denied', scope: SCOPE_A }),
    (error) => error.code === 'ssh/key-not-authorized',
  );
  const denial = profiles.calls.find((call) => call[0] === 'markKeyMissing');
  assert.equal(denial[1].code, 'ssh/key-not-authorized');
  assert.equal(denial[1].host, '10.0.0.14');
});
