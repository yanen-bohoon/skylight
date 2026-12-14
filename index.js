import { SerialPort } from 'serialport';
import { WebSocketServer } from 'ws';
import { listPorts } from './host/port-catalog.js';
import { SerialPortTransport } from './host/serial-transport.js';
import { SerialSession } from './host/serial-session.js';
import { SerialLogService } from './host/serial-service.js';
import { registerSerialLogStream } from './host/stream.js';
import { registerSshTerminalStream } from './host/ssh-terminal-stream.js';
import { registerXtermAssets } from './host/xterm-assets.js';
import { registerSerialLogTool } from './host/agent-tool.js';
import { registerSerialSessionTool } from './host/session-tool.js';
import { registerSerialFlashTool, createSerialFlashTool } from './host/flash-tool.js';
import { registerSshTerminalTool } from './host/ssh-tool.js';
import { createSerialCliBridge } from './host/serial-cli-bridge.js';
import { SshKeyStore } from './host/ssh-key-store.js';
import { SshProfileStore } from './host/ssh-profile-store.js';
import { HostKeyVerifier } from './host/host-key-verifier.js';
import { Ssh2CommandRunner, SshBootstrapService } from './host/ssh-bootstrap-service.js';
import { SshProfileService, SshAuditLog } from './host/ssh-profile-service.js';
import { SshConnectService } from './host/ssh-connect.js';
import { createSshStorage } from './host/ssh-storage.js';
import { SshCommandGuard } from './host/ssh-command-guard.js';
import { SshTerminalArchiveStore } from './host/ssh-terminal-archive.js';
import {
  createSerialLogFetchHandler,
  createSerialLogRpcHandler,
  SERIAL_LOG_ALIAS_ROUTES,
  SERIAL_LOG_ROUTES,
} from './host/rpc.js';
import { createCallerScopeResolver } from './host/caller-scope.js';
import {
  SerialLogArchive,
  resolveLogArchiveDirectory,
  resolveLogArchiveSettings,
} from './host/log-archive.js';

/** Host half of the IO Workbench bundle; the Client module owns the sidebar entry and panel UI. */
export const inject = ['connection', 'webServer', 'credentials', 'sessions'];

export function apply(ctx) {
  const catalog = {
    list({ signal } = {}) {
      return listPorts({ list: () => SerialPort.list(), signal });
    },
  };

  const service = new SerialLogService({
    catalog,
    // In-process transport opens the port directly. Spawning a worker per
    // reconnect costs 2-4s on Windows, which swallows the device boot log.
    transportFactory: (options) => new SerialPortTransport(options),
  });

  // 收数据只依赖磁盘：每装配出一行就进归档的写队列，界面订不订阅都一样。
  // 配置面（保留期 / fsync 窗口 / 容量上限 / 收尾压缩 / 定时清理）见 README
  // 「串口日志落盘与保留期」；非法值不静默，启动时打成告警。
  const logSettings = resolveLogArchiveSettings();
  for (const warning of logSettings.warnings) {
    console.warn(`[serial-log] ${warning}`);
  }
  const logArchive = new SerialLogArchive({
    directory: resolveLogArchiveDirectory(),
    retentionDays: logSettings.retentionDays,
    fsyncIntervalMs: logSettings.fsyncIntervalMs,
    maxProjectBytes: logSettings.maxProjectBytes,
    compressOnClose: logSettings.compressOnClose,
    pruneIntervalMs: logSettings.pruneIntervalMs,
    drainTimeoutMs: logSettings.drainTimeoutMs,
    // 定时清理只留一行汇总（owner 要求「别刷屏」）。
    onPrune: ({ projects, deleted, evicted, freedBytes, errors, failed }) => {
      console.info(
        `[serial-log] 日志清理：项目 ${projects} 个，按天删 ${deleted} 个，按容量淘汰 ${evicted} 个，`
        + `释放 ${freedBytes} 字节，错误 ${errors} 条${failed === true ? '（本次失败）' : ''}`,
      );
    },
  });
  service.setLogArchive(logArchive);
  // 低频兜底清理：长期不开面板也不会一直堆。打开页面时的那次由 item 27 的 RPC 发。
  logArchive.startPruneTimer();

  const storage = createSshStorage({ credentials: ctx.credentials });
  const commandGuard = new SshCommandGuard({ file: storage.guardFile });
  service.setCommandGuard(commandGuard);
  service.setSshArchiveStore(new SshTerminalArchiveStore({ documentStore: storage.archives }));
  const keyStore = new SshKeyStore({ secretStore: storage.secrets });
  const profileStore = new SshProfileStore({ documentStore: storage.profiles, keyStore });
  const hostKeyVerifier = new HostKeyVerifier({ documentStore: storage.hostKeys });
  const sshAudit = new SshAuditLog({ documentStore: storage.audit });
  // One bootstrap instance for both halves: the profile service owns the key
  // lifecycle, the connection assembly calls bootstrap/cleanup during a first
  // connection.
  const sshBootstrapService = new SshBootstrapService({
    keyStore,
    profileStore,
    hostKeyVerifier,
    commandRunner: new Ssh2CommandRunner(),
    audit: sshAudit,
  });
  const sshProfileService = new SshProfileService({
    profileStore,
    keyStore,
    hostKeyVerifier,
    bootstrapService: sshBootstrapService,
    audit: sshAudit,
    projectKey: null,
  });
  // The one door for "open SSH": panel RPC, the agent tool and the CLI bridge
  // all hand it a request; it resolves profile/first-install/reinstall/direct
  // and drives the session service with the resolved parameters and scope.
  const sshConnect = new SshConnectService({
    profileService: sshProfileService,
    keyStore,
    hostKeyVerifier,
    bootstrapService: sshBootstrapService,
    sessionCreator: service,
  });

  // Declared before every consumer: the CLI bridge, the RPC handler, both
  // upgrade streams and the serial tools all resolve the caller's project
  // through this one function.
  const resolveCallerScope = createCallerScopeResolver({ sessions: ctx.sessions });
  service.setCallerScopeResolver(resolveCallerScope);
  const flashTool = createSerialFlashTool({ service, resolveCallerScope });
  const cliBridge = createSerialCliBridge({ service, flashTool, sshConnect, resolveCallerScope });

  const handler = createSerialLogRpcHandler({
    catalog,
    service,
    sshProfileService,
    sshConnect,
    resolveCallerScope,
    commandGuard,
    logArchive,
  });

  for (const route of SERIAL_LOG_ROUTES) {
    const fetchHandler = createSerialLogFetchHandler({
      handler,
      method: route.method,
      endpoint: route.endpoint,
    });
    ctx.effect(() => ctx.connection.fetch.register({
      path: route.path,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: fetchHandler,
    }), `serial-log: rpc ${route.endpoint}`);
  }

  // DSH 侧的冻结动作别名（例如 ports.list → ports/list）：与主路由同一处理器，
  // 单独注册，不进 26 条 SERIAL_LOG_ROUTES。
  for (const route of SERIAL_LOG_ALIAS_ROUTES) {
    const fetchHandler = createSerialLogFetchHandler({
      handler,
      method: route.method,
      endpoint: route.endpoint,
    });
    ctx.effect(() => ctx.connection.fetch.register({
      path: route.path,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: fetchHandler,
    }), `serial-log: alias rpc ${route.method}`);
  }

  ctx.effect(() => registerSerialLogStream({
    webServer: ctx.webServer,
    connection: ctx.connection,
    service,
    WebSocketServer,
    resolveCallerScope,
  }), 'serial-log: stream');

  ctx.effect(() => registerSshTerminalStream({
    webServer: ctx.webServer,
    connection: ctx.connection,
    service,
    WebSocketServer,
    resolveCallerScope,
  }), 'serial-log: ssh terminal stream');

  ctx.effect(() => registerXtermAssets({ webServer: ctx.webServer }), 'serial-log: xterm assets');

  ctx.effect(() => () => {
    void cliBridge.dispose();
    service.dispose();
  }, 'serial-log: service');

  registerSerialLogTool(ctx, { catalog, service, resolveCallerScope });
  registerSerialSessionTool(ctx, { service, resolveCallerScope });
  registerSerialFlashTool(ctx, { service, resolveCallerScope });
  registerSshTerminalTool(ctx, { service, sshProfileService, sshConnect });
}

