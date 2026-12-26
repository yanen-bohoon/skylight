/**
 * U35 `@real-ssh`：真 SSH 的 exec 回读与守卫拦截审计。
 *
 * 连接走生产路径：`SshTerminalSession` → `Ssh2PtyTransport`（真 ssh2，不 mock 协议、不 mock PTY）。
 * 守卫也是生产那一份 `host/ssh-command-guard.js`，命中后由 `host/ssh-guard-audit.js` 落
 * `host-audit.json`——本文件读的是**落盘的那一行**，不是内存里的返回值。
 *
 * 环境：`DSH_REAL_SSH_HOST` / `DSH_REAL_SSH_PORT`（缺省 127.0.0.1:12222）/ `DSH_REAL_SSH_USER`
 * / `DSH_REAL_SSH_PASSWORD` 或 `DSH_REAL_SSH_KEY`。缺环境时 `{ skip: 'no real ssh' }`，
 * **skip 不算通过**：清单逐条写在 `deliverables/U-standalone-host-集成验收记录.md`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ssh2PtyTransport } from '../host/ssh-pty.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { SshCommandGuard } from '../host/ssh-command-guard.js';
import { HostAuditLog, HOST_AUDIT_FILENAME, hostAuditCommandDigest } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';

const DEFAULT_PORT = 12222;

function sshTarget() {
  const host = (process.env.DSH_REAL_SSH_HOST ?? '127.0.0.1').trim();
  const port = Number(process.env.DSH_REAL_SSH_PORT ?? DEFAULT_PORT);
  return { host, port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT };
}

function authOf() {
  const password = process.env.DSH_REAL_SSH_PASSWORD;
  const keyFile = process.env.DSH_REAL_SSH_KEY;
  if (typeof password === 'string' && password !== '') return { password };
  if (typeof keyFile === 'string' && keyFile !== '') return { identityFile: keyFile };
  return null;
}

/**
 * 有没有真 SSH：先看 TCP 端口通不通（不通就是"没有环境"，skip），再看有没有凭据。
 * 端口通但连不上/认证失败是**环境坏了**，不是"没有环境"——那种要 fail，别拿 skip 遮。
 */
async function probe() {
  const { host, port } = sshTarget();
  const auth = authOf();
  const user = (process.env.DSH_REAL_SSH_USER ?? '').trim();
  if (user === '' || auth === null) return { skip: 'no real ssh (DSH_REAL_SSH_USER and DSH_REAL_SSH_PASSWORD/DSH_REAL_SSH_KEY are required)' };
  const reachable = await new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
  return reachable ? { host, port, user, auth } : { skip: 'no real ssh' };
}

function waitFor(predicate, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out after ${timeoutMs}ms waiting for ${what}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

/**
 * 一条真 SSH 会话 + 一个真动作面 + 一个真 `HostAuditLog`（写临时目录里的 `host-audit.json`）。
 *
 * exec 走动作面 `ssh.exec` 而不是另拼一条连接：`stdout`/`stderr`/`exitCodeKnown` 的语义与
 * 守卫边界都写死在动作面（§4.4 D），测试绕过去就证明不了交付的东西。
 * 审计目录用临时目录而不是 `$SKYLIGHT_HOME` 下的存储根：验收证据要能原样贴进记录，也不能污染 owner 的档案。
 */
async function createHarness(target, { guard = null } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'u35-real-ssh-'));
  const auditFile = join(directory, HOST_AUDIT_FILENAME);
  const audit = new HostAuditLog({ documentStore: new JsonFileDocumentStore({ path: auditFile }) });
  const session = new SshTerminalSession({
    id: `u35-real-ssh-${Date.now()}`,
    host: target.host,
    user: target.user,
    port: target.port,
    // 凭据走会话的正式字段（`password` / `identityFile`），会话再把它交给 transportFactory。
    ...target.auth,
    connectTimeoutMs: 10_000,
    cols: 120,
    rows: 30,
    transportFactory: (options) => new Ssh2PtyTransport(options),
    ...guard === null ? {} : { commandGuard: guard },
  });
  await session.open();

  // 动作面从 CLI 那条路进来（`kind:'cli'` 是 agent 侧，壳的 human 输入不走守卫）。
  const rootToken = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 11 + 5) & 0xff)).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const sessions = {
    getSshTerminalSession: () => session,
    writeTerminalInput: async () => assert.fail('agent input must not take the human path'),
  };
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions, guard, audit } });
  return {
    session,
    auditFile,
    call: (action, params) => dispatcher.dispatch(
      { action, params, client: { kind: 'cli', pid: process.pid, name: 'u35-real-ssh' } },
      { token: rootToken },
    ),
    async close() {
      await session.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('@real-ssh ssh exec returns real stdout and exitCode', async (t) => {
  const found = await probe();
  if (found.skip !== undefined) {
    t.skip(found.skip);
    return;
  }
  const harness = await createHarness(found);
  try {
    // 一条命令同时给三样证据：stdout 内容、退出码 0、以及一次非零退出码（证明退出码是读回来的，
    // 不是常量 0）。PTY 合并流：stderr 恒为空字符串（§4.4 D）。
    const okRun = await harness.call('ssh.exec', { sessionId: harness.session.id, command: 'printf "U35-REAL-STDOUT\\n"', timeoutMs: 20_000 });
    assert.equal(okRun.ok, true, JSON.stringify(okRun));
    const okValue = okRun.value;
    assert.equal(okValue.exitCode, 0, `exitCode must be the remote one, stdout=${JSON.stringify(okValue.stdout)}`);
    assert.equal(okValue.exitCodeKnown, true);
    assert.equal(okValue.stderr, '');
    assert.ok(okValue.stdout.includes('U35-REAL-STDOUT'), `stdout must carry the remote output, got ${JSON.stringify(okValue.stdout)}`);

    const failRun = await harness.call('ssh.exec', { sessionId: harness.session.id, command: 'exit 7', timeoutMs: 20_000 });
    assert.equal(failRun.ok, true, JSON.stringify(failRun));
    assert.equal(failRun.value.exitCode, 7, 'a non-zero remote exit code must come back as-is');
    assert.equal(failRun.value.exitCodeKnown, true);

    t.diagnostic(`@real-ssh exec: target=${found.user}@${found.host}:${found.port} completion=${okValue.completion} exitCode=${okValue.exitCode} stdoutChars=${okValue.stdout.length} nonzeroExitCode=${failRun.value.exitCode}`);
  } finally {
    await harness.close();
  }
});

test('@real-ssh an agent command matching a guard rule is blocked and audited', async (t) => {
  const found = await probe();
  if (found.skip !== undefined) {
    t.skip(found.skip);
    return;
  }
  const guard = new SshCommandGuard({ state: { enabled: { A: true, B: false, C: false, custom: false } } });
  const harness = await createHarness(found, { guard });
  const { session, auditFile, call } = harness;
  const command = 'rm -rf /';
  try {
    const blocked = await call('ssh.write', { sessionId: session.id, data: `${command}\n` });
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.error.code, 'terminal/command-blocked');
    assert.equal(blocked.error.details.rule.id, 'A1');

    // 落盘证据：`host-audit.json` 里必须有一行 outcome:'blocked'、码为守卫码、规则 A1，
    // 且命令全文不落盘（只留长度 + 摘要，§6）。
    const document = JSON.parse(await readFile(auditFile, 'utf8'));
    const entry = document.entries.find((candidate) => candidate.code === 'terminal/command-blocked');
    assert.ok(entry !== undefined, `host-audit.json must contain the guard block: ${JSON.stringify(document.entries)}`);
    assert.equal(entry.outcome, 'blocked');
    assert.equal(entry.sessionType, 'ssh');
    assert.equal(entry.sessionId, session.id);
    assert.equal(entry.details.rule, 'A1');
    assert.equal(entry.actor, 'agent');
    assert.equal(JSON.stringify(entry).includes(command), false, 'the raw command must not be written to disk');
    // 落盘的是「长度 + sha256 前 12 位」，不是明文（`sanitizeDetails` 的 `command` 分支）。
    assert.equal(entry.details.commandChars, command.length);
    assert.equal(entry.details.commandDigest, hostAuditCommandDigest(command));

    // 会话自己也记了一条 [blocked] 行（UI S19 的红色「已拦截」条读的就是它）：
    // 行里是「命令 — 规则标题」，规则 id 在 `getBlockedNotices()` 里（与既有守卫用例同口径）。
    const transcript = session.getSnapshot().lines.map((line) => line.text);
    assert.ok(transcript.some((line) => line.includes('[blocked]') && line.includes(command)), JSON.stringify(transcript));
    const notices = session.getBlockedNotices();
    assert.equal(notices.at(-1)?.rule?.id, 'A1');

    // 反证：同一会话上一条正常命令照旧能跑通，说明拦的是命令不是连接。
    const allowed = await call('ssh.exec', { sessionId: session.id, command: 'printf "U35-GUARD-PASS\\n"', timeoutMs: 20_000 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.value.exitCode, 0);
    assert.ok(allowed.value.stdout.includes('U35-GUARD-PASS'));

    t.diagnostic(`@real-ssh guard: rule=${entry.details.rule} code=${entry.code} actor=${entry.actor} digest=${entry.details.commandDigest} chars=${entry.details.commandChars}`);
  } finally {
    await harness.close();
  }
});
