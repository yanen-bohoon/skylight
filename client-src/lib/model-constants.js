// Session, SSH and card constants consumed by the Client state models.

/** Plugin identity; every Client registration and RPC scope is keyed by it. */
export const KIND = 'serial-log';

export const SSH_DEFAULT_PORT = 22;

export const SSH_PORT_MIN = 1;

export const SSH_PORT_MAX = 65535;

export const SSH_AUTH_MODES = Object.freeze(['legacy', 'external', 'managed']);

export const SSH_LOGIN_DRAFT = Object.freeze({
      host: '',
      name: '',
      // 空串 = 不分组（沿用调用方作用域）；设备重连时填回记录里的项目。
      projectKey: '',
      user: '',
      port: String(SSH_DEFAULT_PORT),
      identityFile: '',
      password: '',
      // `legacy` keeps the pre-profile temporary-password/key-file flow as the
      // default so existing scripts and tests never change behavior implicitly.
      // The new card offers managed and external-key modes explicitly.
      authMode: 'legacy',
      profileId: '',
      alias: '',
    });

export const SSH_DRAFT_STORAGE_KEY = 'dsh.serial-log.ssh-draft.v1';

export const SSH_TERMINAL_DEFAULT_COLS = 120;

export const SSH_TERMINAL_DEFAULT_ROWS = 30;

export const SEND_MODES = Object.freeze(['composer', 'cli']);

export const DEFAULT_PRESENCE_POLICY = 'strict';

export const DEFAULT_RECONNECT_DELAYS_MS = Object.freeze([250, 500, 1000, 2000, 5000, 10000]);

export const DRAFT_CARD_PREFIX = 'port:';

export const SSH_DRAFT_CARD_ID = 'ssh-draft';

export const NEW_SESSION_CARD_ID = 'new-session';

export const LINE_ENDINGS = Object.freeze({ CRLF: '\r\n', LF: '\n', CR: '\r', none: '' });

export const COPY_TTL_MS = 2500;

export const RESTORED_BANNER_TTL_MS = 8000;

export const MAX_LOG_LINES = 2000;

/**
 * 新建会话对话框打开期间的端口轮询间隔：`ports.list` 每次直接枚举本机串口，
 * 1.5 s 足够让新插入的 COM 口立即出现在下拉里，又不至于压宿主。
 */
export const PORT_POLL_INTERVAL_MS = 1500;

// A flooded port must not repaint the pane on every frame: one publish per
// interval keeps the click handler that disconnects the session reachable.
export const DATA_NOTIFY_INTERVAL_MS = 100;

/**
 * 多久没收到任何帧就判定「数据流中断」。
 *
 * Host 在连接期间每秒发一帧 `stats` 心跳（串口空闲也发），所以「没有任何帧」
 * 本身就是一个干净判据；3 s 等于连丢 3 个心跳，比一次长重绘（<1 s）宽得多，
 * 又足够让半开链路/零读取的消费者在用户察觉「日志不动」之前就被点名。
 * 判据在 1 s ticker 上检查，所以提示最早出现在 3–4 s。
 */
export const STREAM_SILENT_TIMEOUT_MS = 3000;

/**
 * 点了「断开」后最多等宿主多久，超过就自动解冻恢复刷新。
 *
 * 依据：宿主侧串口 transport 的关闭上限是 `closeTimeoutMs = 1800 ms`
 * （`host/serial-transport.js`，SSH 侧 1000 ms），它一定会在超时后回
 * `session/close-timeout`。所以客户端的下限是「1800 + 一次 RPC 往返 + 主线程
 * 抖动」；5 s 留出约 3.2 s 余量，足够覆盖主线程被长重绘/GC 占满的一次卡顿，
 * 又短到用户不会以为界面死了（3 s 的「数据流已中断」提示此时已被冻结豁免）。
 */
export const FREEZE_TIMEOUT_MS = 5000;

export const SSH_TERMINAL_RECONNECT_DELAY_MS = 800;
export const SSH_TERMINAL_RECONNECT_MAX_ATTEMPTS = 3;

/** Pane arrangements the workbench can show. */
export const LAYOUTS = Object.freeze(['single', 'split-v', 'split-h']);

/**
 * Every state a session can report. The Host owns this vocabulary; the Client
 * only mirrors it (PRD「Stream Contract」).
 *
 * Every state except `idle`, `disconnected` and `error` is offline-but-alive:
 * the Host keeps the session, so the tab, pane, logs, filters and selection
 * must survive them.
 */
export const SESSION_STATES = Object.freeze([
  'idle',
  'connecting',
  'connected',
  'reconnecting',
  'waiting-device',
  'ambiguous',
  'flashing',
  'resuming',
  'disconnecting',
  'disconnected',
  'error',
]);

export const SESSION_STATE_SET = new Set(SESSION_STATES);

// Baud rates offered by the connect card.

export const BAUD_RATES = Object.freeze([9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600]);

export const DEFAULT_CHARSET = 'UTF-8';

/**
 * 发送草稿的空态。
 *
 * 会话记录与「空会话视图」共用同一份冻结默认值：两边各写一份的话，新增一个
 * 草稿字段时总有一边会漏。
 */
export const EMPTY_SEND_DRAFT = Object.freeze({
  text: '',
  mode: 'text',
  lineEnding: 'CRLF',
  encoding: DEFAULT_CHARSET,
  charset: DEFAULT_CHARSET,
  status: '',
  error: '',
  bytesWritten: null,
});

/**
 * 一行日志的固定高度（px）。
 *
 * 视口渲染靠「scrollTop ÷ 行高 = 首行下标」把滚动条对到行上，所以行高必须是
 * 常数，CSS 里用同一个变量把 `.dsl-log-virtual > .dsl-log-row` 钉成这个高度。
 * 27 = 12px × 1.65 行高 + 上下 3px 内边距 + 1px 分隔线。
 *
 * 放在这个叶子模块，是因为 `lib/snapshots` 在模块初始化时就要复合空会话视图，
 * 而 `lib/log-viewport` 的生成区天然排在 `lib/snapshots` 之后；常量留在这里，
 * 两边都能在初始化阶段安全读到，不再依赖生成区的先后顺序。
 */
export const LOG_ROW_HEIGHT = 27;
