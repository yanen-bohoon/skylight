// The workbench shell: rail, tab strip, terminal area, and the panel component.
//
// `SerialLogPanel` is what the Host registers into the sidebar and the main
// slot. It owns no data: everything comes from `props.model` and
// `props.logModel`.
import { NEW_SESSION_CARD_ID } from '../lib/model-constants.js';
import { NO_MODEL, NO_WORKBENCH_MODEL } from '../lib/no-model.js';
import { PANEL_CSS } from '../lib/panel-css.js';
import { SHELL_TOKEN_CSS } from '../lib/shell-tokens.js';
import { translateZh } from '../lib/i18n.js';
import { measureLogMessageMetrics } from '../lib/log-viewport.js';
import { UNCATEGORIZED_PROJECT_KEY } from '../../host/project-scope.js';
import { EVENT_NAMES } from '../../host/protocol.js';
import { hasUncategorizedEntries } from '../model/history-browser-model.js';
import { beginReorderDrag, deviceTitleForSerial, renderAppbar, renderSessionCard, renderSessionHoverContent, truncateTabName } from './cards.js';
import { CloseGlyph, LayoutGlyph, NewChatGlyph, PlusGlyph, PowerGlyph, SettingsGlyph, TerminalGlyph } from './glyphs.js';
import { connectionErrorInfo, copyLogText, dotClassForState, downloadLogText, eventTargetIsTerminal, kindLabel, observeLogResize, shortcutTargetIsEditable } from './log-view.js';
import { createNewSessionController, renderNewSessionSheet, selectedBranchOf } from './new-session.js';
import { renderArchiveSheet, renderFilterSheet, renderHistoryBrowser, renderLogViewer, renderSettingsSheet } from './sheets.js';
import { createShutdownSurface, renderShutdownSheet, SHUTDOWN_PHASE } from './shutdown.js';
import { createShellWiring, shellViewOf } from './shell-wiring.js';
import { renderTerminalPane, syncPaneActionRows } from './terminal-view.js';
import { createSessionTreeView } from './tree.js';
import { createPaneDebugStatusModel } from '../model/device-status-model.js';
import { activeSearchInput } from './ui-state.js';

/**
 * The session the main view is showing, from the client sessions store.
 *
 * `retainedBy.mainView` is how the shell marks the conversation on screen; the
 * workbench is a long-lived panel, so it has to read that instead of keeping
 * the session id it was injected with.
 */
/** E12：主机广播的「当前会话」事件（U36 B9 让壳的会话页也消费它）。名字只从冻结表取。 */
const SHELL_EVENT_ACTIVE = EVENT_NAMES.find((name) => name === 'session.active');

function selectActiveSessionId(state) {
  const byId = state !== null && typeof state === 'object'
    && state.byId !== null && typeof state.byId === 'object'
    ? state.byId
    : null;
  if (byId === null) return null;
  for (const session of Object.values(byId)) {
    if (session !== null && typeof session === 'object'
      && session.retainedBy !== null && typeof session.retainedBy === 'object'
      && session.retainedBy.mainView > 0) {
      return typeof session.id === 'string' && session.id !== '' ? session.id : null;
    }
  }
  return null;
}

/** P13 的一条设备行（复用路径 / 占用中禁用 / 删除）；壳侧栏与会话页 rail 共用这一份。 */
export function renderDeviceRow(t, logModel, entry) {
  const endpoint = entry.transport === 'ssh'
    ? `${entry.user}@${entry.host}:${entry.port}`
    : (entry.currentPath || entry.stableId);
  const deviceTitle = entry.transport === 'ssh'
    ? (entry.deviceLabel || endpoint)
    : deviceTitleForSerial(entry);
  const busy = entry.transport !== 'ssh' && entry.inUse === true;
  return h('div', {
    key: entry.key,
    className: 'dsl-reusable-item',
    'data-dsl-reusable-key': entry.key,
    'data-dsl-device-key': entry.key,
    'data-dsl-reusable-connected': busy ? 'true' : undefined,
  },
    h('span', { className: busy ? 'dsl-dot' : 'dsl-dot dsl-dot-gray' }),
    h('div', { className: 'dsl-reusable-main' },
      h('b', null, deviceTitle),
      h('span', null, entry.transport === 'ssh'
        ? (deviceTitle === endpoint ? 'SSH' : endpoint)
        : endpoint),
    ),
    h('div', { className: 'dsl-reusable-actions' },
      h('button', {
        type: 'button',
        className: 'dsl-btn dsl-small',
        'data-dsl-action': 'reusable-connect',
        disabled: busy,
        'aria-disabled': busy ? 'true' : undefined,
        onClick: () => {
          // 先落成新建会话卡：选项目、改名字，再点创建，避免一按就连上。
          void logModel.startHistorySession(entry.key, { submit: false });
        },
      }, busy ? t('stateConnected') : t('connectDevice')),
      h('button', {
        type: 'button',
        className: 'dsl-btn dsl-small',
        'data-dsl-action': 'reusable-delete',
        onClick: () => { void logModel.deleteDeviceRecord(entry.key); },
      }, t('deleteShort')),
    ),
  );
}

/**
 * 设备列表（UI §4.14）：会话页 rail 的 devices pane 与壳侧栏的 P13 槽画同一份。
 *
 * `options.fill` 只换一条 flex：壳侧栏的设备槽自己有固定高度，pane 必须填满它，
 * 不能沿用 rail 里的 50% 分配。
 */
export function renderDevicesPane(t, reusableDevices, logModel, options = {}) {
  const list = Array.isArray(reusableDevices) ? reusableDevices : [];
  const fill = options !== null && typeof options === 'object' && options.fill === true;
  return h('div', {
    className: fill ? 'dsl-rail-pane sh-device-pane' : 'dsl-rail-pane',
    'data-dsl-pane': 'devices',
    ...(fill ? { style: { flex: '1 1 auto' } } : {}),
  },
    // 壳抽屉点开就是设备列表本身：不再重复画“设备管理”标题。
    fill ? null : h('div', { className: 'dsl-rail-pane-head' },
      h('span', { className: 'dsl-rail-subtitle' }, t('reusableDevices')),
    ),
    h('div', { className: 'dsl-rail-scroll', 'data-dsl-scroll': 'devices' },
      // 验收：空态不写字——没有可用设备就什么都不画。
      list.length === 0
        ? null
        : h('div', { className: 'dsl-reusable-list' },
          list.map((entry) => renderDeviceRow(t, logModel, entry)),
        ),
    ),
  );
}

function renderRail(t, snapshot, portSnapshot, logModel) {
  const cards = snapshot.sessionCards;
  const canDragCards = cards.every(card => card.expanded !== true);
  const reusableDevices = Array.isArray(snapshot.reusableDevices) ? snapshot.reusableDevices : [];
  const startSplitDrag = (event) => {
    if (event !== null && typeof event === 'object' && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const body = event !== null && typeof event === 'object' && event.currentTarget !== null && event.currentTarget !== undefined
      ? event.currentTarget.parentElement
      : null;
    if (body === null || typeof body.getBoundingClientRect !== 'function' || typeof document === 'undefined') return;
    const rect = body.getBoundingClientRect();
    const sessionsPane = typeof body.querySelector === 'function' ? body.querySelector('[data-dsl-pane="sessions"]') : null;
    const devicesPane = typeof body.querySelector === 'function' ? body.querySelector('[data-dsl-pane="devices"]') : null;
    if (sessionsPane === null || devicesPane === null) return;
    const move = (moveEvent) => {
      // ratio is measured from the top of the rail: the sessions pane is
      // the top pane, so dragging down must grow it and shrink devices.
      const ratio = Math.min(0.85, Math.max(0.15, (moveEvent.clientY - rect.top) / rect.height));
      sessionsPane.style.flexBasis = `${ratio * 100}%`;
      devicesPane.style.flexBasis = `${100 - ratio * 100}%`;
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };
  return h('aside', { className: 'dsl-rail', 'aria-label': t('sessionsHeading') },
    h('div', { className: 'dsl-rail-head' },
      h('span', { className: 'dsl-rail-title' }, t('sessionsHeading')),
      h('span', { className: 'dsl-rail-count' }, String(cards.filter(card => card.sessionId !== null).length)),
      h('span', { className: 'dsl-spacer' }),
      h('button', {
        type: 'button',
        className: 'dsl-tab-new dsl-history-button',
        title: t('historyHeading'),
        'aria-label': t('historyHeading'),
        'data-dsl-action': 'history-open',
        onClick: () => logModel.openHistoryBrowser(),
      }, h('span', null, t('historyShort'))),
      h('button', {
        type: 'button',
        className: 'dsl-tab-new dsl-new-session-entry',
        title: t('newSession'),
        'aria-label': t('newSession'),
        'data-dsl-action': 'new-session',
        onClick: () => logModel.newSession(),
      }, PlusGlyph({ size: 12 }), h('span', null, t('newSessionShort'))),
    ),
    h('div', { className: 'dsl-rail-body' },
      renderDevicesPane(t, reusableDevices, logModel),
      h('div', {
        className: 'dsl-rail-splitter',
        'data-dsl-splitter': 'true',
        title: t('resizeRail'),
        onMouseDown: startSplitDrag,
      }),
      h('div', { className: 'dsl-rail-pane', 'data-dsl-pane': 'sessions' },
        h('div', { className: 'dsl-rail-scroll', 'data-dsl-scroll': 'sessions' },
          cards.length === 0
            ? h('div', { className: 'dsl-rail-empty' },
              h('button', {
                type: 'button',
                className: 'dsl-rail-empty-card',
                'data-dsl-action': 'new-session-empty',
                onClick: () => logModel.newSession(),
              },
                h('span', { className: 'dsl-rail-empty-plus' }, PlusGlyph({ size: 16 })),
                h('span', { className: 'dsl-rail-empty-label' }, t('newSession')),
              ),
            )
            : h('div', { className: 'dsl-session-list' },
              cards.map(card => renderSessionCard(t, snapshot, portSnapshot, logModel, card, canDragCards)),
            ),
        ),
      ),
    ),
  );
}

function renderTabs(t, snapshot, logModel, tabScrollRef = null, readOnly = false) {
  const sessions = snapshot.sessions;
  if (sessions.length === 0) return null;
  const tabs = snapshot.tabs
    .map(id => sessions.find(session => session.id === id) ?? null)
    .filter(session => session !== null);
  // 没有可画的 tab 时整条不占位：右侧黑底直接铺到顶部（主任验收）。
  if (tabs.length === 0) return null;
  const activeId = snapshot.activeSessionId;
  const splitId = snapshot.layout === 'single' ? null : snapshot.splitSessionId;
  const tabName = session => session.transport === 'ssh'
    ? `${session.user}@${session.host}`
    : (session.path || session.name || kindLabel(t, session.kind));
  return h('div', { className: 'dsl-terminal-tabs', role: 'tablist', 'aria-label': t('title') },
    h('div', {
      className: 'dsl-tab-scroll',
      ref: node => {
        if (tabScrollRef !== null && tabScrollRef !== undefined) tabScrollRef.current = node;
      },
    },
      tabs.map(session => {
        const active = session.id === activeId;
        const split = session.id === splitId;
        const classes = ['dsl-term-tab'];
        if (active) classes.push('dsl-term-tab-active');
        if (split) classes.push('dsl-term-tab-split');
        const name = tabName(session);
        return h('div', {
          className: classes.join(' '),
          key: session.id,
          role: 'tab',
          tabIndex: active ? 0 : -1,
          'aria-selected': active ? 'true' : 'false',
          'data-dsl-tab': session.id,
          'data-dsl-session-id': session.id,
          'data-dsl-transport': session.transport,
          onClick: () => {
            logModel.activateSession(session.id);
          },
          onMouseDown: event => {
            if (event.button !== 0) return;
            if (event.target !== null && typeof event.target.closest === 'function'
              && event.target.closest('.dsl-tab-close') !== null) return;
            const tab = event.currentTarget;
            const startX = event.clientX;
            const startY = event.clientY;
            const cleanup = () => {
              document.removeEventListener('pointermove', onMove);
              document.removeEventListener('pointerup', cleanup);
            };
            const onMove = moveEvent => {
              if (Math.abs(moveEvent.clientX - startX) + Math.abs(moveEvent.clientY - startY) < 6) return;
              cleanup();
              beginReorderDrag({
                currentTarget: tab,
                button: 0,
                clientX: startX,
                clientY: startY,
                preventDefault: () => {},
                stopPropagation: () => {},
              }, session.id, logModel);
            };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', cleanup);
          },
          onKeyDown: event => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              logModel.activateSession(session.id);
            }
          },
        },
          h('span', { className: `dsl-dot ${dotClassForState(session.state)}` }),
          h('span', { className: 'dsl-tab-name', title: name }, truncateTabName(name)),
          h('button', {
            type: 'button',
            className: 'dsl-tab-close',
            title: session.error === null
              ? t('closeTab', { path: session.path })
              : `${t('closeTab', { path: session.path })} · ${connectionErrorInfo(t, session.error.code).title}`,
            'aria-label': t('closeTab', { path: session.path }),
            // B3：崩溃/已停止时整屏只读，标签上的 × 也是写操作。
            disabled: session.state === 'disconnecting' || readOnly === true,
            'data-dsl-action': 'close-tab',
            'data-dsl-session-id': session.id,
            onClick: event => {
              event.stopPropagation();
              void logModel.closeTab(session.id);
            },
          }, CloseGlyph({ size: 11 })),
        );
      }),
    ),
  );
}

function renderTerminalEmpty(t, snapshot, logModel, readOnly = false, shellPaneOnly = false) {
  return h('div', { className: 'dsl-terminal-empty' },
    h('div', { className: 'dsl-terminal-empty-art', 'aria-hidden': true }, TerminalGlyph({ size: 44 })),
    // U36 K5/N3：壳里 P2 空内容区只留图标（主任验收：不要「选择一个会话」字样）；
    // 插件模式保持原按钮（有既有用例按它开新建卡片）。
    ...(shellPaneOnly
      ? []
      : [h('button', {
        key: 'action',
        type: 'button',
        className: 'dsl-terminal-empty-action',
        'data-dsl-action': 'new-session-empty-terminal',
        disabled: readOnly === true,
        onClick: () => logModel.openNewSession(),
      },
        PlusGlyph({ size: 14 }),
        ' ',
        t('newSession'),
      )]),
  );
}

export function renderTerminal(t, snapshot, portSnapshot, logModel, focusSearch, refs, tabScrollRef, readOnly = false, shellPaneOnly = false, paneDebug = null) {
  const sessions = snapshot.panes
    .map(id => snapshot.sessions.find(session => session.id === id) ?? null)
    .filter(session => session !== null);
  // Every SSH terminal stays mounted in a stable DOM position so xterm
  // keeps its renderer and decorations when the tab set changes.
  const terminalSessions = snapshot.sessions.filter(session =>
    session.transport === 'ssh' && session.terminal === true);
  const visibleIds = new Set(sessions.map(session => session.id));
  const orderOf = new Map(snapshot.panes.map((id, index) => [id, index]));
  const paneProps = session => ({
    t,
    logModel,
    session,
    active: session.id === snapshot.activeSessionId,
    secondary: snapshot.layout !== 'single' && session.id === snapshot.splitSessionId,
    sendMode: snapshot.sendMode,
    focusSearch,
    logRefs: refs.logRefs,
    cliRefs: refs.cliRefs,
    composerRefs: refs.composerRefs,
    order: orderOf.get(session.id),
    readOnly,
    // 绑定只读会话 id：pane 显示什么由这条会话自己的视图决定，与当前焦点无关。
    debug: paneDebug === null ? null : paneDebug.bySession?.[session.id] ?? null,
    onOpenDebugEvidence: paneDebug === null ? null : paneDebug.onOpenEvidence,
    onRefreshDebug: paneDebug === null ? null : paneDebug.onRefresh,
    onToggleDebugRecord: paneDebug === null ? null : paneDebug.onToggleRecord,
  });
  const paneNodes = [
    ...terminalSessions.map(session => renderTerminalPane({
      ...paneProps(session),
      hidden: !visibleIds.has(session.id),
    })),
    ...sessions
      .filter(session => !(session.transport === 'ssh' && session.terminal === true))
      .map(session => renderTerminalPane(paneProps(session))),
  ];
  return h('main', { className: 'dsl-terminal-card' },
    renderTabs(t, snapshot, logModel, tabScrollRef, readOnly),
    sessions.length === 0
      ? renderTerminalEmpty(t, snapshot, logModel, readOnly, shellPaneOnly)
      : h('div', {
        className: 'dsl-split-area',
        'data-layout': snapshot.layout,
        'aria-label': t('title'),
      }, paneNodes),
  );
}

function handlePanelKeyDown(event, t, logModel, snapshot) {
  if (!event || typeof event.key !== 'string') return false;
  if (event.isComposing === true || event.repeat === true) return false;
  if (event.key === 'Escape') {
    if (snapshot.settingsOpen === true) {
      logModel.setSettingsOpen(false);
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    if (snapshot.filtersOpen === true) {
      logModel.closeFilters();
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    return false;
  }
  if (!(event.ctrlKey === true || event.metaKey === true)) return false;
  if (eventTargetIsTerminal(event.target)) return false;
  const key = event.key.toLowerCase();
  const prevent = () => {
    if (typeof event.preventDefault === 'function') event.preventDefault();
  };
  const activeId = snapshot.activeSessionId;

  if (key === 's') {
    prevent();
    if (activeId !== null) {
      const session = snapshot.sessions.find(item => item.id === activeId);
      if (session !== undefined
        && downloadLogText(logModel.exportText(activeId), `serial-log-${session.path || 'session'}.txt`)) {
        logModel.markSaved(activeId);
      }
    }
    return true;
  }
  if (shortcutTargetIsEditable(event.target)) return false;

  if (key === 'k') {
    const search = (event.currentTarget && typeof event.currentTarget.querySelector === 'function'
      ? event.currentTarget.querySelector('[data-dsl-search="true"]')
      : null) || activeSearchInput;
    if (!search || typeof search.focus !== 'function') return false;
    prevent();
    search.focus();
    if (typeof search.select === 'function') search.select();
    return true;
  }

  if (key === 'p' && event.shiftKey === true && activeId !== null) {
    prevent();
    logModel.togglePause(activeId);
    return true;
  }

  if (key === 'l' && event.shiftKey === true && activeId !== null) {
    prevent();
    logModel.clear(activeId);
    return true;
  }

  if (key === 'c' && event.shiftKey === true && activeId !== null) {
    prevent();
    const copied = copyLogText(logModel.copyText(activeId));
    logModel.setCopyStatus(copied ? 'copied' : 'failed', activeId);
    return true;
  }

  if (key === 'f' && activeId !== null) {
    prevent();
    logModel.openFilters(activeId);
    return true;
  }

  if (key === 'enter') {
    prevent();
    const cardId = snapshot.activeSessionId ?? snapshot.activeCardId;
    if (cardId === NEW_SESSION_CARD_ID) void logModel.submitNewSession();
    else if (cardId !== null) void logModel.toggleSessionConnection(cardId);
    return true;
  }

  return false;
}

/**
 * U25：P1 会话树组件。钩子从面板注入（面板已在生成区里，`h`/`React` 直接可用），
 * `ui/tree` 因此不 import 加载器边界，能单独 import（client-src 隔离守卫）。
 * 延迟到第一次渲染才建：模块求值时的 import 会被构建剥掉，在 bundle 外调用会读到未定义的名字。
 *
 * U27：行内改名（P4）由树自己按接缝建编辑器并挂到行上，面板只把接缝递给树——
 * 不再是 `ui/tree` 的第二条写入路径（改名也只经 `connectionSeam.rpc`）。
 */
let shellTreeView = null;

function shellSessionTree(connectionSeam, props = {}) {
  if (shellTreeView === null) shellTreeView = createSessionTreeView({ React, render: h });
  return shellTreeView({ connectionSeam, ...props });
}

/**
 * U26：P3 新建会话的装配（模块级一份，和树一样延迟创建）。
 *
 * 弹层自己不订阅树：树快照由 U25 那一份经 `rememberTree` 递进来，提交走同一条接缝
 * （`connectionSeam.rpc`，信封由 U23 组），所以这里只做接线——入口 → `open`、创建 →
 * `submit`、回执 → `markReply`。乐观行与「打开中」提示由树行承接。
 */
let shellNewSession = null;
let shellNewSessionTree = [];

/** U26 L1：弹层与面板共享一份控制器（模块级延迟创建）；面板用 useSync 订阅它的快照。 */
function shellNewSessionOf(connectionSeam, t = translateZh) {
  if (shellNewSession === null) shellNewSession = createNewSessionController(connectionSeam, { t });
  return shellNewSession;
}

function rememberTree(sessions) {
  shellNewSessionTree = Array.isArray(sessions) ? sessions : [];
  return shellNewSessionTree;
}

function openShellNewSession(connectionSeam, selection = null) {
  const model = shellNewSessionOf(connectionSeam);
  // 树头 [+ 新建] 没有起点：弹层默认取树当前选区（UI §1.5）——选区就是主机的 `active`，
  // 不传的话 defaultBranchOf 只能退到「未分类」，选中项目里新建也会落进未分类。
  model.open({ tree: shellNewSessionTree, selection });
  return model;
}

/**
 * U29：P6 关闭主机的装配（模块级一份）。⏻ 与窗口 × 进的是**同一份**状态机——窗口 × 由
 * `shell/main.mjs`（U24 钩子）决定成「一起关」之后，经 preload 的 `skylight:window`
 * 通道把同一个入口交过来。
 *
 * 两个本机出口都走 preload 的窗口命令，**不走** `/rpc`：关窗口与最小化不是主机动作。
 */
let shellShutdown = null;

function shellShutdownSurface(connectionSeam, windowBridge) {
  if (shellShutdown !== null) return shellShutdown;
  const windowCommand = windowBridge !== null && typeof windowBridge.windowCommand === 'function'
    ? (command) => windowBridge.windowCommand(command)
    : () => {};
  shellShutdown = createShutdownSurface({
    connectionSeam,
    windowBridge,
    // `host.stopped` 之后才走到这里（F9 步 5）：那是关窗口，不是杀主机。
    onCloseRequest: () => windowCommand('close'),
    onWindowCommand: windowCommand,
  });
  return shellShutdown;
}

/**
 * U33：壳级事件面总装（模块级一份，和树/弹层一样延迟创建）。
 *
 * 一条 /events 连接同时喂树（经 `shellWiring` 递给 `shellSessionTree`）、断线重连与
 * 崩溃横幅（§11.8）。树不再自开连接；关主机界面那份订阅是它自己的（U29 不动）。
 */
let shellEventsWiring = null;

function shellWiringOf(connectionSeam) {
  if (shellEventsWiring === null) shellEventsWiring = createShellWiring({ connectionSeam });
  return shellEventsWiring;
}

/** 壳里没有宿主 React hooks 时的最小兜底（与面板其余部分同一套 useSync 用法）。 */
function shellUseSync() {
  return typeof React.useSyncExternalStore === 'function' ? React.useSyncExternalStore : null;
}

/**
 * 按会话的调试提示模型（模块级一份，与树/退出面同样延迟创建）。
 *
 * 只读小型设备投影（`devices.list` / `devices.state`）；设备按**每条会话自己的**
 * 端点匹配，会话 id 直接作为 pane 的绑定键——不看 `activeSessionId`。没有接缝
 * 就没有模型（DSH 形态不渲染调试提示）。
 */
let shellPaneDebugModel = null;

function shellPaneDebugOf(connectionSeam, logModel) {
  if (shellPaneDebugModel !== null) return shellPaneDebugModel;
  shellPaneDebugModel = createPaneDebugStatusModel({
    rpc: (action, params) => connectionSeam.rpc(action, params, {}),
    getSessions: () => {
      const snapshot = logModel.getSnapshot();
      return snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.sessions)
        ? snapshot.sessions
        : [];
    },
  });
  return shellPaneDebugModel;
}

/**
 * 证据跳转：只打开**现有**日志/历史面，不在摘要里重建查看器。
 *
 * - `log`：先切到该会话的现有日志标签（若开着），再用现有归档查看器打开对应目录；
 * - `raw`：raw 没有独立 UI 查看器，打开现有历史浏览器（归档入口）；
 * - 没有 Host 引用时由渲染层显示「无法定位」，这里不会被调用。
 */
function openDeviceEvidence(ref, logModel) {
  if (ref === null || typeof ref !== 'object') return;
  const sessionId = typeof ref.sessionId === 'string' && ref.sessionId !== '' ? ref.sessionId : null;
  if (sessionId === null) {
    if (typeof logModel.openHistoryBrowser === 'function') logModel.openHistoryBrowser();
    return;
  }
  if (typeof logModel.activateSession === 'function') logModel.activateSession(sessionId);
  if (ref.kind === 'log' && typeof logModel.openLogViewer === 'function') {
    void Promise.resolve(logModel.openLogViewer({
      sessionId,
      ...(typeof ref.directoryName === 'string' && ref.directoryName !== ''
        ? { directoryName: ref.directoryName }
        : {}),
      title: sessionId,
    })).catch(() => {});
    return;
  }
  if (typeof logModel.openHistoryBrowser === 'function') logModel.openHistoryBrowser();
}


/**
 * U33 B1：壳侧栏树槽（`shell.sidebar.tree`）。壳模式下树不再画在会话页里，而是独立挂到
 * `#sh-tree-slot`；它共享总装的那条 `/events`，并消费 B3 的画面状态（骨架/只读）与
 * U26 的乐观 opening 行（先画后确认）。
 */
function ShellSidebarTreeSlot(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const treeSeam = props !== null && typeof props === 'object'
    && props.connectionSeam !== null && typeof props.connectionSeam === 'object'
    && typeof props.connectionSeam.events === 'function'
    ? props.connectionSeam
    : null;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const useSync = shellUseSync();
  const wiring = treeSeam === null ? null : shellWiringOf(treeSeam);
  const wiringSnapshot = useSync !== null && wiring !== null
    ? useSync(wiring.subscribe, wiring.getSnapshot)
    : null;
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  const newSessionModel = treeSeam === null ? null : shellNewSessionOf(treeSeam, t);
  const newSessionSnapshot = useSync !== null && newSessionModel !== null
    ? useSync(newSessionModel.subscribe, newSessionModel.getSnapshot)
    : null;
  useEffectSafe(() => {
    if (wiring !== null) wiring.connect();
    return undefined;
  }, [wiring]);
  /**
   * U36 B9：E12 `session.active` 的真实消费。主机广播「当前会话」（别的窗口/agent 选中）
   * 时，壳的会话页也得切过去——树只改自己的 `active` 标记，不驱动 P2 的 pane。
   */
  useEffectSafe(() => {
    if (wiring === null || typeof wiring.onFrame !== 'function') return undefined;
    return wiring.onFrame((frame) => {
      if (frame === null || typeof frame !== 'object' || frame.type !== SHELL_EVENT_ACTIVE) return;
      const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
      const session = data.session !== null && typeof data.session === 'object' ? data.session : {};
      if (session.active === true && typeof session.id === 'string' && session.id !== '') logModel.activateSession(session.id);
    });
  }, [wiring, logModel]);
  const view = shellViewOf(wiringSnapshot, t);
  return shellSessionTree(treeSeam, {
    t,
    shellWiring: wiring,
    // B3：loading/connecting 画 6 行骨架；crashed/host-stopped 整树只读。
    phase: view.phase,
    skeleton: view.skeleton,
    readOnly: view.readOnly,
    hostRunning: view.hostRunning,
    // U36 B9：壳里点树行 = 把该会话落成日志模型的当前会话（P2 立即切 pane / 渲染 xterm），
    // 写主机仍走树里那一条 `sessions.activate`，不新增第二条写入路径。
    // 详情不再由点击展开（DSH 里是悬停浮窗，见 renderSessionHover），点行只负责切会话。
    onActivate: (sessionId, projection) => {
      const openSession = () => (typeof logModel.openTab === 'function'
        ? logModel.openTab(sessionId) !== false
        : logModel.activateSession(sessionId) !== false);
      // 树读 /events，日志模型只读 RPC：会话由别的窗口 / 插件打开时两边会同不上步。
      // 点行先按模型现有记录激活。
      if (openSession()) return;
      // 模型还没有这条记录：用树上的投影补一次 attach（同一份会话 id / 项目 / 传输），
      // 否则刷新列表之前点行完全没反应。
      if (projection !== null && typeof projection === 'object' && typeof logModel.attachSession === 'function') {
        const raw = {
          ...projection,
          // 事件投影的 `project` 就是作用域键，normalizeSessionInfo 读的是 projectKey。
          projectKey: typeof projection.projectKey === 'string' && projection.projectKey !== ''
            ? projection.projectKey
            : (typeof projection.project === 'string' ? projection.project : ''),
        };
        if (logModel.attachSession(raw) === true && openSession()) return;
      }
      // 兜底：刷新一次主机列表再激活（会话由别的窗口建出来时走这条）。
      void Promise.resolve(logModel.refreshSessions()).then(() => {
        openSession();
      });
    },
    // N3（U26 L2）：乐观 opening 行有渲染消费者（树内先画后确认）。
    optimistic: newSessionSnapshot !== null && Array.isArray(newSessionSnapshot.optimistic)
      ? newSessionSnapshot.optimistic
      : [],
    // 验收：树头的「新建会话」改用与 DSH 插件一致的内联草稿卡（挂在侧栏
    // `shell.sidebar.sheet` 槽），不再开独立居中弹窗。
    onNewSession: () => { logModel.newSession(); },
    // 验收（DSH 悬停浮窗）：鼠标在会话行上停留后，在行右侧画只读的会话详情浮窗；
    // 数据取日志模型里同一会话的投影（没有投影时仍显示名称/路径/时间）。
    renderSessionHover: (node) => {
      const card = Array.isArray(logSnapshot.sessionCards)
        ? logSnapshot.sessionCards.find(item => item.kind === 'session' && item.sessionId === node.id) ?? null
        : null;
      return renderSessionHoverContent(t, card, node);
    },
    // 0040：壳树头的「历史」入口 → 现有 P9 历史浏览器（与面板里的历史入口同一个模型方法）。
    // 只在壳槽传；DSH 的树头没有这个入口，行为不变。
    onHistory: () => logModel.openHistoryBrowser(),
    // 0040：壳侧栏的树头用图标键，树根填满侧栏；DSH 两样都不传，保持原样。
    shellTree: true,
    fillWidth: true,
    // U30：未分类 ⋯ 的两条接线（同上，判据唯一来源在模型层）。
    onOpenUncatArchive: () => logModel.openHistoryBrowser({ projectFilter: UNCATEGORIZED_PROJECT_KEY }),
    uncatHasArchive: hasUncategorizedEntries(logSnapshot.historyBrowser?.entries),
    // owner 裁定（U30 N1）：清理开始/失败恢复本地归档列表；成功（回执/E15 先到，含
    // 部分失败）结束乐观面并刷新 P9 归档索引。树徽标仍读会话数，不读清理统计。
    onUncatPruneStart: () => { if (typeof logModel.beginUncatArchiveClear === 'function') logModel.beginUncatArchiveClear(); },
    onUncatPruneRestore: () => { if (typeof logModel.endUncatArchiveClear === 'function') logModel.endUncatArchiveClear(); },
    onUncatPruned: () => {
      if (typeof logModel.endUncatArchiveClear === 'function') logModel.endUncatArchiveClear();
      void logModel.refreshLogArchive();
    },
  });
}

/**
 * U36 B11：壳侧栏的 P13 设备区槽（`shell.sidebar.devices` → `#sh-device-slot`）。
 *
 * 列表、空态、占用判定与行内 [连接] 全部复用会话页 rail 的 devices pane（同一份
 * `reusableDevices` 投影、同一条 `startHistorySession` 路径）；壳这一侧只补 §4.14 的
 * 高度：基准 180px，分割条把整个槽拖到 120–320。
 */
export function ShellDevicesSlot(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : FALLBACK_TRANSLATE;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    && typeof props.logModel.subscribe === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const portModel = props !== null && typeof props === 'object'
    && props.model !== null && typeof props.model === 'object'
    && typeof props.model.subscribe === 'function'
    ? props.model
    : NO_MODEL;
  const useSync = shellUseSync();
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  if (useSync !== null) useSync(portModel.subscribe, portModel.getSnapshot);
  const devices = Array.isArray(logSnapshot.reusableDevices) ? logSnapshot.reusableDevices : [];
  // 验收：设备区收进抽屉后不再有分割条与拖拽——抽屉的展开/收起归窗口骨架（host.mjs），
  // 这里只负责把列表画进槽里，高度由 `.sh-device-panel` 给。
  return h('div', {
    className: 'sh-device-pane',
    'data-sh-devices-mounted': 'true',
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: '0', overflow: 'hidden' },
  },
    renderDevicesPane(t, devices, logModel, { fill: true }));
}

/**
 * 验收（侧栏重排）：DSH 式的「新会话」大按钮（`shell.sidebar.new` → `#sh-sidebar-new-slot`）。
 * 与树头是同一个入口：打开侧栏里的内联草稿卡；主机未运行时禁用。
 */
export function ShellSidebarNewSession(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    && typeof props.logModel.subscribe === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const newSessionSeam = props !== null && typeof props === 'object'
    && props.connectionSeam !== null && typeof props.connectionSeam === 'object'
    && typeof props.connectionSeam.events === 'function'
    ? props.connectionSeam
    : null;
  const useSync = shellUseSync();
  const wiring = newSessionSeam === null ? null : shellWiringOf(newSessionSeam);
  const wiringSnapshot = useSync !== null && wiring !== null ? useSync(wiring.subscribe, wiring.getSnapshot) : null;
  const view = shellViewOf(wiringSnapshot, t);
  const disabled = view.hostRunning !== true;
  return h('button', {
    type: 'button',
    className: 'sh-new-session-btn',
    'data-sh-new-session': 'true',
    'aria-label': t('newSession'),
    disabled,
    onClick: () => { if (!disabled) logModel.newSession(); },
  },
    NewChatGlyph({ size: 16 }),
    h('span', null, t('shellNewSession')),
  );
}

/**
 * 验收：壳侧栏里的内联新建会话 / SSH 草稿卡（`shell.sidebar.sheet` → `#sh-sidebar-sheet-slot`）。
 *
 * 与 DSH 插件侧栏里的卡是同一份 `renderSessionCard`：端口选择会把稳定 ID 一并带进草稿，
 * 不再像 P3 那样再要人填一遍。这里只放草稿卡；会话详情改为悬停会话行时的只读浮窗
 * （见 `ShellSidebarTreeSlot.renderSessionHover`），不再占用侧栏顶部。
 */
export function ShellSidebarSheets(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    && typeof props.logModel.subscribe === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const portModel = props !== null && typeof props === 'object'
    && props.model !== null && typeof props.model === 'object'
    && typeof props.model.subscribe === 'function'
    ? props.model
    : NO_MODEL;
  const useSync = shellUseSync();
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  const portSnapshot = useSync !== null ? useSync(portModel.subscribe, portModel.getSnapshot) : portModel.getSnapshot();
  const cards = Array.isArray(logSnapshot.sessionCards)
    ? logSnapshot.sessionCards.filter(card => card.kind === 'new-session' || card.kind === 'ssh-draft')
    : [];
  if (cards.length === 0) return null;
  return h('div', { className: 'sh-sidebar-cards', 'data-sh-sidebar-cards': 'true' },
    cards.map(card => h('div', { key: card.cardId, className: 'sh-dsl-scope' },
      renderSessionCard(t, logSnapshot, portSnapshot, logModel, card, false))));
}

/**
 * 验收：壳侧栏底部的会话布局三键（`shell.sidebar.tools` → `#sh-sidebar-tools-slot`）。
 * 从顶栏下移过来：单栏 / 上下分栏 / 左右分栏，语义与数据全走 logModel，和以前一样。
 */
export function ShellSidebarPaneTools(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    && typeof props.logModel.subscribe === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const useSync = shellUseSync();
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  const layout = logSnapshot.layout === 'split-v' || logSnapshot.layout === 'split-h'
    ? logSnapshot.layout
    : 'single';
  // 验收：布局三键收成一个圆形键——点一下切下一档（单终端 → 左右分栏 → 上下分栏 → 单终端）。
  const next = layout === 'single' ? 'split-v' : (layout === 'split-v' ? 'split-h' : 'single');
  const layoutName = layout === 'single' ? t('layoutSingle') : (layout === 'split-v' ? t('layoutSplitV') : t('layoutSplitH'));
  return h('button', {
    type: 'button',
    className: 'sh-layout-cycle',
    'aria-label': `${t('layoutLabel')}：${layoutName}`,
    'data-sh-sidebar-pane-cycle': 'true',
    'data-sh-layout': layout,
    onClick: () => logModel.setLayout(next),
  }, LayoutGlyph({ mode: layout, size: 16 }));
}

/**
 * 验收：壳顶栏的设置键（`shell.topbar.actions` → `#sh-topbar-actions`）。
 * 不再用图标，换成中文「设置」二字；布局三键已下移到侧栏底部。
 */
export function ShellTopbarActions(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const logModel = props !== null && typeof props === 'object'
    && props.logModel !== null && typeof props.logModel === 'object'
    && typeof props.logModel.subscribe === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  const useSync = shellUseSync();
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  return h('div', {
    className: 'sh-topbar-pane-controls',
    'data-sh-topbar-pane-controls': 'true',
  },
    h('button', {
      type: 'button',
      className: 'sh-topbar-settings',
      'aria-label': logSnapshot.settingsOpen ? t('closeSettings') : t('settingsOpen'),
      'aria-expanded': logSnapshot.settingsOpen ? 'true' : 'false',
      'data-dsl-action': 'toggle-settings',
      'data-sh-topbar-settings': 'true',
      onClick: () => logModel.toggleSettings(),
    }, t('shellSettings')),
  );
}

/**
 * U33 B1：顶栏退出控件槽（`shell.quit` → `#sh-quit-slot`）。它只画 ⏻；P6/P12 弹层仍由
 * 面板（会话页槽）渲染——两个槽共享同一个模块级关主机状态机，所以点这里弹层会出现在
 * 内容区，而不是第二套确认。
 */
function ShellQuitControl(props) {
  const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
  const quitSeam = props !== null && typeof props === 'object'
    && props.connectionSeam !== null && typeof props.connectionSeam === 'object'
    && typeof props.connectionSeam.rpc === 'function'
    ? props.connectionSeam
    : null;
  const surface = quitSeam === null ? null : shellShutdownSurface(quitSeam, props?.windowBridge ?? null);
  const useSync = shellUseSync();
  const snapshot = surface === null
    ? null
    : (useSync !== null ? useSync(surface.model.subscribe, surface.model.getSnapshot) : surface.model.getSnapshot());
  const quitting = snapshot !== null
    && (snapshot.phase === SHUTDOWN_PHASE.stopping || snapshot.phase === SHUTDOWN_PHASE.stoppingFailed);
  return h('button', {
    type: 'button',
    className: 'sh-icon-btn',
    id: 'sh-power',
    title: snapshot !== null && snapshot.hostState === 'starting' ? t('shellQuitStarting') : t('shellQuitTitle'),
    'aria-label': t('shellQuitTitle'),
    'data-dsl-quit-power': 'true',
    'data-dsl-quit-host-state': snapshot === null ? undefined : snapshot.hostState,
    disabled: surface === null || quitting || (snapshot !== null && snapshot.hostState === 'starting'),
    onClick: () => {
      if (surface === null) return;
      void surface.refresh().then(() => surface.enter('power'));
    },
  }, h(PowerGlyph, { size: 16 }));
}

/**
 * U33 B3：壳级状态横幅（重连 / 崩溃）。纯渲染函数，供面板与状态表用例共用：
 * - `reconnect` → 「正在重连（N/3）」，无第二个出口；
 * - `crash` → danger 横幅 + 被断开的会话名 + [重试]（只重连事件面，§4.3）。
 */
export function renderShellStatusBanner(h, view, handlers = {}) {
  if (view === null || typeof view !== 'object' || view.banner === null || view.banner === undefined) return null;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const crash = view.bannerKind === 'crash';
  const dropped = Array.isArray(view.droppedSessions) ? view.droppedSessions : [];
  const onRetry = typeof handlers.onRetry === 'function' ? handlers.onRetry : null;
  return h('div', {
    role: 'alert',
    className: crash ? 'dsl-crash-banner' : 'dsl-reconnect-banner',
    'data-sh-crash-banner': crash ? String(dropped.length) : undefined,
    'data-sh-reconnect-banner': crash ? undefined : `${view.attempt}/${view.max}`,
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '6px 12px',
      background: crash ? 'rgba(224,74,74,.12)' : 'rgba(224,160,42,.12)',
      border: `.5px solid ${crash ? 'var(--sh-danger)' : 'var(--sh-warn)'}`,
      color: crash ? 'var(--sh-danger)' : 'var(--sh-warn)',
      font: 'var(--sh-font-12)',
    },
  },
    h('span', { key: 'text' }, view.banner),
    crash && dropped.length > 0
      ? h('span', { key: 'names', 'data-sh-crash-sessions': 'true', style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        dropped.map((entry) => entry.name).join(t('shellNameSeparator')))
      : null,
    crash && onRetry !== null
      ? h('button', {
        key: 'retry',
        type: 'button',
        className: 'sh-btn',
        'data-sh-crash-retry': 'true',
        onClick: () => onRetry(),
      }, t('retry'))
      : null,
  );
}

function SerialLogPanel(props) {
  const t = props && typeof props.t === 'function' ? props.t : FALLBACK_TRANSLATE;
  // U36 截图驱动：驱动包给的控制台句柄（只有驱动页给；正常启动这里是 null）。
  // 它拿的是**模型本身**，所以驱动点「设置 / 历史 / 查看器」时走的是与真按钮同一个方法。
  if (props !== null && typeof props === 'object' && props.control !== null && typeof props.control === 'object'
    && typeof props.control.attach === 'function') {
    try {
      props.control.attach({ logModel: props.logModel, portModel: props.model });
    } catch {
      // 驱动句柄挂不上不影响面板本身。
    }
  }
  const portModel = props && props.model
    && typeof props.model.subscribe === 'function'
    && typeof props.model.getSnapshot === 'function'
    ? props.model
    : NO_MODEL;
  const logModel = props && props.logModel
    && typeof props.logModel.subscribe === 'function'
    && typeof props.logModel.getSnapshot === 'function'
    && typeof props.logModel.toggleSession === 'function'
    ? props.logModel
    : NO_WORKBENCH_MODEL;
  // The workbench follows the conversation the main view is showing. The slot
  // gives every panel the sessions store as `useSessions`; a panel opened once
  // cannot keep the session id it was born with, or switching away and back
  // leaves it scoped to the conversation it last saw.
  const useSessionsProp = props && typeof props.useSessions === 'function' ? props.useSessions : null;
  // U25：壳把传输接缝（`lib/transport.js` 那一份）作为 `connectionSeam` 传进来；有它才画会话树。
  // 属性名不叫 `seam`：手写半的加载器外壳里有同名局部量，借用者守卫会误判（见 ui/tree）。
  const shellSeam = props !== null && typeof props === 'object'
    && props.connectionSeam !== null && typeof props.connectionSeam === 'object'
    && typeof props.connectionSeam.events === 'function'
    ? props.connectionSeam
    : null;
  const activeSessionId = useSessionsProp !== null
    ? useSessionsProp(selectActiveSessionId)
    : (props && typeof props.dshSessionId === 'string' && props.dshSessionId !== ''
      ? props.dshSessionId
      : null);
  // U29：有了接缝才有关主机的界面——没有接缝时 ⏻ 整个不渲染（连"假退出"都不会有）。
  const quittingSeam = shellSeam !== null && typeof shellSeam.rpc === 'function' ? shellSeam : null;
  // 窗口 × 与窗口动作走 preload 的本地通道（U29）：主进程把 × 决定成「一起关」时经它开 P6。
  const windowBridge = props !== null && typeof props === 'object'
    && props.windowBridge !== null && typeof props.windowBridge === 'object'
    && typeof props.windowBridge.onWindowEvent === 'function'
    ? props.windowBridge
    : null;
  const quittingSurface = quittingSeam === null ? null : shellShutdownSurface(quittingSeam, windowBridge);
  // U33 B1：壳三段式挂载时树与退出键在别处（`shell.sidebar.tree` / `shell.quit` 槽），
  // 面板只负责内容区的会话页与 P6/P12 弹层。DSH 路径两个标志都不给，行为不变。
  const shellTreeSeparate = props !== null && typeof props === 'object' && props.shellTreeSeparate === true;
  const shellQuitSeparate = props !== null && typeof props === 'object' && props.shellQuitSeparate === true;
  const shellChrome = props !== null && typeof props === 'object'
    && props.shellChrome !== null && typeof props.shellChrome === 'object'
    && typeof props.shellChrome.setHostChip === 'function'
    ? props.shellChrome
    : null;
  // 0041：壳外观 store 由加载器交给壳槽（DSH 形态没有）。有它才显示「外观」区并订阅主题。
  const shellTheme = props !== null && typeof props === 'object'
    && props.shellTheme !== null && typeof props.shellTheme === 'object'
    && typeof props.shellTheme.getSnapshot === 'function'
    && typeof props.shellTheme.subscribe === 'function'
    && typeof props.shellTheme.setMode === 'function'
    ? props.shellTheme
    : null;
  const quitActions = quittingSurface === null ? null : {
    cancel: () => quittingSurface.model.cancel(),
    quit: () => { void quittingSurface.model.requestShutdown(); },
    // 失败后的 [重试]：同一个出口重新发起（从剩余会话继续由主机负责）。
    retry: () => { void quittingSurface.model.requestShutdown(); },
    // P12 的 [退出]：应用自己的退出口，走本机窗口命令，不碰主机。
    dismiss: () => quittingSurface.dismiss(),
  };
  useEffectSafe(() => {
    // 窗口 × 的入口由主进程交过来（同一个 P6 状态机）。
    if (quittingSurface === null) return undefined;
    return quittingSurface.subscribeWindow();
  }, [quittingSurface]);
  useEffectSafe(() => {
    // U36 B3：主进程报「主机没起来」时进 P12（启动失败），码与消息由那条通道带来。
    if (quittingSurface === null) return undefined;
    return quittingSurface.subscribeHostFailure();
  }, [quittingSurface]);
  useEffectSafe(() => {
    // Let the conversation switch paint before the workbench re-scopes itself.
    // Doing this in the effect body made the panel's list refresh compete with
    // the switch; a macrotask keeps the switch responsive.
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) logModel.setDshSessionId(activeSessionId);
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeSessionId]);
  const useSync = typeof React.useSyncExternalStore === 'function'
    ? React.useSyncExternalStore
    : null;
  // 0041：订阅外观快照。主题一换就重渲染一次——归档/归属高亮这类在渲染期取色的地方
  // 因此同步；xterm 自己由文档根属性上的 MutationObserver 重着色。
  const themeSnapshot = useSync !== null && shellTheme !== null
    ? useSync(shellTheme.subscribe, shellTheme.getSnapshot)
    : (shellTheme === null ? null : shellTheme.getSnapshot());
  const portSnapshot = useSync !== null ? useSync(portModel.subscribe, portModel.getSnapshot) : portModel.getSnapshot();
  const logSnapshot = useSync !== null ? useSync(logModel.subscribe, logModel.getSnapshot) : logModel.getSnapshot();
  // 按会话的调试提示。没有接缝就没有模型（DSH 形态不渲染）；模型只读小型设备投影。
  const paneDebugModel = shellSeam === null ? null : shellPaneDebugOf(shellSeam, logModel);
  const paneDebugSnapshot = paneDebugModel === null
    ? null
    : (useSync !== null
      ? useSync(paneDebugModel.subscribe, paneDebugModel.getSnapshot)
      : paneDebugModel.getSnapshot());
  // 跟着串口会话集合走：开/关 tab 或端点变化时重读一次（发现轮询每拍只读一次
  // devices.list + 每设备一次 devices.state，有界但不再按设备签名跳读）。
  const paneDebugSessionsKey = logSnapshot.sessions
    .filter(session => session !== null && typeof session === 'object'
      && session.transport === 'serial' && session.terminal !== true)
    .map(session => `${session.id}\u0000${session.path}\u0000${session.stableId}`)
    .join('\u0001');
  useEffectSafe(() => {
    if (paneDebugModel === null) return undefined;
    paneDebugModel.start();
    return () => paneDebugModel.stop();
  }, [paneDebugModel]);
  useEffectSafe(() => {
    if (paneDebugModel === null) return undefined;
    void paneDebugModel.refresh();
    return undefined;
  }, [paneDebugModel, paneDebugSessionsKey]);
  // 窗口重新获得焦点时补读一次（只读发现轮询仅在有串口会话且文档可见时运行）。
  useEffectSafe(() => {
    if (paneDebugModel === null || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const onFocus = () => { void paneDebugModel.refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [paneDebugModel]);
  const paneDebugView = paneDebugModel === null || paneDebugSnapshot === null
    ? null
    : {
      bySession: paneDebugSnapshot.bySession ?? {},
      onOpenEvidence: (ref) => { openDeviceEvidence(ref, logModel); },
      onRefresh: () => { void paneDebugModel.refresh({ force: true }); },
      // 展开/收起过程记录只是本地阅读动作：只改模型里的阅读键，不发任何 Host 请求。
      onToggleRecord: (sessionId, key, open) => { paneDebugModel.toggleReadingRecord(sessionId, key, open); },
    };
  // P6 的六个状态就住在接缝的控制器里（不另建容器）：这里只订阅它换一份快照。
  const quittingModel = quittingSurface === null ? null : quittingSurface.model;
  const quittingSnapshot = useSync !== null && quittingModel !== null
    ? useSync(quittingModel.subscribe, quittingModel.getSnapshot)
    : (quittingModel === null ? null : quittingModel.getSnapshot());
  // 退出中：P0 整体只读 + 顶栏「正在退出」（UI §4.7 / §8 状态矩阵 P0 行）。
  const quitting = quittingSnapshot !== null
    && (quittingSnapshot.phase === SHUTDOWN_PHASE.stopping || quittingSnapshot.phase === SHUTDOWN_PHASE.stoppingFailed);
  // U33：壳级事件面总装——一条 /events 喂树、断线重连、崩溃横幅（§11.8）。
  const eventsWiring = shellSeam === null ? null : shellWiringOf(shellSeam);
  const wiringSnapshot = useSync !== null && eventsWiring !== null
    ? useSync(eventsWiring.subscribe, eventsWiring.getSnapshot)
    : null;
  // U26 L1：新建会话弹层的快照也走 useSync——弹层里的每次敲键/展开高级项都要重画。
  const shellNewSessionModel = shellSeam === null ? null : shellNewSessionOf(shellSeam, t);
  const newSessionSnapshot = useSync !== null && shellNewSessionModel !== null
    ? useSync(shellNewSessionModel.subscribe, shellNewSessionModel.getSnapshot)
    : null;
  const shellNewSessionOpen = newSessionSnapshot !== null && newSessionSnapshot.open === true;
  // 壳的新建会话弹层与 DSH 的新建卡片共用同一份端口目录：弹层打开即刷新并轮询，
  // 关掉弹层或面板卸载时停掉定时器（PortListModel 自己单飞，不会叠加请求）。
  useEffectSafe(() => {
    if (shellNewSessionModel === null || !shellNewSessionOpen) return undefined;
    if (typeof portModel.refresh === 'function') void portModel.refresh();
    if (typeof portModel.startPolling === 'function') portModel.startPolling();
    return () => {
      if (typeof portModel.stopPolling === 'function') portModel.stopPolling();
    };
  }, [shellNewSessionModel, shellNewSessionOpen, portModel]);
  // U33 B3：一份快照 → 一副画面（骨架 / 重连 / 崩溃 / 只读），面板与树不各自判状态组合。
  const shellView = shellViewOf(wiringSnapshot, t);
  useEffectSafe(() => {
    // 幂等：只开一次；断线由它自己重连，崩溃后 [重试] 是唯一出口。
    if (eventsWiring === null) return undefined;
    eventsWiring.connect();
    return undefined;
  }, [eventsWiring]);
  useEffectSafe(() => {
    // B2：U29 关主机界面改吃总装转发的同一批帧（整个壳只有一条 /events）。
    if (quittingSurface === null || eventsWiring === null) return undefined;
    return quittingSurface.subscribeEvents(eventsWiring);
  }, [quittingSurface, eventsWiring]);
  useEffectSafe(() => {
    // B3：顶栏 chip 由接线状态驱动，不许永远停在「正在启动主机…」。
    if (shellChrome === null || shellSeam === null) return undefined;
    shellChrome.setHostChip(shellView.chipState, shellView.chipLabel);
    return undefined;
  }, [shellChrome, shellSeam, shellView.chipState, shellView.chipLabel, t]);
  const logRefs = useRefSafe(null);
  const cliRefs = useRefSafe(null);
  const composerRefs = useRefSafe(null);
  const tabScrollRef = useRefSafe(null);
  const panelRootRef = useRefSafe(null);
  if (!(logRefs.current instanceof Map)) logRefs.current = new Map();
  if (!(cliRefs.current instanceof Map)) cliRefs.current = new Map();
  if (!(composerRefs.current instanceof Map)) composerRefs.current = new Map();
  // 贴尾与裁行补偿都归会话的视口对象：面板只把元素交过去，位置由它算、经注入的
  // 写回函数落到 DOM。用 layout effect：写 scrollTop 必须发生在 paint 之前，否则
  // 那一帧先按旧位置画。元素没挂载（后台 pane）时视口对象不消费裁行 token，等它
  // 挂上来再补。
  useLayoutEffectSafe(() => {
    for (const session of logSnapshot.sessions) {
      const element = logRefs.current.get(session.id);
      if (element === null || element === undefined) continue;
      logModel.syncLogViewport(session.id, element);
    }
    return undefined;
  }, [logSnapshot.sessions, logSnapshot.panes, logSnapshot.activeSessionId]);
  // 视口高度只能靠观察器：拖分栏、拖窗口、收起侧栏都不产生 scroll 事件，只从
  // onScroll 取 clientHeight 的话，变高时底部一截没有节点（空白，review N3）。
  // 只建一个观察器；observe 幂等，pane 变化时把新挂载的日志区补进来。
  const logResizeObserver = useRefSafe(null);
  useEffectSafe(() => {
    const observer = observeLogResize(element => {
      const id = element !== null && element !== undefined && element.dataset !== undefined
        ? element.dataset.dslLogSession
        : null;
      if (typeof id !== 'string' || id === '') return;
      const height = Math.round(element.clientHeight);
      if (!(height > 0)) return;
      // 宽度变化不产生 scroll：这里顺带量消息列的字符容量，长行才会按新宽度重折。
      const metrics = measureLogMessageMetrics(element);
      logModel.setLogViewport(id, {
        scrollTop: Math.round(element.scrollTop),
        height,
        ...(metrics === null ? {} : { columns: metrics.columns, lineHeight: metrics.lineHeight }),
      });
    });
    logResizeObserver.current = observer;
    if (observer !== null) {
      for (const element of logRefs.current.values()) observer.observe(element);
    }
    return () => {
      if (observer !== null) observer.disconnect();
      logResizeObserver.current = null;
    };
  }, []);
  useEffectSafe(() => {
    const observer = logResizeObserver.current;
    if (observer === null || observer === undefined) return undefined;
    for (const element of logRefs.current.values()) observer.observe(element);
    return undefined;
  }, [logSnapshot.panes, logSnapshot.layout]);
  // 首行到达前没有消息单元格可量；首帧渲染后补量一次列宽，长行才会立刻按终端宽度
  // 折行，而不是等到用户先滚一次。量到之后交给 ResizeObserver 管宽度变化。
  useEffectSafe(() => {
    for (const [id, element] of logRefs.current) {
      const view = logSnapshot.sessions.find(item => item.id === id);
      if (view === undefined || view.logColumns > 0) continue;
      const height = Math.round(element.clientHeight);
      if (!(height > 0)) continue;
      const metrics = measureLogMessageMetrics(element);
      if (metrics === null) continue;
      logModel.setLogViewport(id, {
        scrollTop: Math.round(element.scrollTop),
        height,
        columns: metrics.columns,
        lineHeight: metrics.lineHeight,
      });
    }
  }, [logSnapshot.sessions]);
  useEffectSafe(() => {
    const id = logSnapshot.activeSessionId;
    if (id === null) return undefined;
    const activeSession = logSnapshot.sessions.find(item => item.id === id) ?? null;
    const wantsCli = logSnapshot.sendMode === 'cli' || activeSession?.transport === 'ssh';
    const map = wantsCli ? cliRefs.current : composerRefs.current;
    const timer = setTimeout(() => {
      const element = map.get(id);
      if (element && typeof element.focus === 'function') element.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [logSnapshot.sendMode, logSnapshot.activeSessionId]);
  useEffectSafe(() => {
    const node = tabScrollRef.current;
    if (node === null || node === undefined || typeof node.addEventListener !== 'function') return undefined;
    const onWheel = (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (node.scrollWidth <= node.clientWidth) return;
      node.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [logSnapshot.tabs]);
  // 动作栏的换行由「单行实际所需宽」决定：切语言包/切分栏/收起 rail 都会改文案或 pane 宽但不一定
  // 改 pane 宽度（改了宽度也行，但 ref 不会再触发），只有面板级 effect 能补量，所以放在每次渲染后。
  // 窗口 resize 与宿主拖侧栏不触发渲染，由行上的 ResizeObserver 兜（无 RO 的宿主只剩这条路径）。
  useEffectSafe(() => {
    syncPaneActionRows(panelRootRef.current);
  });
  const focusSearch = () => {
    setTimeout(() => {
      const element = activeSearchInput;
      if (element && typeof element.focus === 'function') {
        element.focus();
        if (typeof element.select === 'function') element.select();
      }
    }, 0);
  };
  const appClasses = ['dsl-app'];
  if (logSnapshot.railCollapsed === true) appClasses.push('dsl-sidebar-collapsed');
  if (logSnapshot.sendMode === 'cli') appClasses.push('dsl-send-cli');
  // U36 缺陷 B2：壳模式树在壳侧栏（`shell.sidebar.tree`），这里不画 rail。`.dsl-workspace`
  // 的两列模板仍留着 302px 的 rail 列，空列会让会话页只占那 302px、右边整片空白。
  // 加一个「没有 rail」的类，只换列模板（DSH 路径不出这个类，行为不变）。
  const workspaceClasses = shellTreeSeparate ? 'dsl-workspace dsl-workspace-solo' : 'dsl-workspace';
  // 退出中：整块不透明 55% 且不吃指针事件（UI §4.1 P0「只读」）；弹层浮在上面，它的按钮仍可点。
  if (quitting) appClasses.push('dsl-quitting');
  const panelClasses = ['dsl-panel'];
  // 0039：壳模式标记。面板的设置/过滤/归档/历史/查看器/黑名单 sheet 由它拿到视口级遮罩
  // （样式在 shell/window.html）；DSH 形态没有这个类，遮罩仍是面板内的 absolute。
  if (shellSeam !== null) panelClasses.push('dsl-shell');
  return h('section', {
    className: panelClasses.join(' '),
    'aria-label': t('title'),
    'data-dsl-send-mode': logSnapshot.sendMode,
    'data-dsl-quitting': quitting ? 'true' : undefined,
    ref: node => { panelRootRef.current = node; },
    onKeyDown: event => handlePanelKeyDown(event, t, logModel, logSnapshot),
  },
    h('style', null, PANEL_CSS),
    // U32：令牌桥（UI §7.5）。紧跟面板样式，`--dsw-*` 落在壳令牌上；壳外（DSH 宿主自己给
    // --dsw-*）不挂，免得把宿主的主题抢掉。`--dsl-*` 的唯一来源仍是上面的 PANEL_CSS。
    shellSeam === null ? null : h('style', null, SHELL_TOKEN_CSS),
    // U29：只读态与顶栏 ⏻ 的两条样式（跟在令牌桥之后：它读的是 `--dsw-*`，得先有值）。
    h('style', null, QUIT_CSS),
    // U36 B7：容器查询（`container-type: inline-size`）会给 fixed 定位建立包含块——挂在
    // `.dsl-panel` 上时 P6/P12 的卡片以内容区（而不是视口）为包含块，落到内容区底部。
    // 把容器下移到这一层，浮层本体留在它外面：其余弹层的行为不变，关主机那张卡回到视口居中。
    h('div', { className: 'dsl-panel-inner' },
    h('div', { className: appClasses.join(' ') },
      // 验收：壳里布局/设置改由 `shell.topbar.actions` 槽画在顶栏，appbar 不再占终端一行。
      renderAppbar(t, logSnapshot, logModel, { showRailToggle: !shellTreeSeparate }),
      // U29：P0 顶栏 ⏻（UI §4.1 / F9 步 1）。`starting` 禁用；`error/stopped` 进 P12，不开 P6。
      // U33 B1：壳三段式挂载时 ⏻ 在 `shell.quit` 槽，这里不再画第二个。
      quittingSurface === null || shellQuitSeparate
        ? null
        : h('div', { className: 'dsl-quit-bar' },
          quitting
            ? h('span', { className: 'dsl-quit-banner', role: 'status', 'data-dsl-quit-banner': 'true' }, t('shellQuitting'))
            : null,
          h('button', {
            type: 'button',
            className: 'dsl-header-button dsl-quit-power',
            title: quittingSnapshot.hostState === 'starting' ? t('shellQuitStarting') : t('shellQuitTitle'),
            'aria-label': t('shellQuitTitle'),
            'data-dsl-quit-power': 'true',
            'data-dsl-quit-host-state': quittingSnapshot.hostState,
            disabled: quitting,
            onClick: () => {
              void quittingSurface.refresh().then(() => {
                // 有会话时 `refresh` 已经把它们交给了弹层；无会话时也照样开弹层（UI §4.7「无会话」）。
                quittingSurface.enter('power');
              });
            },
          }, '⏻')),
      // U33 B3：壳级状态横幅（重连 N/3、崩溃点名 + [重试]）与树共用一份 `shellView`。
      shellSeam === null
        ? null
        : renderShellStatusBanner(h, shellView, {
          t,
          onRetry: () => { if (eventsWiring !== null) eventsWiring.retry(); },
        }),
      // 阶段 4 的顶部常驻设备摘要已移除：空间归还 `.dsl-split-area`。调试信息改由
      // 每个 pane 自己的标题行/局部提示呈现（见 ui/terminal-view 的 paneDebug）。
      h('div', { className: workspaceClasses },
        // U25：壳给了接缝（`connectionSeam`）就画 P1 三层树（它自己订阅 /events，不读这里的模型）；
        // 宿主里没有接缝时仍用原来的 rail（会话卡由树行承接，UI §4.2 说明）。
        // U33 B1：壳模式树挂到 `shell.sidebar.tree` 槽，会话页这里不重复画。
        shellSeam === null
          ? renderRail(t, logSnapshot, portSnapshot, logModel)
          : (shellTreeSeparate
            ? null
            : shellSessionTree(shellSeam, {
            t,
            // U33：树共享总装的那条 /events 连接（重连/基线都由它递进来），不再自开。
            shellWiring: eventsWiring,
            // U26：两个入口（树头 [+ 新建]、空态按钮）都落到同一个弹层。
            onNewSession: (sessions) => { rememberTree(sessions); openShellNewSession(shellSeam, selectedBranchOf(sessions)); },
            // U36 B9：与壳侧栏树同一份激活（这里只是同一条装配的另一种挂载方式）。
            onActivate: (sessionId) => { logModel.activateSession(sessionId); },
            // U30：未分类 ⋯ 的两条接线——「打开归档」= 历史面板只看未分类组（P9 过滤）；
            // 「清空日志与归档」可不可点还差一个树外事实：历史里有没有未分类记录
            // （判据在模型层 `hasUncategorizedEntries`，与 P9 分组同一份口径，U30 N5）。
            onOpenUncatArchive: () => logModel.openHistoryBrowser({ projectFilter: UNCATEGORIZED_PROJECT_KEY }),
            uncatHasArchive: hasUncategorizedEntries(logSnapshot.historyBrowser?.entries),
            // owner 裁定（U30 N1）：清空成功（回执/E15 先到）刷新 P9 归档索引（落盘状态）；
            // 树徽标仍读会话数，不读清理统计。
            onUncatPruned: () => { void logModel.refreshLogArchive(); },
            phase: shellView.phase,
            skeleton: shellView.skeleton,
            readOnly: shellView.readOnly,
            optimistic: newSessionSnapshot !== null && Array.isArray(newSessionSnapshot.optimistic)
              ? newSessionSnapshot.optimistic
              : [],
            hostRunning: shellView.hostRunning,
          })),
        // B3：首帧基线还没到（loading）且一条会话都没有时，内容区画「正在启动主机…」，
        // 不先闪一张空态卡（空态只属于 `empty`：主机在、只是没有会话）。
        shellSeam !== null && shellView.skeleton && logSnapshot.sessions.length === 0
          ? h('main', { className: 'dsl-terminal-card', 'data-sh-content-loading': 'true' },
            h('div', { className: 'dsl-terminal-empty' }, t('shellStatusStarting')))
          : renderTerminal(t, logSnapshot, portSnapshot, logModel, focusSearch, {
            logRefs: logRefs.current,
            cliRefs: cliRefs.current,
            composerRefs: composerRefs.current,
          }, tabScrollRef, shellSeam !== null && shellView.readOnly, shellSeam !== null, paneDebugView),
      ),
    ),
    ),
    // 0039：设置/过滤/归档/历史/查看器 sheet（黑名单嵌在设置里）挂在 `.dsl-panel-inner`
    // **之外**——容器查询的包含块不再限制它们。壳模式下遮罩由 `.dsl-shell` 提升到视口级；
    // DSH 形态仍是 `.dsl-panel` 内的 absolute 遮罩，范围与改动前一致（只盖面板）。
    renderSettingsSheet(t, logSnapshot, logModel, { shellTheme, themeSnapshot }),
    renderFilterSheet(t, logSnapshot, logModel),
    renderArchiveSheet(t, logSnapshot, logModel),
    renderHistoryBrowser(t, logSnapshot, logModel),
    renderLogViewer(t, logSnapshot, logModel),
    // U36 K7：P3 也是整页浮层（C15）。和 P6/P12 一样挂在 `.dsl-panel-inner` **之外**——
    // fixed 的包含块是视口，480px 卡片才会按 §4.4 居中、距顶 12vh，遮罩也覆盖整窗。
    newSessionSnapshot !== null && newSessionSnapshot.open === true
      ? renderNewSessionSheet(newSessionSnapshot, {
        h,
        t,
        ports: portSnapshot.ports,
        profiles: logSnapshot.sshProfiles ?? [],
        actions: {
          setField: (key, value) => shellNewSessionModel.setField(key, value),
          setBranch: (value) => shellNewSessionModel.setBranch(value),
          setType: (type) => shellNewSessionModel.setType(type),
          cancel: () => shellNewSessionModel.close(),
          refreshPorts: () => { void portModel.refresh(); },
          toggleAdvanced: () => { shellNewSessionModel.toggleAdvanced(); },
          create: () => {
            void shellNewSessionModel.submit({ ports: portSnapshot.ports }).then((result) => {
              // 失败：弹层自己保留错误条（不关），树上那条乐观行就地转错。
              if (result.ok !== true && result.entry !== undefined) {
                shellNewSessionModel.markReply(result.entry.opId, { state: 'error', error: result.error });
              } else if (result.ok === true && result.entry !== undefined) {
                // 成功了就清 pending（事件面随后把乐观行换成真行）。
                shellNewSessionModel.markReply(result.entry.opId, { state: 'open' });
              }
            });
          },
        },
      })
      : null,
    // U29：P6 / P12 是整页浮层，挂在 `.dsl-panel-inner` **之外**（U36 B7：视口才是它的
    // 包含块，卡片才会居中）；谁打开都画在同一处，退出中它自己挡掉关闭。
    quittingSnapshot === null ? null : renderShutdownSheet(quittingSnapshot, { h, t, actions: quitActions }),
  );
}

/** U29：只读态与顶栏 ⏻ 的两条样式（其余都在 `shutdown.js` 的行内样式里）。 */
const QUIT_CSS = `
.dsl-quit-bar { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.dsl-quit-banner { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }
.dsl-app.dsl-quitting { opacity: .55; pointer-events: none; }
`;

const HEADER_CSS = `
.dsl-header-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsl-header-button:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsl-header-button:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
`;
