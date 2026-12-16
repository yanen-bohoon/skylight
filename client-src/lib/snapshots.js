// Empty snapshot used as the initial state of Client models.
import { EMPTY_LINES, SETTINGS_DEFAULTS } from './settings-constants.js';
import { SSH_LOGIN_DRAFT } from './model-constants.js';
import { createEmptySessionView } from '../model/session-view.js';

export const EMPTY_SNAPSHOT = Object.freeze({
      status: 'idle',
      ports: Object.freeze([]),
      error: null,
      selectedStableId: null,
      lastUpdated: null,
    });

export const EMPTY_GUARD = Object.freeze({
  enabled: Object.freeze({ A: true, B: false, C: false, custom: false }),
  custom: Object.freeze([]),
  counts: Object.freeze({}),
  rules: Object.freeze([]),
});

export const EMPTY_SERIAL_SNAPSHOT = Object.freeze({
      // 会话字段只有一份来源：空视图。这里不再手抄字段清单。
      ...createEmptySessionView(),
      session: null,
      selectedPort: null,
      settings: SETTINGS_DEFAULTS,
      settingsDraft: SETTINGS_DEFAULTS,
      settingsStatus: Object.freeze({ type: 'idle', message: '' }),
      settingsError: '',
      settingsLoadErrors: EMPTY_LINES,
      maxBytes: SETTINGS_DEFAULTS.maxBytes,
      // 新建会话卡的项目候选（不含“不分组”，那一条由界面固定给出）。
      newSessionProjects: Object.freeze([]),
      // 壳里“点会话行打开详细参数”的那张卡；空模型没有。
      detailsSessionId: null,
      sshFormOpen: false,
      sshForm: SSH_LOGIN_DRAFT,
      sshStatus: 'idle',
      sshError: null,
      sshAvailable: null,
      guard: EMPTY_GUARD,
      guardClass: null,
    });
