// The session cards and the small switches above them.
//
// Cards are pure renders over `snapshot` plus the model they are handed; the
// drag handlers close over the model but never hold state of their own.
import { UNCATEGORIZED_PROJECT_KEY } from '../../host/project-scope.js';
import { BAUD_RATES, DEFAULT_PRESENCE_POLICY, SSH_AUTH_MODES, SSH_DEFAULT_PORT, SSH_PORT_MAX, SSH_PORT_MIN } from '../lib/model-constants.js';
import { ABSENCE_TIMEOUT_CHOICES_MS, normalizePresencePolicy, sshKeyStatusLabelKey } from '../lib/model-normalizers.js';
import { textValue } from '../lib/values.js';
import { ChevronGlyph, LayoutGlyph, PanelChevronGlyph, RefreshGlyph, SendGlyph, SerialLogIcon, SettingsGlyph, TerminalGlyph } from './glyphs.js';
import { connectionErrorInfo, dotClassForState, formatPresenceDuration, kindLabel, presenceStatusBits, sanitizeId, tagClassForState, tagKeyForState } from './log-view.js';

function renderLayoutSwitch(t, snapshot, logModel) {
  return h('span', { className: 'dsl-layout-switch', role: 'group', 'aria-label': t('layoutLabel') },
    ['single', 'split-v', 'split-h'].map(layout => h('button', {
      type: 'button',
      className: `dsl-icon-btn${snapshot.layout === layout ? ' dsl-on' : ''}`,
      title: t(layout === 'single' ? 'layoutSingle' : (layout === 'split-v' ? 'layoutSplitV' : 'layoutSplitH')),
      'aria-label': t(layout === 'single' ? 'layoutSingle' : (layout === 'split-v' ? 'layoutSplitV' : 'layoutSplitH')),
      'aria-pressed': snapshot.layout === layout ? 'true' : 'false',
      'data-dsl-layout': layout,
      onClick: () => logModel.setLayout(layout),
    }, LayoutGlyph({ mode: layout, size: 15 }))),
  );
}

export function renderAppbar(t, snapshot, logModel, options = {}) {
  const collapsed = snapshot.railCollapsed === true;
  // 0040：壳模式没有 rail（树在壳侧栏），appbar 不再画一个没有对象的折叠键；
  // DSH 不传 options，保持原来的可见性。
  const showRailToggle = options === null || typeof options !== 'object' || options.showRailToggle !== false;
  // 验收：壳里的布局三键 + 设置在 `shell.topbar.actions` 槽（panel.js 的
  // ShellTopbarActions）；会话页这一行不再占终端空间。DSH 形态保持原 appbar。
  if (!showRailToggle) return null;
  return h('header', { className: 'dsl-appbar' },
    h('button', {
      type: 'button',
      className: 'dsl-icon-btn dsl-sidebar-toggle',
      title: collapsed ? t('expandRail') : t('collapseRail'),
      'aria-label': collapsed ? t('expandRail') : t('collapseRail'),
      'aria-expanded': collapsed ? 'false' : 'true',
      'data-dsl-action': 'toggle-rail',
      onClick: () => logModel.toggleRail(),
    }, PanelChevronGlyph()),
    h('span', { className: 'dsl-appbar-spacer' }),
    h('div', { className: 'dsl-appbar-controls' },
      renderLayoutSwitch(t, snapshot, logModel),
    ),
    h('button', {
      type: 'button',
      className: 'dsl-icon-btn dsl-settings-button',
      title: snapshot.settingsOpen ? t('closeSettings') : t('settingsOpen'),
      'aria-label': snapshot.settingsOpen ? t('closeSettings') : t('settingsOpen'),
      'aria-expanded': snapshot.settingsOpen ? 'true' : 'false',
      'data-dsl-action': 'toggle-settings',
      onClick: () => logModel.toggleSettings(),
    }, SettingsGlyph({ size: 17 })),
  );
}

function sshDraftFieldCopy(t, name, authMode) {
  switch (name) {
    case 'name':
      return { label: t('sessionName'), placeholder: t('sessionNamePlaceholder'), options: {} };
    case 'host':
      return { label: t('sshHost'), placeholder: t('sshHost'), options: {} };
    case 'user':
      return { label: t('sshUser'), placeholder: t('sshUser'), options: {} };
    case 'port':
      return {
        label: t('sshPort'),
        placeholder: String(SSH_DEFAULT_PORT),
        options: { min: SSH_PORT_MIN, max: SSH_PORT_MAX, inputMode: 'numeric' },
      };
    case 'identityFile':
      return { label: t('sshIdentityFileOptional'), placeholder: t('sshIdentityPlaceholder'), options: {} };
    case 'password':
      return {
        label: t(authMode === 'managed' ? 'sshPasswordOnce' : 'sshPasswordOptional'),
        placeholder: t(authMode === 'managed' ? 'sshPasswordOncePlaceholder' : 'sshPasswordPlaceholder'),
        options: {},
      };
    default:
      return null;
  }
}

function renderSshSessionCard(t, snapshot, logModel, card, canDrag = true) {
  const idBase = `dsl-${sanitizeId(card.cardId)}`;
  // 种类由模型给出，不再靠「有没有 keyStatus」猜。
  const draft = card.kind === 'ssh-draft';
  const connecting = card.state === 'connecting';
  const disconnecting = card.state === 'disconnecting';
  const online = !draft && (card.state === 'connected' || connecting || disconnecting);
  const stateLabel = t(tagKeyForState(card.state));
  const errorInfo = card.error === null || card.error === undefined
    ? null
    : connectionErrorInfo(t, card.error.code);
  const connectLabel = connecting
    ? t('sshConnecting')
    : (disconnecting
      ? t(card.streamFrozen === true ? 'disconnectingFrozen' : 'disconnecting')
      : (online ? t('disconnect') : t('sshConnect')));
  const connectAction = online ? 'ssh-disconnect' : 'ssh-connect';
  const fallbackLabel = card.label || (card.user !== '' || card.host !== ''
    ? `${card.user}@${card.host}`
    : t('sshSessionFallback'));
  const subtitle = draft
    ? t('sshLoginHeading')
    : `${t('sshPort')} ${card.port}`;
  const authMode = draft && SSH_AUTH_MODES.includes(card.authMode) ? card.authMode : 'legacy';
  const keyStatusLabel = draft || card.keyStatus === ''
    ? ''
    : t(sshKeyStatusLabelKey(card.keyStatus));
  const keyStatusClass = draft
    ? ''
    : (card.keyStatus === 'needs-reauthorization'
      ? 'dsl-key-status-warn'
      : (card.keyStatus === 'external' ? 'dsl-key-status-external' : 'dsl-key-status-managed'));
  const hostKeyNoticeNode = card.hostKeyNotice === null || card.hostKeyNotice === undefined
    ? null
    : h('div', {
      className: 'dsl-ssh-hostkey-notice',
      role: 'status',
      'data-dsl-host-key-notice': 'true',
    },
      h('b', null, t('sshHostKeyChanged')),
      h('div', { className: 'dsl-ssh-hostkey-values' },
        h('span', null, `${t('sshHostKeyOld')}: `, h('code', null, card.hostKeyNotice.oldFingerprint)),
        h('span', null, `${t('sshHostKeyNew')}: `, h('code', null, card.hostKeyNotice.newFingerprint)),
      ),
    );
  const classes = ['dsl-session', 'dsl-ssh-session'];
  if (draft) classes.push('dsl-ssh-draft');
  if (card.expanded) classes.push('dsl-expanded');
  if (card.active) classes.push('dsl-active-session');
  if (card.error !== null) classes.push('dsl-session-error');
  const submit = () => { void logModel.submitSshLogin(); };
  const onKeyDown = (event) => {
    if (event && event.key === 'Enter' && event.shiftKey !== true) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      submit();
    }
  };
  const draftField = (name, label, type, placeholder, options = {}) => h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-ssh-${name}` }, label),
    h('input', {
      id: `${idBase}-ssh-${name}`,
      className: 'dsl-input',
      type,
      value: card[name] === undefined || card[name] === null ? '' : String(card[name]),
      placeholder,
      min: options.min,
      max: options.max,
      inputMode: options.inputMode,
      autoComplete: 'off',
      spellCheck: false,
      disabled: connecting,
      'data-dsl-ssh-field': name,
      onKeyDown,
      onChange: event => logModel.updateSshForm({ [name]: event.target.value }),
    }),
  );
  const draftSelect = (name, label, value, choices, onChange) => h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-ssh-${name}` }, label),
    h('select', {
      id: `${idBase}-ssh-${name}`,
      className: 'dsl-input',
      value,
      disabled: connecting,
      'data-dsl-ssh-field': name,
      onChange,
    }, choices.map(choice => h('option', { key: choice.value, value: choice.value }, choice.label))),
  );
  const actualField = (name, label, value) => h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-ssh-${name}` }, label),
    h('code', { id: `${idBase}-ssh-${name}`, 'data-dsl-ssh-field': name }, value),
  );
  const errorNode = errorInfo === null ? null : h('div', {
    className: draft ? 'dsl-ssh-error' : 'dsl-error',
    role: 'alert',
    'data-dsl-ssh-error': draft ? 'true' : undefined,
  },
    h('b', null, errorInfo.title),
    h('span', null, ` ${errorInfo.body}`),
    h('code', null, ` ${card.error.code}${card.error.message ? ` · ${card.error.message}` : ''}`),
  );
  let body = null;
  if (draft) {
    const profileChoices = [
      { value: '', label: t('sshProfileNew') },
      ...(Array.isArray(card.sshProfiles) ? card.sshProfiles : []).map(profile => ({
        value: profile.id,
        label: `${profile.alias} · ${t(sshKeyStatusLabelKey(profile.keyStatus))}`,
      })),
    ];
    body = h('div', {
      className: 'dsl-session-body dsl-ssh-body dsl-ssh-draft-body',
      id: `${idBase}-body`,
      'data-dsl-ssh-form': 'true',
    },
      draftSelect('projectKey', t('newSessionProject'), card.projectKey ?? '', projectChoicesOf(t, snapshot),
        event => logModel.updateSshForm({ projectKey: event.target.value })),
      draftSelect('authMode', t('sshAuthMode'), authMode, [
        { value: 'managed', label: t('sshAuthManaged') },
        { value: 'external', label: t('sshAuthExternal') },
        { value: 'legacy', label: t('sshAuthLegacy') },
      ], event => logModel.updateSshForm({ authMode: event.target.value, profileId: '' })),
      draftSelect('profileId', t('sshProfile'), card.profileId ?? '', profileChoices,
        event => logModel.selectSshProfile(event.target.value)),
      // 字段清单来自模型（`card.fields`），界面只补文案与输入属性。
      (Array.isArray(card.fields) ? card.fields : []).map(field => {
        const copy = sshDraftFieldCopy(t, field.name, authMode);
        return copy === null ? null : draftField(field.name, copy.label, field.type, copy.placeholder, copy.options);
      }),
      errorNode,
      h('div', { className: 'dsl-ssh-form-actions' },
        h('button', {
          type: 'button',
          className: 'dsl-btn',
          'data-dsl-action': 'ssh-login-cancel',
          onClick: () => logModel.closeSshLogin(),
        }, t('sshCancel')),
        h('button', {
          type: 'button',
          className: 'dsl-btn dsl-primary',
          disabled: connecting,
          'data-dsl-action': 'ssh-login-submit',
          onClick: submit,
        }, connecting ? t('sshConnecting') : t('sshConnect')),
      ),
    );
  } else if (card.expanded) {
    body = h('div', {
      className: 'dsl-session-body dsl-ssh-body',
      id: `${idBase}-body`,
    },
      actualField('host', t('sshHost'), card.host),
      actualField('user', t('sshUser'), card.user),
      actualField('port', t('sshPort'), String(card.port)),
      card.profileId ? actualField('profileId', t('sshProfile'), card.profileId) : null,
      card.keyStatus === 'managed' || card.keyStatus === 'needs-reauthorization'
        ? actualField('keyStatus', t('sshAuthMode'), keyStatusLabel)
        : actualField('identityFile', t('sshIdentityFile'), card.identityFile || t('sshNoIdentity')),
      hostKeyNoticeNode,
      errorNode,
      card.keyStatus === 'needs-reauthorization' ? h('div', { className: 'dsl-ssh-repair-hint' },
        t('sshRepairNeeded'),
      ) : null,
      card.keyStatus === 'needs-reauthorization' ? h('button', {
        type: 'button',
        className: 'dsl-btn',
        'data-dsl-action': 'ssh-repair',
        'data-dsl-profile-id': card.profileId,
        onClick: () => {
          logModel.openSshLogin();
          logModel.selectSshProfile(card.profileId);
        },
      }, t('sshReinstallKey')) : null,
      h('button', {
        type: 'button',
        className: online ? 'dsl-btn' : 'dsl-btn dsl-primary',
        disabled: connecting || disconnecting,
        'data-dsl-action': connectAction,
        'data-dsl-session-id': card.sessionId ?? card.cardId,
        onClick: () => { void logModel.toggleSessionConnection(card.cardId); },
      },
        SendGlyph({ size: 14 }),
        ' ',
        connectLabel,
      ),
    );
  }
  return h('div', {
    className: classes.join(' '),
    key: card.cardId,
    'data-dsl-card': card.cardId,
    'data-dsl-transport': 'ssh',
    'data-dsl-origin': card.origin ?? 'unknown',
    'data-dsl-dsh-session-id': card.dshSessionId || undefined,
    'data-dsl-ssh-draft': draft ? 'true' : undefined,
    'data-dsl-session-id': card.sessionId ?? card.cardId,
    'data-dsl-connected': card.sessionId !== null ? 'true' : 'false',
  },
    h('button', {
      type: 'button',
      className: 'dsl-session-summary',
      'aria-expanded': card.expanded ? 'true' : 'false',
      'aria-controls': `${idBase}-body`,
      'data-dsl-action': 'toggle-session',
      'data-dsl-session-card': card.cardId,
      onClick: () => {
        if (reorderClickSuppressed) return;
        logModel.toggleSession(card.cardId);
      },
    },
      canDrag ? h('span', {
        className: 'dsl-drag-handle',
        title: t('dragHandle'),
        'aria-label': t('dragHandle'),
        'data-dsl-drag-handle': 'true',
        onMouseDown: event => {
          event.preventDefault();
          event.stopPropagation();
          beginReorderDrag(event, card.sessionId ?? card.cardId, logModel);
        },
        onClick: event => event.stopPropagation(),
      }, '⠿') : null,
      h('span', {
        className: `dsl-dot ${dotClassForState(card.state)}`,
        title: stateLabel,
        'aria-label': stateLabel,
      }),
      h('span', { className: 'dsl-session-main' },
        h('b', null, fallbackLabel),
        h('span', null, subtitle),
      ),
      h('span', { className: 'dsl-session-aside' },
        card.hostKeyNotice === null || card.hostKeyNotice === undefined ? null : h('span', {
          className: 'dsl-ssh-hostkey-dot',
          title: t('sshHostKeyChanged'),
          'aria-label': t('sshHostKeyChanged'),
          'data-dsl-hostkey-warn': 'true',
        }, '!'),
        keyStatusLabel === '' ? null : h('span', {
          className: `dsl-key-status ${keyStatusClass}`,
          'data-dsl-key-status': card.keyStatus,
        }, keyStatusLabel),
        h('span', {
          className: `dsl-origin-badge dsl-origin-${card.origin ?? 'unknown'}`,
          title: originTitle(t, card.origin, card.dshSessionId),
        }, originLabel(t, card.origin)),
        card.state === 'connected' ? null : h('span', { className: tagClassForState(card.state) }, stateLabel),
        ChevronGlyph(),
      ),
    ),
    body,
  );
}

/** 新建会话 / SSH 草稿共用的项目候选：“不分组”固定第一项，其余来自快照。 */
function projectChoicesOf(t, snapshot) {
  const projects = snapshot !== null && typeof snapshot === 'object'
    && Array.isArray(snapshot.newSessionProjects)
    ? snapshot.newSessionProjects
    : [];
  return [
    { value: '', label: t('newSessionProjectDefault') },
    ...projects
      .filter(key => typeof key === 'string' && key !== '')
      .map(key => ({ value: key, label: key })),
  ];
}

function renderNewSessionCard(t, snapshot, logModel, card, portSnapshot) {
  const stage = card.stage === 'com' ? 'com' : 'choose';
  const ports = Array.isArray(portSnapshot.ports) ? portSnapshot.ports : [];
  const selectValue = card.path || '';
  const presencePolicy = normalizePresencePolicy(card.presencePolicy) ?? DEFAULT_PRESENCE_POLICY;
  const errorInfo = card.error === null || card.error === undefined
    ? null
    : connectionErrorInfo(t, card.error.code);
  const update = patch => logModel.updateNewSessionDraft(patch);
  const baudRates = BAUD_RATES.includes(card.baudRate)
    ? BAUD_RATES
    : [card.baudRate, ...BAUD_RATES];
  const errorNode = errorInfo === null ? null : h('div', { className: 'dsl-error', role: 'alert' },
    h('b', null, errorInfo.title),
    h('span', null, ` ${errorInfo.body}`),
    h('code', null, ` ${card.error.code}${card.error.message ? ` · ${card.error.message}` : ''}`),
  );
  let body;
  if (stage === 'choose') {
    body = h('div', { className: 'dsl-session-body dsl-new-session-body' },
      h('div', { className: 'dsl-new-session-choices' },
        h('button', {
          type: 'button',
          className: 'dsl-new-session-choice',
          'data-dsl-action': 'new-session-com',
          onClick: () => logModel.chooseNewSessionKind('com'),
        },
          h('span', { className: 'dsl-new-session-choice-icon' }, TerminalGlyph({ size: 18 })),
          h('b', null, t('newSessionCom')),
        ),
        h('button', {
          type: 'button',
          className: 'dsl-new-session-choice',
          'data-dsl-action': 'new-session-ssh',
          onClick: () => logModel.chooseNewSessionKind('ssh'),
        },
          h('span', { className: 'dsl-new-session-choice-icon' }, SerialLogIcon({ size: 18 })),
          h('b', null, t('newSessionSsh')),
        ),
      ),
      h('div', { className: 'dsl-new-session-actions' },
        h('button', {
          type: 'button',
          className: 'dsl-btn',
          'data-dsl-action': 'new-session-cancel',
          onClick: () => logModel.closeNewSession(),
        }, t('sshCancel')),
      ),
    );
  } else {
    const portOptions = ports.map(port => ({ path: port.path, label: `${port.path} · ${port.name || port.path}` }));
    if (selectValue !== '' && !portOptions.some(option => option.path === selectValue)) {
      portOptions.unshift({ path: selectValue, label: selectValue });
    }
    body = h('div', { className: 'dsl-session-body dsl-new-session-body' },
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: 'dsl-new-session-project' }, t('newSessionProject')),
        h('select', {
          id: 'dsl-new-session-project',
          className: 'dsl-select',
          value: card.projectKey === undefined || card.projectKey === null ? '' : String(card.projectKey),
          'data-dsl-new-project': 'true',
          onChange: event => update({ projectKey: event.target.value }),
        }, projectChoicesOf(t, snapshot).map(choice => h('option', {
          value: choice.value,
          key: choice.value === '' ? '__default__' : choice.value,
        }, choice.label))),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: 'dsl-new-session-name' }, t('sessionName')),
        h('input', {
          id: 'dsl-new-session-name',
          className: 'dsl-input',
          type: 'text',
          value: card.title === undefined || card.title === null ? '' : String(card.title),
          placeholder: t('sessionNamePlaceholder'),
          maxLength: 40,
          autoComplete: 'off',
          spellCheck: false,
          'data-dsl-new-name': 'true',
          onChange: event => update({ title: event.target.value }),
        }),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: 'dsl-new-session-port' }, t('portLabel')),
        h('select', {
          id: 'dsl-new-session-port',
          className: 'dsl-select',
          value: selectValue,
          'data-dsl-new-port-select': 'true',
          onChange: event => logModel.selectNewSessionPort(event.target.value),
        },
          h('option', { value: '' }, t('newSessionPortPlaceholder')),
          portOptions.map(option => h('option', { value: option.path, key: option.path }, option.label)),
        ),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: 'dsl-new-session-presence' }, t('presencePolicy')),
        h('select', {
          id: 'dsl-new-session-presence',
          className: 'dsl-select',
          value: presencePolicy,
          'data-dsl-new-presence': 'true',
          onChange: event => update({ presencePolicy: event.target.value }),
        },
          h('option', { value: 'strict' }, t('presenceStrict')),
          h('option', { value: 'intermittent' }, t('presenceIntermittent')),
        ),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: 'dsl-new-session-baud' }, t('baudRate')),
        h('select', {
          id: 'dsl-new-session-baud',
          className: 'dsl-select',
          value: card.baudRate,
          onChange: event => update({ baudRate: Number(event.target.value) }),
        }, baudRates.map(rate => h('option', { value: rate, key: rate }, String(rate)))),
      ),
      errorNode,
      h('div', { className: 'dsl-new-session-actions' },
        h('button', {
          type: 'button',
          className: 'dsl-btn',
          'data-dsl-action': 'new-session-back',
          onClick: () => logModel.chooseNewSessionKind('back'),
        }, t('newSessionBack')),
        h('button', {
          type: 'button',
          className: 'dsl-btn dsl-primary',
          disabled: card.state === 'connecting',
          'data-dsl-action': 'new-session-create',
          onClick: () => { void logModel.submitNewSession(); },
        }, card.state === 'connecting' ? t('connecting') : t('newSessionCreate')),
      ),
    );
  }
  return h('div', {
    className: `dsl-session dsl-new-session${card.active ? ' dsl-active-session' : ''}`,
    'data-dsl-card': card.cardId,
    'data-dsl-new-session': card.stage,
  },
    h('div', { className: 'dsl-session-summary dsl-new-session-summary' },
      h('span', { className: 'dsl-dot dsl-dot-blue' }),
      h('span', { className: 'dsl-session-main' },
        h('b', null, t('newSession')),
      ),
    ),
    body,
  );
}

let reorderClickSuppressed = false;

export function truncateTabName(value) {
  const chars = Array.from(String(value ?? ''));
  return chars.length > 8 ? `${chars.slice(0, 8).join('')}…` : chars.join('');
}

export function beginReorderDrag(event, sessionId, logModel) {
  if (typeof document === 'undefined') return;
  if (event === null || typeof event !== 'object') return;
  if (event.button !== undefined && event.button !== 0) return;
  const startElement = event.currentTarget;
  const element = startElement !== null && typeof startElement?.closest === 'function'
    ? (startElement.closest('[data-dsl-card], [data-dsl-tab]')
      ?? startElement.closest('[data-dsl-session-id]')
      ?? startElement.parentElement?.parentElement
      ?? startElement)
    : startElement;
  if (element === null || element === undefined || typeof element.classList?.add !== 'function') return;
  const rect = element.getBoundingClientRect();
  const startY = event.clientY ?? 0;
  const startX = event.clientX ?? 0;
  const horizontal = typeof element.hasAttribute === 'function' && element.hasAttribute('data-dsl-tab');
  const container = horizontal ? element.closest('.dsl-terminal-tabs') : element.closest('.dsl-session-list');
  const itemSelector = horizontal ? '[data-dsl-tab]' : '[data-dsl-card]';
  const order = Array.isArray(logModel.getSnapshot?.().tabs) ? logModel.getSnapshot().tabs : [];
  const items = (container === null ? [] : Array.from(container.querySelectorAll(itemSelector)))
    .filter(node => node.closest('.dsl-tab-picker') === null)
    .map(node => ({ node, id: node.getAttribute('data-dsl-session-id'), rect: node.getBoundingClientRect() }))
    .filter(item => typeof item.id === 'string' && item.id !== '' && order.includes(item.id));
  const draggedIndex = items.findIndex(item => item.node === element || item.id === sessionId);
  if (draggedIndex < 0) return;
  const others = items.filter((_, index) => index !== draggedIndex);
  const draggedSize = horizontal ? rect.width : rect.height;
  const containerRect = container === null ? null : container.getBoundingClientRect();
  const style = element.style;
  const previousStyle = {
    transform: style.transform,
    zIndex: style.zIndex,
    pointerEvents: style.pointerEvents,
    willChange: style.willChange,
    backgroundColor: style.getPropertyValue('background-color'),
    backgroundPriority: style.getPropertyPriority('background-color'),
  };
  style.zIndex = '10000';
  style.pointerEvents = 'none';
  style.willChange = 'transform';
  // 拖动中的卡片用宿主的第二层面板底（壳里由令牌桥落到 --sh-bg-2），不再自造深/浅两色。
  style.setProperty('background-color', 'var(--dsw-alias-bg-layer-2, #1c1c1e)', 'important');
  element.classList.add('dsl-dragging-card');
  const grabOffsetX = startX - rect.left;
  const grabOffsetY = startY - rect.top;
  // The element stays in flow for the whole drag, so its untransformed
  // position is the rect captured at drag start.
  const baseTop = rect.top;
  const baseLeft = rect.left;
  let slot = others.length;
  const applyShift = (item, shift) => {
    item.node.style.transition = 'transform 170ms ease';
    item.node.style.transform = horizontal ? `translateX(${shift}px)` : `translateY(${shift}px)`;
  };
  const onMove = (moveEvent) => {
    const pointerX = moveEvent.clientX;
    const pointerY = moveEvent.clientY;
    if (horizontal) {
      const min = containerRect === null ? -Infinity : containerRect.left;
      const max = containerRect === null ? Infinity : containerRect.right - rect.width;
      const desired = Math.min(max, Math.max(min, pointerX - grabOffsetX));
      style.transform = `translateX(${desired - baseLeft}px)`;
    } else {
      const min = containerRect === null ? -Infinity : containerRect.top;
      const max = containerRect === null ? Infinity : containerRect.bottom - rect.height;
      const desired = Math.min(max, Math.max(min, pointerY - grabOffsetY));
      style.transform = `translateY(${desired - baseTop}px)`;
    }
    const pointer = horizontal ? pointerX : pointerY;
    let nextSlot = others.length;
    for (let index = 0; index < others.length; index += 1) {
      const bounds = others[index].rect;
      const center = horizontal ? bounds.left + bounds.width / 2 : bounds.top + bounds.height / 2;
      if (pointer < center) { nextSlot = index; break; }
    }
    slot = nextSlot;
    others.forEach((item, position) => {
      const originalIndex = items.indexOf(item);
      let shift = 0;
      if (originalIndex > draggedIndex) {
        if (position < slot) shift = -draggedSize;
      } else if (position >= slot) {
        shift = draggedSize;
      }
      applyShift(item, shift);
    });
  };
  const onUp = () => {
    reorderClickSuppressed = true;
    for (const item of items) {
      item.node.style.transition = '';
      item.node.style.transform = '';
    }
    style.transform = previousStyle.transform;
    style.zIndex = previousStyle.zIndex;
    style.pointerEvents = previousStyle.pointerEvents;
    style.willChange = previousStyle.willChange;
    if (previousStyle.backgroundColor === '') style.removeProperty('background-color');
    else style.setProperty('background-color', previousStyle.backgroundColor, previousStyle.backgroundPriority);
    element.classList.remove('dsl-dragging-card');
    const target = others[slot] ?? null;
    if (target !== null) logModel.moveSessionBefore(sessionId, target.id);
    else if (others.length > 0) logModel.moveSessionAfter(sessionId, others[others.length - 1].id);
    setTimeout(() => { reorderClickSuppressed = false; }, 0);
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

export function renderSessionCard(t, snapshot, portSnapshot, logModel, card, canDrag = true) {
  // 种类由投影给出：新建会话、SSH 草稿、串口草稿/会话各走各的渲染器。
  if (card.kind === 'new-session') return renderNewSessionCard(t, snapshot, logModel, card, portSnapshot);
  if (card.kind === 'ssh-draft') return renderSshSessionCard(t, snapshot, logModel, card, canDrag);
  if (card.kind === 'session' && card.transport === 'ssh') return renderSshSessionCard(t, snapshot, logModel, card, canDrag);
  if (card.kind !== 'session' && card.kind !== 'draft') return null;
  const idBase = `dsl-${sanitizeId(card.cardId)}`;
  const sessionCard = card.kind === 'session';
  const disabled = sessionCard;
  const connecting = card.state === 'connecting';
  const disconnecting = card.state === 'disconnecting';
  const active = card.active;
  const stateLabel = t(tagKeyForState(card.state));
  const portKindLabel = kindLabel(t, card.portKind);
  const baseName = card.name && card.name !== card.path ? card.name : portKindLabel;
  const presencePolicy = normalizePresencePolicy(card.presencePolicy) ?? DEFAULT_PRESENCE_POLICY;
  const intermittent = presencePolicy === 'intermittent';
  const offlineState = card.state === 'waiting-device' || card.state === 'ambiguous';
  const statusBits = presenceStatusBits(t, card);
  const subtitleParts = [baseName];
  if (card.external === true) subtitleParts.push(t('stateExternal'));
  if (offlineState && card.offlineSince !== null && card.offlineSince !== undefined) {
    subtitleParts.push(t('presenceOfflineFor', {
      duration: formatPresenceDuration(card.offlineDurationMs, t),
    }));
  }
  const subtitle = subtitleParts.join(' · ');
  const classes = ['dsl-session'];
  if (card.expanded) classes.push('dsl-expanded');
  if (active) classes.push('dsl-active-session');
  if (card.error !== null) classes.push('dsl-session-error');
  const ports = Array.isArray(portSnapshot.ports) ? portSnapshot.ports : [];
  const portOptions = [];
  for (const port of ports) {
    portOptions.push({ path: port.path, label: `${port.path} · ${port.name || port.path}` });
  }
  if (card.path !== '' && !portOptions.some(option => option.path === card.path)) {
    portOptions.push({ path: card.path, label: card.path });
  }
  const baudRates = BAUD_RATES.includes(card.baudRate)
    ? BAUD_RATES
    : [card.baudRate, ...BAUD_RATES];
  const update = patch => logModel.updateSessionDraft(card.cardId, patch);
  const errorInfo = card.error === null ? null : connectionErrorInfo(t, card.error.code);
  let connectLabel = t('connect');
  let connectClass = 'dsl-btn';
  if (sessionCard) {
    if (connecting) connectLabel = t('connecting');
    else if (disconnecting) connectLabel = t(card.streamFrozen === true ? 'disconnectingFrozen' : 'disconnecting');
    else if (card.state === 'disconnected' || card.state === 'error') connectLabel = t('connect');
    else connectLabel = t('disconnect');
    if (card.state === 'disconnected' || card.state === 'error') {
      connectClass = 'dsl-btn dsl-primary';
    }
  } else if (connecting) {
    connectLabel = t('connecting');
  }
  const connectDisabled = connecting || disconnecting;
  const stableIdText = typeof card.stableId === 'string' ? card.stableId : '';
  const presencePolicyNode = h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-presence` }, t('presencePolicy')),
    sessionCard
      ? h('code', { id: `${idBase}-presence`, 'data-dsl-presence-policy': card.cardId }, t(
        intermittent ? 'presenceIntermittent' : 'presenceStrict',
      ))
      : h('select', {
        id: `${idBase}-presence`,
        className: 'dsl-select',
        value: presencePolicy,
        disabled: connecting,
        'data-dsl-presence-policy': card.cardId,
        onChange: event => update({ presencePolicy: event.target.value }),
      },
        h('option', { value: 'strict' }, t('presenceStrict')),
        h('option', { value: 'intermittent' }, t('presenceIntermittent')),
      ),
  );
  const presenceStableIdNode = !intermittent ? null : h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-stable-id` }, t('presenceStableId')),
    stableIdText !== ''
      ? h('code', {
        id: `${idBase}-stable-id`,
        'data-dsl-stable-id': card.cardId,
        title: stableIdText,
      }, stableIdText)
      : sessionCard
        ? h('code', { id: `${idBase}-stable-id`, 'data-dsl-stable-id': card.cardId }, t('notAvailable'))
        : h('input', {
          id: `${idBase}-stable-id`,
          className: 'dsl-input',
          type: 'text',
          value: stableIdText,
          placeholder: t('presenceStableIdPlaceholder'),
          disabled: connecting,
          'data-dsl-stable-id-input': card.cardId,
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => update({ stableId: event.target.value }),
        }),
  );
  const presenceAbsenceNode = !intermittent || sessionCard ? null : h('div', { className: 'dsl-field' },
    h('label', { htmlFor: `${idBase}-absence` }, t('presenceAbsenceTimeout')),
    h('select', {
      id: `${idBase}-absence`,
      className: 'dsl-select',
      value: Number.isInteger(card.absenceTimeoutMs) ? card.absenceTimeoutMs : 0,
      disabled: connecting,
      'data-dsl-absence-timeout': card.cardId,
      onChange: event => update({ absenceTimeoutMs: Number(event.target.value) }),
    }, ABSENCE_TIMEOUT_CHOICES_MS.map(ms => h('option', { value: ms, key: ms },
      ms === 0 ? t('presenceAbsenceInfinite') : t('presenceAbsenceMinutes', { minutes: ms / 60000 })))),
  );
  const presenceStatusNode = !sessionCard ? null : (() => {
    if (offlineState) {
      return h('div', {
        className: `dsl-presence-summary${card.state === 'ambiguous' ? ' dsl-presence-ambiguous' : ' dsl-presence-offline'}`,
        role: 'status',
        'data-dsl-presence-status': card.cardId,
      },
        h('b', null, card.state === 'ambiguous' ? t('stateAmbiguous') : t('stateWaitingDevice')),
        statusBits.map((bit, index) => h('span', { className: 'dsl-presence-bit', key: index }, bit)),
        card.state === 'ambiguous'
          ? h('button', {
            type: 'button',
            className: 'dsl-btn dsl-small',
            'data-dsl-action': 'refresh-ports',
            'data-dsl-session-card': card.cardId,
            onClick: () => { void logModel.refreshPorts(); },
          }, RefreshGlyph({ size: 13 }), ' ', t('refreshPorts'))
          : null,
      );
    }
    if (card.state === 'reconnecting') {
      return h('div', {
        className: 'dsl-presence-summary dsl-presence-reconnecting',
        role: 'status',
        'data-dsl-presence-status': card.cardId,
      },
        h('b', null, t('presenceReconnecting')),
        statusBits.map((bit, index) => h('span', { className: 'dsl-presence-bit', key: index }, bit)),
      );
    }
    if (card.state === 'connected' && card.restoredAt !== null && card.restoredAt !== undefined) {
      const restoredText = card.restoredFromPath !== '' && card.restoredFromPath !== card.path
        ? t('presenceRestoredPath', { from: card.restoredFromPath, to: card.path })
        : t('presenceRestoredPlain');
      return h('div', {
        className: 'dsl-presence-summary dsl-presence-restored',
        role: 'status',
        'data-dsl-presence-status': card.cardId,
      },
        h('b', null, t('stateRestored')),
        h('span', { className: 'dsl-presence-sub' }, restoredText),
      );
    }
    return null;
  })();
  return h('div', {
    className: classes.join(' '),
    key: card.cardId,
    'data-dsl-card': card.cardId,
    'data-dsl-port': card.path,
    'data-dsl-origin': card.origin ?? 'unknown',
    'data-dsl-dsh-session-id': card.dshSessionId || undefined,
    'data-dsl-session-id': card.sessionId ?? card.cardId,
    'data-dsl-connected': sessionCard ? 'true' : 'false',
    'data-dsl-presence': card.state === 'waiting-device' || card.state === 'ambiguous'
      ? card.state
      : (card.restoredAt !== null && card.restoredAt !== undefined ? 'restored' : undefined),
  },
    h('button', {
      type: 'button',
      className: 'dsl-session-summary',
      'aria-expanded': card.expanded ? 'true' : 'false',
      'aria-controls': `${idBase}-body`,
      'data-dsl-action': 'toggle-session',
      'data-dsl-session-card': card.cardId,
      onClick: () => {
        if (reorderClickSuppressed) return;
        logModel.toggleSession(card.cardId);
      },
    },
      canDrag ? h('span', {
        className: 'dsl-drag-handle',
        title: t('dragHandle'),
        'aria-label': t('dragHandle'),
        'data-dsl-drag-handle': 'true',
        onMouseDown: event => {
          event.preventDefault();
          event.stopPropagation();
          beginReorderDrag(event, card.sessionId ?? card.cardId, logModel);
        },
        onClick: event => event.stopPropagation(),
      }, '⠿') : null,
      h('span', {
        className: `dsl-dot ${dotClassForState(card.state)}`,
        title: stateLabel,
        'aria-label': stateLabel,
      }),
      h('span', { className: 'dsl-session-main' },
        h('b', null, card.path || t('sessionNameFallback')),
        h('span', null, subtitle),
      ),
      h('span', { className: 'dsl-session-aside' },
        h('span', {
          className: `dsl-origin-badge dsl-origin-${card.origin ?? 'unknown'}`,
          title: originTitle(t, card.origin, card.dshSessionId),
        }, originLabel(t, card.origin)),
        card.state === 'connected' ? null : h('span', { className: tagClassForState(card.state) }, stateLabel),
        ChevronGlyph(),
      ),
    ),
    card.expanded ? h('div', {
      className: 'dsl-session-body',
      id: `${idBase}-body`,
    },
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-port` }, t('portLabel')),
        h('div', { className: 'dsl-port-row' },
          h('select', {
            id: `${idBase}-port`,
            className: 'dsl-select',
            value: card.path,
            disabled,
            'aria-label': t('portLabel'),
            onChange: event => update({ path: event.target.value }),
          }, portOptions.map(option =>
            h('option', { value: option.path, key: option.path }, option.label))),
          h('button', {
            type: 'button',
            className: 'dsl-icon-btn',
            title: t('refreshShort', { name: card.path }),
            'aria-label': t('refreshPorts'),
            onClick: () => { void logModel.refreshPorts(); },
          }, RefreshGlyph({ size: 14 })),
        ),
      ),
      presenceStatusNode,
      presencePolicyNode,
      presenceStableIdNode,
      presenceAbsenceNode,
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-baud` }, t('baudRate')),
        h('select', {
          id: `${idBase}-baud`,
          className: 'dsl-select',
          value: card.baudRate,
          disabled,
          onChange: event => update({ baudRate: Number(event.target.value) }),
        }, baudRates.map(rate =>
          h('option', { value: rate, key: rate }, String(rate)))),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-data` }, t('dataBits')),
        h('select', {
          id: `${idBase}-data`,
          className: 'dsl-select',
          value: card.dataBits,
          disabled,
          onChange: event => update({ dataBits: Number(event.target.value) }),
        }, [8, 7, 6, 5].map(bits =>
          h('option', { value: bits, key: bits }, String(bits)))),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-parity` }, t('parity')),
        h('select', {
          id: `${idBase}-parity`,
          className: 'dsl-select',
          value: card.parity,
          disabled,
          onChange: event => update({ parity: event.target.value }),
        },
          h('option', { value: 'none' }, t('parityNone')),
          h('option', { value: 'even' }, t('parityEven')),
          h('option', { value: 'odd' }, t('parityOdd')),
        ),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-stop` }, t('stopBits')),
        h('select', {
          id: `${idBase}-stop`,
          className: 'dsl-select',
          value: card.stopBits,
          disabled,
          onChange: event => update({ stopBits: Number(event.target.value) }),
        },
          h('option', { value: 1 }, t('stopOne')),
          h('option', { value: 2 }, t('stopTwo')),
        ),
      ),
      h('div', { className: 'dsl-field' },
        h('label', { htmlFor: `${idBase}-flow` }, t('flowControl')),
        h('select', {
          id: `${idBase}-flow`,
          className: 'dsl-select',
          value: card.flow,
          disabled,
          onChange: event => update({ flow: event.target.value }),
        },
          h('option', { value: 'none' }, t('flowNone')),
          h('option', { value: 'rtscts' }, t('flowRtsCts')),
        ),
      ),
      h('div', { className: 'dsl-checks' },
        h('label', { className: 'dsl-check' },
          h('input', {
            type: 'checkbox',
            checked: card.rts === true,
            disabled,
            onChange: event => update({ rts: event.target.checked }),
          }),
          t('rts')),
        h('label', { className: 'dsl-check' },
          h('input', {
            type: 'checkbox',
            checked: card.dtr === true,
            disabled,
            onChange: event => update({ dtr: event.target.checked }),
          }),
          t('dtr')),
        h('label', { className: 'dsl-check' },
          h('input', {
            type: 'checkbox',
            checked: card.autoReconnect === true,
            disabled,
            onChange: event => update({ autoReconnect: event.target.checked }),
          }),
          t('autoReconnect')),
      ),
      errorInfo === null ? null : h('div', { className: 'dsl-error', role: 'alert' },
        h('b', null, errorInfo.title),
        h('span', null, ` ${errorInfo.body}`),
        h('code', null, ` ${card.error.code}${card.error.message ? ` · ${card.error.message}` : ''}`),
        errorInfo.action === 'refresh'
          ? h('button', {
            type: 'button',
            className: 'dsl-btn dsl-small',
            'data-dsl-action': 'refresh-ports',
            'data-dsl-session-card': card.cardId,
            onClick: () => { void logModel.refreshPorts(); },
          }, RefreshGlyph({ size: 13 }), ' ', t('refreshPorts'))
          : null,
      ),
      h('button', {
        type: 'button',
        className: connectClass,
        disabled: connectDisabled,
        'data-dsl-action': 'session-connect',
        'data-dsl-session-card': card.cardId,
        onClick: () => { void logModel.toggleSessionConnection(card.cardId); },
      },
        SendGlyph({ size: 14 }),
        ' ',
        connectLabel,
      ),
    ) : null,
  );
}

function originLabel(t, origin) {
  return origin === 'ai' ? t('originAi') : (origin === 'human' ? t('originHuman') : t('originUnknown'));
}

/** 浮窗详情里的“来源”只写真实的发起方（Agent / Human），来源不明就不占一行。 */
function knownOriginLabel(t, origin) {
  return origin === 'ai' || origin === 'human' ? originLabel(t, origin) : '';
}

function originTitle(t, origin, dshSessionId) {
  const label = origin === 'ai' ? t('originAiTitle') : (origin === 'human' ? t('originHumanTitle') : t('originUnknown'));
  return dshSessionId ? `${label} · DSH ${dshSessionId}` : label;
}

export function deviceTitleForSerial(entry) {
  const path = entry.path || '';
  const name = entry.name || '';
  const stableId = entry.stableId || '';
  if (path !== '') return name !== '' && name !== path ? `${name} · ${path}` : path;
  const vidPid = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(stableId);
  if (vidPid !== null) return `USB ${vidPid[1].toUpperCase()}:${vidPid[2].toUpperCase()}`;
  if (name !== '') return name;
  return stableId || entry.label || '';
}

/**
 * 会话行悬停浮窗（对齐 DSH `HoverCard` + `SessionHoverContent`）。
 * 只读：标题 / 项目路径 / 打开时间 / 状态点行 + 本壳会话详情字段；没有任何按钮、输入框或开关。
 */
export function relativeTimeLabel(t, at, now = Date.now()) {
  const stamp = typeof at === 'number' ? at : (typeof at === 'string' && at !== '' ? Date.parse(at) : NaN);
  if (!Number.isFinite(stamp)) return '';
  const base = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const diff = Math.max(0, base - stamp);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return t('timeNow');
  if (diff < hour) return t('timeAgo', { t: t('timeMinutes', { n: Math.floor(diff / minute) }) });
  if (diff < day) return t('timeAgo', { t: t('timeHours', { n: Math.floor(diff / hour) }) });
  if (diff < 30 * day) return t('timeAgo', { t: t('timeDays', { n: Math.floor(diff / day) }) });
  if (diff < 365 * day) return t('timeAgo', { t: t('timeMonths', { n: Math.floor(diff / (30 * day)) }) });
  return t('timeAgo', { t: t('timeYears', { n: Math.floor(diff / (365 * day)) }) });
}

const HOVER_DOT_BY_STATE = Object.freeze({
  connected: 'done',
  open: 'done',
  connecting: 'warning',
  opening: 'warning',
  reconnecting: 'warning',
  'waiting-device': 'warning',
  ambiguous: 'warning',
  flashing: 'warning',
  resuming: 'warning',
  disconnecting: 'idle',
  closing: 'idle',
  disconnected: 'idle',
  closed: 'idle',
  error: 'error',
});

const HOVER_NODE_STATE_LABEL = Object.freeze({
  open: 'stateConnected',
  opening: 'stateConnecting',
  closing: 'stateDisconnecting',
  error: 'stateError',
  closed: 'stateDisconnected',
});

function hoverStatusRows(t, card, node) {
  const rows = [];
  if (card !== null) {
    const state = textValue(card.state);
    rows.push({
      key: 'state',
      dot: HOVER_DOT_BY_STATE[state] ?? 'idle',
      label: state === '' ? t('stateIdle') : t(tagKeyForState(state)),
    });
    if (card.external === true) rows.push({ key: 'external', dot: 'idle', label: t('stateExternal') });
    return rows;
  }
  const state = node !== null && typeof node === 'object' ? textValue(node.state) : '';
  rows.push({
    key: 'state',
    dot: HOVER_DOT_BY_STATE[state] ?? 'idle',
    label: t(HOVER_NODE_STATE_LABEL[state] ?? 'stateIdle'),
  });
  return rows;
}

function serialParamsLabel(t, card) {
  const parts = [];
  const baud = Number.isFinite(card.baudRate) && card.baudRate > 0 ? String(card.baudRate) : '';
  if (baud !== '') parts.push(baud);
  if (Number.isFinite(card.dataBits) && Number.isFinite(card.stopBits)) {
    const parity = card.parity === 'even' ? 'E' : (card.parity === 'odd' ? 'O' : 'N');
    parts.push(`${card.dataBits}${parity}${card.stopBits}`);
  }
  if (card.flow === 'rtscts') parts.push(t('flowRtsCts'));
  return parts.join(' · ');
}

function hoverDetailRows(t, card) {
  const rows = [];
  const pushRow = (key, label, value) => {
    if (value === undefined || value === null || value === '') return;
    rows.push({ key, label, value });
  };
  if (card.transport === 'ssh') {
    pushRow('host', t('sshHost'), textValue(card.host));
    pushRow('user', t('sshUser'), textValue(card.user));
    pushRow('port', t('sshPort'), card.port === undefined || card.port === null ? '' : String(card.port));
    pushRow('profile', t('sshProfile'), textValue(card.profileId));
    const keyStatus = textValue(card.keyStatus);
    if (keyStatus === 'managed' || keyStatus === 'needs-reauthorization') {
      pushRow('auth', t('sshAuthMode'), t(sshKeyStatusLabelKey(keyStatus)));
    } else {
      pushRow('identity', t('sshIdentityFile'), textValue(card.identityFile) || t('sshNoIdentity'));
    }
    pushRow('source', t('logViewerSource'), knownOriginLabel(t, card.origin));
    return rows;
  }
  pushRow('port', t('portLabel'), textValue(card.path));
  pushRow('serial', t('hoverSerialParams'), serialParamsLabel(t, card));
  const policy = normalizePresencePolicy(card.presencePolicy) ?? DEFAULT_PRESENCE_POLICY;
  pushRow('presence', t('presencePolicy'), t(policy === 'intermittent' ? 'presenceIntermittent' : 'presenceStrict'));
  if (policy === 'intermittent') pushRow('stable', t('presenceStableId'), textValue(card.stableId));
  pushRow('source', t('logViewerSource'), knownOriginLabel(t, card.origin));
  return rows;
}

export function renderSessionHoverContent(t, card, node) {
  const entry = card !== null && typeof card === 'object' ? card : null;
  const info = node !== null && typeof node === 'object' ? node : null;
  const title = (info === null ? '' : textValue(info.displayName))
    || (entry === null ? '' : textValue(entry.label))
    || (info === null ? '' : textValue(info.endpointLabel))
    || t('notAvailable');
  const project = info === null ? '' : textValue(info.project);
  const path = project !== '' && project !== UNCATEGORIZED_PROJECT_KEY ? project : '';
  const time = relativeTimeLabel(t, info === null ? null : info.openedAt);
  const statuses = hoverStatusRows(t, entry, info);
  const details = entry === null ? [] : hoverDetailRows(t, entry);
  const errorInfo = entry !== null && entry.error !== null && entry.error !== undefined
    ? connectionErrorInfo(t, entry.error.code)
    : null;
  const children = [
    h('div', { key: 'title', className: 'sh-hovercard-title' }, title),
  ];
  if (path !== '') children.push(h('div', { key: 'path', className: 'sh-hovercard-path' }, path));
  if (time !== '') children.push(h('div', { key: 'time', className: 'sh-hovercard-time' }, time));
  for (const status of statuses) {
    children.push(h('div', { key: `status-${status.key}`, className: 'sh-hovercard-status' },
      h('span', { className: 'sh-hovercard-dot', 'data-state': status.dot, 'aria-hidden': 'true' }),
      h('span', null, status.label)));
  }
  if (details.length > 0) {
    children.push(h('div', { key: 'details', className: 'sh-hovercard-details' },
      details.map((row) => h('div', {
        key: `detail-${row.key}`,
        className: 'sh-hovercard-detail',
        'data-sh-hovercard-detail': row.key,
      },
        h('span', { className: 'sh-hovercard-detail-label' }, row.label),
        h('span', { className: 'sh-hovercard-detail-value' }, row.value)))));
  }
  if (entry !== null && entry.hostKeyNotice !== null && entry.hostKeyNotice !== undefined) {
    children.push(h('div', { key: 'hostkey', className: 'sh-hovercard-note' }, t('sshHostKeyChanged')));
  }
  if (errorInfo !== null) {
    children.push(h('div', { key: 'error', className: 'sh-hovercard-error', 'data-sh-hovercard-error': 'true' },
      h('span', { className: 'sh-hovercard-error-title' }, errorInfo.title),
      h('span', null, errorInfo.body)));
  }
  return h('div', { className: 'sh-hovercard-content' }, ...children);
}
