/**
 * 主机组合根：把 §4.4 的 41 个动作实际依赖的服务**真的造出来**（§2.1 L5）。
 *
 * 这一层只做三件事：解析目录、`new` 实例、把实例按动作面的名字交出去。**不写业务逻辑**，
 * 也不 import 旧的 `index.js`（那是 DSH 插件形态的装配，§8.3 会退役）——这里照它同样的
 * 构造顺序重建一遍，保证"测试里绿"与"真启动起来"走的是同一批对象。
 *
 * 每个 `services.*` 键都对应动作面里确实会调用的方法；哪个服务真的没造出来，这里写清原因
 * （`unavailable`），动作面据此回**契约内已有的码**，绝不拿 `null` 糊过去。
 *
 * L5：什么都可以 import，但只在这里 `new`。
 */

import { basename, dirname, join } from 'node:path';
import { ChannelArchiveWriter, resolveLogArchiveDirectory, resolveLogArchiveSettings } from '../host/log-archive.js';
import { resolveRawLogSettings } from '../host/raw-log.js';
import { BENCH_REGISTRY_FILENAME, createBenchRegistry } from '../host/bench-registry.js';
import { authorizeHostAction } from '../host/actions.js';
import { createProductShell } from './product-shell.mjs';
import { createPrivateShell } from '../host/private-shell.js';
import { createBenchControl } from '../host/bench-control.js';
import { createBenchDeviceDirectory } from '../host/bench-device-directory.js';
import { createBenchIdentifyEvidence, createBenchIdentifyService } from '../host/bench-identify.js';
import { createBenchDiscovery, createBenchListService } from '../host/bench-discovery.js';
import { deploymentPolicyFromEnv } from '../host/mcp-catalog.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { createPortCatalog, listPorts } from '../host/port-catalog.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { flashBackendNotExecuted } from '../host/flash-backend-contract.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { createFlashRecordStore } from '../host/flash-records.js';
import { createDeviceTimelineStore } from '../host/device-timeline.js';
import { createDeviceEvidenceService } from '../host/device-evidence.js';
import { HostAuditLog } from '../host/host-audit.js';
import { createDeviceService } from '../host/device-service.js';
import { debugOpenOcdEnabled } from '../host/debug-gate.js';
import {
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY,
  DEBUG_OPENOCD_STM32U5_TARGET_CHIP,
  DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
  DEBUG_OPENOCD_STM32U5_TARGET_NAME,
  openOcdScriptsDirFor,
} from '../host/debug-openocd-adapter.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createLogicAnalyzerService } from '../host/logic-service.js';
import { SKY_ADAPTER } from '../host/logic-sky-adapter.js';
import { createCmsisDapV2Provider } from '../host/probe-cmsis-dap-v2.js';
import { createDefaultCmsisDapV2Provider } from '../host/cmsis-dap-winusb-reader.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { SerialLogService } from '../host/serial-service.js';
import { PersistentSessionStore, persistentSessionFilePath } from '../host/persistent-session-store.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { Ssh2CommandRunner, SshBootstrapService } from '../host/ssh-bootstrap-service.js';
import { SshCommandGuard } from '../host/ssh-command-guard.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { SshKeyStore } from '../host/ssh-key-store.js';
import { SshProfileService, SshAuditLog } from '../host/ssh-profile-service.js';
import { SshProfileStore } from '../host/ssh-profile-store.js';
import { HostKeyVerifier } from '../host/host-key-verifier.js';
import { createSshStorage, JsonFileDocumentStore } from '../host/ssh-storage.js';
import { ProjectRegistry } from '../host/project-registry.js';
import { createDeviceClaimStore } from '../host/device-claim-store.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { createPowerAnalyzerService } from '../host/power-service.js';
import { createEmk850Adapter } from '../host/power-emk850-adapter.js';
import { createPowerSerialTransportFactory } from '../host/power-serial-transport.js';

/**
 * 端口目录：壳端口目录与串口打开时的身份识别都只经它（`listPorts` 是唯一枚举入口）。
 *
 * 扫描缓存/节流/严格新鲜度统一由 `host/port-catalog.js` 的 `createPortCatalog` 维护：
 * `list` 供读口、`discover` 供打开/重连、`verify` 供烧录执行前检查（必须看到调用之后
 * 启动且成功的扫描；错误、取消、过旧结果都拒绝）。
 *
 * `serialport` 在第一次枚举时才被加载（`SerialPort.list`），所以主机起得来不需要插着设备。
 */
function createProductionPortCatalog() {
  return createPortCatalog({
    list: async () => {
      const { SerialPort } = await import('serialport');
      return listPorts({ list: () => SerialPort.list() });
    },
  });
}

/**
 * Low-power analyzer production device enumeration. Lazy-loads serialport only
 * when the power module asks; raw rows retain description / VID / PID fields
 * needed by the profile's exact identity match.
 */
async function listPowerSerialDevices() {
  const { SerialPort } = await import('serialport');
  return SerialPort.list();
}

/**
 * 活动会话表：`{ current(scope), select(scope, sessionId) }`，按项目键各记一个。
 *
 * 只活在这次主机运行期（会话本身也是），不落盘、不跨进程。
 */
function createActiveSessionTable() {
  const byProject = new Map();
  // 无项目作用域用独立内部键，绝不借用 `uncategorized`（那是已退役的旧迁移源项目键）。
  const keyOf = (scope) => {
    const projectKey = scope?.projectKey;
    return typeof projectKey === 'string' && projectKey !== ''
      ? `project\u0000${projectKey}`
      : 'scope\u0000none';
  };
  return {
    current(scope) {
      return byProject.get(keyOf(scope)) ?? null;
    },
    select(scope, sessionId) {
      if (sessionId === null || sessionId === undefined) byProject.delete(keyOf(scope));
      else byProject.set(keyOf(scope), sessionId);
      return sessionId ?? null;
    },
  };
}

/**
 * 受控调试门开启时装配生产默认 PR-1 flash 能力（OpenOCD JTAG/SWD 多后端）。
 *
 * 只构造对象，不启动进程；真实适配器在 launch 按需烧录提交前才创建。测试可通过
 * `debugFlashAdapterFactory` 替换底层适配器，仍走同一条生产组合路径。
 */
export function createProductionDebugFlashCapability({
  env,
  flashRecords,
  now,
  adapterFactory = null,
  fileSystem = null,
}) {
  if (!debugOpenOcdEnabled(env)) return null;
  const toolPath = typeof env?.SKYLIGHT_OPENOCD_PATH === 'string' ? env.SKYLIGHT_OPENOCD_PATH.trim() : '';
  const envScriptsDir = typeof env?.SKYLIGHT_OPENOCD_SCRIPTS === 'string'
    ? env.SKYLIGHT_OPENOCD_SCRIPTS.trim()
    : '';
  const scriptsDir = envScriptsDir !== ''
    ? envScriptsDir
    : (toolPath === '' ? '' : openOcdScriptsDirFor(toolPath));
  if (adapterFactory === null && (toolPath === '' || scriptsDir === '')) return null;
  const sharedOptions = {
    env,
    now,
    ...(adapterFactory === null ? {} : { adapterFactory }),
    ...(fileSystem === null ? {} : { fileSystem }),
  };
  const swdDefault = createOpenOcdFlashBackend({ profile: DEBUG_OPENOCD_PROFILE_SWD, ...sharedOptions });
  const swdStm32U5 = createOpenOcdFlashBackend({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetName: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
    targetConfig: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
    targetChip: DEBUG_OPENOCD_STM32U5_TARGET_CHIP,
    chipIdentity: DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY,
    ...sharedOptions,
  });
  const swdRouted = Object.freeze({
    id: swdDefault.id,
    transport: swdDefault.transport,
    profile: swdDefault.profile,
    capabilities: swdDefault.capabilities,
    execute(request, context) {
      const chip = typeof request?.expectedChip === 'string'
        ? request.expectedChip.trim().toLowerCase().replace(/[\s_-]+/g, '')
        : '';
      if (chip === '') {
        // 直接 Flash 请求缺 expectedChip 时绝不隐式假设 U5 或 f4 目标：fail-closed。
        return flashBackendNotExecuted(
          'flash/invalid-plan',
          'SWD Flash 请求必须显式提供 expectedChip，拒绝隐式回退到默认目标芯片',
          {
            reason: 'expected-chip-required',
            backend: swdDefault.id,
            transport: swdDefault.transport,
            action: typeof request?.action === 'string' ? request.action : null,
          },
          {
            backend: swdDefault.id,
            transport: swdDefault.transport,
            profile: swdDefault.profile,
            action: typeof request?.action === 'string' ? request.action : null,
          },
        );
      }
      const delegate = chip === 'stm32u5a5' ? swdStm32U5 : swdDefault;
      return delegate.execute(request, context);
    },
  });
  const backends = [
    createOpenOcdFlashBackend({ profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG, ...sharedOptions }),
    swdRouted,
  ];
  return createFlashCapability({
    backends,
    records: flashRecords,
    now,
    ...(fileSystem === null ? {} : { fileSystem }),
  });
}

/**
 * 装配 §4.4 需要的全部服务。
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   dataDir: string,
 *   logsDir?: string,
 *   fileSystem?: object,
 *   now?: () => number,
 *   warn?: (message: string) => void,
 *   // 事件总线（`HostEvents`）：状态迁移由服务在自己的迁移点发出（§4.5「事件与动作同源」）。
 *   events?: object | null,
 *   // 测试可替换的构造入口（生产不传，全用真对象）
 *   catalog?: object,
 *   // 串口传输层的既有注入点（`SerialLogService` 构造参数）原样透传；
 *   // 不传时行为与以前逐字相同（真 `SerialPortTransport`）。演示/测试用它注入假串口。
 *   transportFactory?: Function,
 *   // 测试可注入的 presence 轮询调度器（默认使用真实 setInterval）。
 *   presenceScheduler?: { setInterval: Function, clearInterval: Function },
 *   timelineOptions?: object,
 * }} options `dataDir` 是 SSH 五份档案所在的目录（§3.7）。
 * @returns {{
 *   sessions: object,
 *   ssh: object,
 *   logs: { archive: object },
 *   profiles: object,
 *   projects: object,
 *   guard: object,
 *   catalog: object,
 *   flash: object,
 *   timeline: object,
 *   evidence: object,
 *   audit: object,
 *   unavailable: string[],
 *   dispose: () => Promise<void>,
 * }}
 */
export function createHostServices({
  env = process.env,
  dataDir,
  logsDir = resolveLogArchiveDirectory({ env }),
  fileSystem = undefined,
  now = Date.now,
  warn = (message) => console.warn(message),
  catalog,
  transportFactory,
  events = null,
  timelineOptions = undefined,
  registry = null,
  clientRegistry = null,
  debugAdapterFactory = null,
  debugEnumerateProbes = null,
  debugCmsisDapV2Provider = null,
  debugCmsisDapProvider = null,
  debugReadCmsisDapV2Devices = null,
  debugCmsisDapV2Run = null,
  debugListSerialPorts = null,
  platform = process.platform,
  debugPnpQuery = null,
  debugPnpQueryTimeoutMs = null,
  debugFlashCapability = null,
  debugReadFirmwareIdentity = null,
  debugFlashAdapterFactory = null,
  debugFlashFileSystem = null,
  flashCapability = null,
  flashAdapterFactory = null,
  flashFileSystem = null,
  readFirmwareIdentity = null,
  serialSessionFactory = null,
  sshSessionFactory = null,
  flashToolOptions = null,
  sshTransportFactory = undefined,
  presenceScheduler = null,
  // item 326 optional logic analyzer module. Default off (env SKYLIGHT_LOGIC_MCP=1
  // or explicit logicMcpEnabled=true). Tests inject fake transport/enumerator.
  logicMcpEnabled = undefined,
  logicEnumerateDevices = null,
  logicTransportFactory = null,
  logicAdapter = null,
  logicSessionOptions = null,
  logicCalibratedExternalHz = null,
  logicMaxSessions = undefined,
  powerAdapter = null,
  powerEnumerateDevices = null,
  powerTransportFactory = null,
  powerStableInstanceIds = null,
  powerMcpEnabled = undefined,
  privateShell = null, productShell = null,
  // Override the list flag. Resolve independently enables the shared read-only inventory.
  benchListEnabled = undefined,
  benchRegistryPath = null,
  benchRegistry = null,
  benchReadDeviceDirectory = null,
  benchIdentifyBackend = null,
  benchListSkyInterfaces = null,
  benchScheduler = null,
  updateActivity = null,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new TypeError('createHostServices 需要 SSH 数据目录（dataDir）');
  }

  const portCatalog = catalog ?? createProductionPortCatalog();
  // DOT-007：跨角色（串口/调试）共享同一物理端口互斥实例（item195 唯一实现）。
  const physicalPortLock = new PhysicalPortLock();
  // G4：唯一共享注册表（含唯一 DevSessionIndex），串口/SSH/debug Channel 同一份登记。
  const sharedRegistry = registry ?? new SessionRegistry({ devSessionIndex: new DevSessionIndex() });

  // ① 串口服务：会话与传输由它自己造（`SerialPortTransport` 在打开端口时才加载原生模块）。
  //    `transportFactory` 不传时 `SerialLogService` 用真 `SerialPortTransport`，与以前一致。
  //    组合根传入唯一的 SessionRegistry（其内嵌唯一 DevSessionIndex），会话 open/close 同步登记。
  const persistentSessions = new PersistentSessionStore({
    filePath: persistentSessionFilePath({ logsDir }),
    now,
  });
  const serial = new SerialLogService({
    catalog: portCatalog,
    now,
    persistentSessions,
    transportFactory,
    registry: sharedRegistry,
    physicalPortLock,
    ...(presenceScheduler !== null && presenceScheduler !== undefined ? { presenceScheduler } : {}),
    ...(typeof serialSessionFactory === 'function' ? { createSession: serialSessionFactory } : {}),
    ...(typeof sshSessionFactory === 'function' ? { createSshTerminalSession: sshSessionFactory } : {}),
    ...(typeof transportFactory === 'function' ? { transportFactory } : {}),
    ...(typeof sshTransportFactory === 'function' && sshSessionFactory === null ? {
      createSshTerminalSession: (options) => new SshTerminalSession({ ...options, transportFactory: sshTransportFactory }),
    } : {}),
  });
  // 活动会话表（§4.4 B `sessions.activate`）：服务本体与两个会话对象都没有"谁被选中"这个概念，
  // 而它是**主机的选择**，不是会话的固有属性——挂在组合根装配出来的服务对象上，动作层只读它。
  // 按项目键各记一个：后到者覆盖；`null` 表示这个项目没有活动会话。
  serial.activeSessions = createActiveSessionTable();

  // 事件与动作同源（§4.5）：T1/T2/T3/T10 由服务在真实迁移点发出，动作层只补动作自己
  // 受理的那半条（`session.closing` / `session.opening` / `session.active`）。
  // 总线缺席时服务静默不发，不假装成功。
  serial.setEvents(events ?? null);

  // ② 日志归档：会话一开就落盘，与界面订不订阅无关。
  const logSettings = resolveLogArchiveSettings({ env });
  for (const warning of logSettings.warnings ?? []) warn(`[serial-log] ${warning}`);
  // 原始字节采集：owner 裁定默认开启；raw 与文本日志共用项目容量与会话目录。
  const rawSettings = resolveRawLogSettings(env);
  for (const warning of rawSettings.warnings ?? []) warn(`[serial-raw] ${warning}`);
  const archive = new ChannelArchiveWriter({
    directory: logsDir,
    retentionDays: logSettings.retentionDays,
    fsyncIntervalMs: logSettings.fsyncIntervalMs,
    maxProjectBytes: logSettings.maxProjectBytes,
    compressOnClose: logSettings.compressOnClose,
    pruneIntervalMs: logSettings.pruneIntervalMs,
    drainTimeoutMs: logSettings.drainTimeoutMs,
    rawEnabled: rawSettings.enabled,
    rawMaxBytesPerSession: rawSettings.maxBytesPerSession,
    onPruneEntry: ({ projectKey, directoryName, reason }) => {
      serial.noteArchivePruned({
        projectKey,
        removed: [{ directoryName, reason }],
      });
    },
    onPrune: ({ projects, deleted, evicted, freedBytes, errors, failed }) => {
      warn(
        `[serial-log] 日志清理：项目 ${projects} 个，按天删 ${deleted} 个，按容量淘汰 ${evicted} 个，`
        + `释放 ${freedBytes} 字节，错误 ${errors} 条${failed === true ? '（本次失败）' : ''}`,
      );
    },
    now,
  });
  serial.setLogArchive(archive);
  archive.startPruneTimer();

  // ③ SSH 五份档案与守卫：`createSshStorage` 是唯一把 dataDir 变成存储的地方（§8.1）。
  //    独立主机没有 DSH 的 `credentials` 服务，密钥走 0600 的文件存储（目录 0700）。
  //    `host-audit.json` 由同一个根给出（`hostAudit` 槽位），但**不是** SSH 域那份：
  //    两份审计不重叠（§6），所以各开各的文件。
  const storage = createSshStorage({ dataDir, fileSystem });
  const guard = new SshCommandGuard({ file: storage.guardFile });
  serial.setCommandGuard(guard);

  const keyStore = new SshKeyStore({ secretStore: storage.secrets });
  const profileStore = new SshProfileStore({ documentStore: storage.profiles, keyStore });
  const hostKeyVerifier = new HostKeyVerifier({ documentStore: storage.hostKeys, now });
  const sshAudit = new SshAuditLog({ documentStore: storage.audit, now });
  // 一个 bootstrap 实例两半共用：档案服务管密钥生命周期，连接装配在首次连接时调它。
  const bootstrapService = new SshBootstrapService({
    keyStore,
    profileStore,
    hostKeyVerifier,
    commandRunner: new Ssh2CommandRunner(),
    audit: sshAudit,
    now,
  });
  const profiles = new SshProfileService({
    profileStore,
    keyStore,
    hostKeyVerifier,
    bootstrapService,
    audit: sshAudit,
    projectKey: null,
    now,
  });
  // 「打开 SSH」的唯一入口（§8）：档案 / 首次安装 / 重装 / 直连都在它里面分派。
  const ssh = new SshConnectService({
    profileService: profiles,
    keyStore,
    hostKeyVerifier,
    bootstrapService,
    sessionCreator: serial,
  });

  // ③b 第三阶段：跨周期证据时间线（独立持久化文档槽位，Host 重启后可读）。
  const deviceTimeline = createDeviceTimelineStore({
    documentStore: storage.deviceTimeline,
    now,
    ...(timelineOptions !== null && typeof timelineOptions === 'object' ? timelineOptions : {}),
  });

  // ④ 烧录：字段级契约是 `flash-tool` 的 `PARAMETERS`，动作面只转发。
  const flashRecords = createFlashRecordStore({ documentStore: storage.flashRecords });
  // 第三阶段：证据服务接真实串口生命周期/日志行/缺口钩子；报告只读，不碰传输。
  const evidence = createDeviceEvidenceService({
    timeline: deviceTimeline,
    sessions: serial,
    flashRecords,
    now,
  });
  const flash = createSerialFlashTool({ service: serial, now, records: flashRecords, timeline: evidence, ...(flashToolOptions ?? {}) });

  // ⑤ 主机级审计（§6）：动作面每写一次烧录就落一行（`host-audit.json`，0600 + 环形 2000 条）。
  //    `session/scope-required` 由动作层先拒，未接线/参数错都不写——审计只记"真发生过的动作"。
  // 生产磁盘存储不可写时（如 WSL 缺 koffi 原生维护锁的测试环境），不把"夹具无磁盘"
  // 误判成"生产审计故障"；真实 Windows 仍逐字节写 host-audit.json 并在故障时拒绝高影响操作。
  const hostAuditStore = storage.hostAudit;
  const hostAudit = new HostAuditLog({ documentStore: hostAuditStore, now });

  // ⑥ 批次 1A：最小设备/端点/运行目录。内部动作（devices.* / runs.*）从这里取模型；
  //    不新增 MCP 工具，也不改变 41 个公开动作。
  const devices = createDeviceService({ now });
  // PR #9：首次连接认领只记录项目/稳定设备身份的持久归属（不作授权门）。
  const deviceClaims = createDeviceClaimStore({
    documentStore: storage.deviceClaims,
    now,
  });
  // N3：会话关闭 / 串口断开（presence offline）直接驱动设备模型失效；只读动作的名单同步
  // 仍然保留（DeviceService #syncSessions），两条路都到位。
  devices.attachSessionService(serial);

  // ⑦ v2.0 五工具：唯一真实调试执行入口。默认关闭（三条门见 host/debug-gate.js）；
  //    关闭时只是不建适配器/进程/计时器/监听的普通对象。v1.3 起旧 D1 sim.debug /
  //    D4 debug.openocd 壳入口与专用服务已删除，五工具关闭时不再回退到旧入口。
  // ⑧ owner 2026-12-22：项目注册表（数据根 `projects.json`）。已有会话 / SSH 记录里
  //    出现过的 projectKey 只合并展示，不改写旧档案；uncategorized 不当作普通项目。
  const legacyProjectKeys = async () => {
    const keys = [];
    try {
      const listed = typeof serial.listSessions === 'function'
        ? serial.listSessions({ scope: GLOBAL_SCOPE })
        : [];
      for (const entry of Array.isArray(listed) ? listed : []) {
        if (typeof entry?.project === 'string') keys.push(entry.project);
      }
    } catch {
      // 旧会话列表读取失败不阻断项目列表。
    }
    const addFromDocument = async (store, collect) => {
      if (store === null || typeof store?.read !== 'function') return;
      try {
        const document = await store.read();
        for (const key of collect(document)) keys.push(key);
      } catch {
        // 单份旧档案损坏时忽略该来源，项目注册表自身仍可用。
      }
    };
    await addFromDocument(storage.profiles, (doc) => Object.keys(doc?.projects ?? {}));
    await addFromDocument(storage.audit, (doc) => (Array.isArray(doc?.events) ? doc.events.map((entry) => entry?.projectKey) : []));
    await addFromDocument(storage.hostAudit, (doc) => (Array.isArray(doc?.entries) ? doc.entries.map((entry) => entry?.project) : []));
    return keys;
  };
  const projectDocumentStore = storage.projects;
  const projects = new ProjectRegistry({
    documentStore: projectDocumentStore,
    now,
    legacyKeys: legacyProjectKeys,
    warn,
  });

  const enabled = debugOpenOcdEnabled(env);
  const explicitDebugFlashCapability = debugFlashCapability ?? flashCapability;
  const resolvedFlashAdapterFactory = debugFlashAdapterFactory ?? flashAdapterFactory;
  const resolvedFlashFileSystem = debugFlashFileSystem ?? flashFileSystem;
  const hostDebugFlashCapability = explicitDebugFlashCapability
    ?? (enabled
      ? createProductionDebugFlashCapability({
        env,
        flashRecords,
        now,
        adapterFactory: typeof resolvedFlashAdapterFactory === 'function' ? resolvedFlashAdapterFactory : null,
        fileSystem: resolvedFlashFileSystem !== null
          && typeof resolvedFlashFileSystem === 'object'
          && typeof resolvedFlashFileSystem.stat === 'function'
          && typeof resolvedFlashFileSystem.readFile === 'function'
          ? resolvedFlashFileSystem
          : null,
      })
      : null);
  // 零人工审批：Host 自持项目作用域/设备/动作/有效期/撤权记录，不读人工台账与 grant 文件。
  const controlAuthorizer = createControlAuthorizer({ now });
  serial.controlAuthorizer = controlAuthorizer;
  const resolvedCmsisProvider = debugCmsisDapV2Provider ?? debugCmsisDapProvider ?? (
    typeof debugReadCmsisDapV2Devices === 'function'
      ? createCmsisDapV2Provider({ readDevices: debugReadCmsisDapV2Devices })
      : createDefaultCmsisDapV2Provider({
        platform,
        env,
        ...(typeof debugCmsisDapV2Run === 'function' ? { run: debugCmsisDapV2Run } : {}),
      })
  );
  const debugTools = createDebugToolService({
    enabled,
    deferLedger: true,
    devices,
    serial,
    audit: hostAudit,
    events,
    env,
    now,
    registry: sharedRegistry,
    clientRegistry,
    controlAuthorizer,
    deviceClaims,
    physicalPortLock,
    persistentSessions,
    ...typeof debugAdapterFactory === 'function' ? { adapterFactory: debugAdapterFactory } : {},
    ...typeof debugEnumerateProbes === 'function' ? { enumerateProbes: debugEnumerateProbes } : {},
    ...(resolvedCmsisProvider === null || resolvedCmsisProvider === undefined
      ? {}
      : { cmsisDapV2Provider: resolvedCmsisProvider }),
    ...(typeof debugCmsisDapV2Run === 'function' ? { cmsisDapV2Run: debugCmsisDapV2Run } : {}),
    platform,
    ...typeof debugListSerialPorts === 'function' ? { listSerialPorts: debugListSerialPorts } : {},
    ...typeof debugPnpQuery === 'function' ? { pnpQuery: debugPnpQuery } : {},
    ...(debugPnpQueryTimeoutMs === null || debugPnpQueryTimeoutMs === undefined
      ? {}
      : { pnpQueryTimeoutMs: debugPnpQueryTimeoutMs }),
    ...(hostDebugFlashCapability === null || hostDebugFlashCapability === undefined
      ? {}
      : { flashCapability: hostDebugFlashCapability }),
    ...((debugReadFirmwareIdentity ?? readFirmwareIdentity) === null || (debugReadFirmwareIdentity ?? readFirmwareIdentity) === undefined
      ? {}
      : { readFirmwareIdentity: debugReadFirmwareIdentity ?? readFirmwareIdentity }),
  });
  // Debug 持久卡实时状态叠加：只读观测来源接到串口服务（不改变 listSessions 形状）。
  if (typeof serial.setDebugObservationSource === 'function') serial.setDebugObservationSource(debugTools);

  // ⑨ item 326 optional logic analyzer (independent module, default off). The
  //    production WinUSB/koffi module is imported lazily only when a call needs
  //    enumeration or transport; tests always inject fake devices/transports.
  const logicEnabled = logicMcpEnabled !== undefined && logicMcpEnabled !== null
    ? logicMcpEnabled === true
    : env?.SKYLIGHT_LOGIC_MCP === '1';
  let logic = null;
  if (logicEnabled) {
    const resolvedEnumerate = typeof logicEnumerateDevices === 'function'
      ? logicEnumerateDevices
      : async () => {
        const transportModule = await import('../host/logic-winusb-transport.js');
        return transportModule.enumerateLogicDevices();
      };
    const resolvedTransportFactory = typeof logicTransportFactory === 'function'
      ? logicTransportFactory
      : async ({ device }) => {
        const transportModule = await import('../host/logic-winusb-transport.js');
        return transportModule.createWinUsbLogicTransport({ device });
      };
    const baseSessionOptions = logicSessionOptions !== null && typeof logicSessionOptions === 'object'
      ? { ...logicSessionOptions }
      : {};
    const calibrated = logicCalibratedExternalHz !== null && logicCalibratedExternalHz !== undefined
      ? { calibratedExternalHz: logicCalibratedExternalHz }
      : {};
    logic = createLogicAnalyzerService({
      adapter: logicAdapter ?? SKY_ADAPTER,
      physicalPortLock,
      sessions: serial,
      enumerateDevices: resolvedEnumerate,
      transportFactory: resolvedTransportFactory,
      audit: hostAudit,
      controlAuthorizer,
      now,
      ...(Number.isInteger(logicMaxSessions) && logicMaxSessions > 0 ? { maxSessions: logicMaxSessions } : {}),
      sessionOptions: { ...baseSessionOptions, ...calibrated },
    });
  }

  // ⑨ item 321：可选低功耗分析仪模块。共享同一物理端口互斥实例与主机审计；
  //    枚举/传输均延迟到真正使用时，未插设备不加载原生串口模块。默认不挂 MCP 命名空间。
  const stableIds = Array.isArray(powerStableInstanceIds)
    ? powerStableInstanceIds
    : (typeof env?.SKYLIGHT_POWER_STABLE_IDS === 'string' && env.SKYLIGHT_POWER_STABLE_IDS.trim() !== ''
      ? env.SKYLIGHT_POWER_STABLE_IDS.split(',').map((value) => value.trim()).filter((value) => value !== '')
      : null);
  const resolvedPowerAdapter = powerAdapter ?? createEmk850Adapter(stableIds === null ? {} : { stableInstanceIds: stableIds });
  const power = createPowerAnalyzerService({
    adapter: resolvedPowerAdapter,
    physicalPortLock,
    enumerateDevices: typeof powerEnumerateDevices === 'function' ? powerEnumerateDevices : listPowerSerialDevices,
    transportFactory: typeof powerTransportFactory === 'function'
      ? powerTransportFactory
      : createPowerSerialTransportFactory(),
    audit: hostAudit,
    controlAuthorizer,
    now,
  });
  const resolvedPowerMcp = powerMcpEnabled !== undefined && powerMcpEnabled !== null
    ? powerMcpEnabled === true
    : env?.SKYLIGHT_POWER_MCP === '1';

  // ⑩ list 或 resolve 任一开启即装配共享只读盘点服务，目录仍按各自开关曝光。
  //    启用时装配真实 BenchRegistry（<storageRoot>/benches.json）+ 只读 discovery + HostAuditLog。
  const benchPolicy = deploymentPolicyFromEnv(env);
  const resolvedBenchListEnabled = benchListEnabled !== undefined && benchListEnabled !== null
    ? benchListEnabled === true
    : benchPolicy.benchList === true;
  const shellCommits = new WeakMap();
  let bench = null;
  if (resolvedBenchListEnabled || benchPolicy.benchResolve || benchPolicy.benchBind) {
    const benchStorageRoot = basename(dataDir).toLowerCase() === 'ssh' ? dirname(dataDir) : dataDir;
    const resolvedBenchPath = typeof benchRegistryPath === 'string' && benchRegistryPath.trim() !== ''
      ? benchRegistryPath.trim()
      : join(benchStorageRoot, BENCH_REGISTRY_FILENAME);
    const resolvedBenchRegistry = benchRegistry ?? createBenchRegistry({
      path: resolvedBenchPath,
      platform,
      now,
    });
    // Respect the existing offline host fixture without masking injected observations.
    const offline = env?.DSH_REAL_SERIAL_PORT === '__SKYLIGHT_CI_NO_DEVICE__';
    const benchDiscovery = createBenchDiscovery({
      readDeviceDirectory: typeof benchReadDeviceDirectory === 'function'
        ? benchReadDeviceDirectory
        : createBenchDeviceDirectory({
          platform,
          listSerial: powerEnumerateDevices ?? (offline ? () => [] : listPowerSerialDevices),
          powerProfile: resolvedPowerAdapter.profile,
          listSky: benchListSkyInterfaces ?? (offline ? () => [] : undefined),
          queryPnp: debugPnpQuery ?? undefined,
        }),
      ...(typeof benchReadDeviceDirectory === 'function' ? {} : { staleAfterMs: 1000 }),
      registry: resolvedBenchRegistry,
      now,
      ...(benchScheduler !== null && benchScheduler !== undefined ? { scheduler: benchScheduler } : {}),
    });
    const inventory = createBenchListService({
      discovery: benchDiscovery,
      registry: resolvedBenchRegistry,
      audit: hostAudit,
      now,
    });
    const evidence = createBenchIdentifyEvidence(benchDiscovery);
    bench = benchPolicy.benchBind || benchPolicy.benchResolve ? createBenchControl({
      captureIdentity: evidence.capture, shellCommits,
      physicalPortLock, allowWrites: benchPolicy.benchBind,
      inventory, registry: resolvedBenchRegistry, controlAuthorizer, authorizeHostAction, audit: hostAudit, updateActivity,
      occupied: (conflicts) => serial.listSessions({ scope: GLOBAL_SCOPE }).some(row => conflicts(row.sessionType, row.path))
        || debugTools.stats().reservations > 0 || power.hasActiveSessions || (logic?.sessions().length ?? 0) > 0,
    }) : inventory;
    if (benchPolicy.benchResolve) {
      bench = createBenchIdentifyService({
        control: bench, publishEvidence: evidence.publishEvidence, backend: benchIdentifyBackend, now,
        debugEnabled: () => debugOpenOcdEnabled(env), authorizeHostAction, controlAuthorizer, audit: hostAudit,
      });
    }
  }

  const shellFactory = productShell ? createProductShell : privateShell && createPrivateShell;
  const shell = shellFactory && shellFactory({
    source: privateShell, discovery: productShell, projects, audit: hostAudit, controlAuthorizer, bench, logic, shellCommits, updateActivity,
    policy: { ...benchPolicy, benchList: resolvedBenchListEnabled, logic: logicEnabled },
  });

  return {
    ...(shell ? { privateShell: shell } : {}),
    controlAuthorizer,
    sessions: serial,
    persistentSessions,
    ssh,
    logs: { archive },
    profiles,
    guard,
    catalog: portCatalog,
    flash,
    timeline: deviceTimeline,
    evidence,
    audit: hostAudit,
    devices,
    projects,
    deviceClaims,
    debugTools,
    logic,
    logicMcpEnabled: logicEnabled,
    power,
    powerMcpEnabled: resolvedPowerMcp,
    bench,
    benchListEnabled: resolvedBenchListEnabled,
    // 空数组 = 全部装配成功；有内容就是"哪一项没造出来、为什么"，由调用方决定怎么报。
    unavailable: [],
    async dispose() {
      try { await shell?.emergencyStop(); } catch { /* continue shutting down services */ }
      archive.stopPruneTimer?.();
      bench?.stop?.();
      await logic?.dispose?.();
      await power.dispose?.();
      await debugTools.dispose?.();
      devices.dispose?.();
      await serial.dispose();
      await evidence.dispose();
      portCatalog.dispose?.();
    },
  };
}
