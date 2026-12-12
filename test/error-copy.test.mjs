import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTION_ERROR_INFO, DEFAULT_CONNECTION_ERROR } from '../client-src/lib/error-copy.js';
import { en, zh } from '../client-src/lib/i18n.js';
import { connectionErrorInfo } from '../client-src/ui/log-view.js';
import { ERROR_CODE_FAMILIES, serviceErrorCode } from '../host/operation-result.js';

const translate = (key) => (typeof zh[key] === 'string' ? zh[key] : key);
const panelOf = (code) => connectionErrorInfo(translate, code);
// 面板对一个没单列文案的码长什么样：通用标题 + 通用正文后接「码 · 原始消息」（cards.js / terminal-view.js）。
const unknownHostBody = (code, message = 'boom') => {
  const panel = panelOf(code);
  return `${panel.title} | ${panel.body} ${code}${message ? ` · ${message}` : ''}`;
};

// §4.6：补前缀后人类可见的六个码，必须同提交带面板文案。
const NEW_COPY = [
  'logs/drain-timeout',
  'logs/delete-failed',
  'logs/read',
  'logs/sessions',
  'host/shutting-down',
  'host/unauthorized',
];

// §4.6 的 9 个新 host/* 码；其余 7 个走通用 code · message 展示，不单列文案。
const HOST_CODES = [
  'host/not-running',
  'host/start-failed',
  'host/start-timeout',
  'host/already-running',
  'host/shutting-down',
  'host/human-only',
  'host/unauthorized',
  'host/shell-failed',
  'host/protocol-mismatch',
];

test('error-copy: the six new codes carry title/body/action, all non-empty', () => {
  for (const code of NEW_COPY) {
    assert.ok(Object.prototype.hasOwnProperty.call(CONNECTION_ERROR_INFO, code), `${code} 必须在错误表里`);
    const entry = CONNECTION_ERROR_INFO[code];
    for (const field of ['title', 'body', 'action']) {
      assert.equal(typeof entry[field], 'string', `${code}.${field} 必须是字符串`);
      assert.notEqual(entry[field].trim(), '', `${code}.${field} 不许为空`);
    }
  }
});

test('error-copy: every new key resolves in both languages', () => {
  for (const code of NEW_COPY) {
    const entry = CONNECTION_ERROR_INFO[code];
    for (const [name, table] of [['zh', zh], ['en', en]]) {
      assert.equal(typeof table[entry.title], 'string', `${code} ${name} title`);
      assert.equal(typeof table[entry.body], 'string', `${code} ${name} body`);
    }
    assert.notEqual(zh[entry.title], en[entry.title], `${code} 的中英文不许同一句`);
  }
});

test('error-copy: the six codes render as themselves, not the generic banner', () => {
  for (const code of NEW_COPY) {
    const panel = panelOf(code);
    assert.notEqual(panel.title, translate(DEFAULT_CONNECTION_ERROR.title), `${code} 落到通用标题`);
    assert.notEqual(panel.body, translate(DEFAULT_CONNECTION_ERROR.body), `${code} 落到通用正文`);
  }
  // 六码互不共用标题，否则面板上分不出是哪一步失败。
  const titles = NEW_COPY.map(code => panelOf(code).title);
  assert.equal(new Set(titles).size, NEW_COPY.length);
});

test('error-copy: the nine host/* codes never fall onto the unknown-error banner', () => {
  // 没有单列文案的 host/* 码，面板走通用标题 +「码 · 原始消息」——原码不许丢。
  for (const code of HOST_CODES) {
    if (Object.prototype.hasOwnProperty.call(CONNECTION_ERROR_INFO, code)) {
      const panel = panelOf(code);
      assert.notEqual(panel.body, translate(DEFAULT_CONNECTION_ERROR.body), `${code} 落到通用正文`);
      continue;
    }
    assert.equal(serviceErrorCode({ code }, 'connectionFailed'), code, `${code} 被降级`);
    const body = unknownHostBody(code);
    assert.match(body, new RegExp(code.replace(/\//g, '\\/')), `${code} 的码必须原样展示`);
    assert.doesNotMatch(body, /未知错误/, `${code} 落到「未知错误」横幅`);
  }
});

test('error-copy: host codes belong to the host family', () => {
  for (const code of HOST_CODES) {
    assert.equal(ERROR_CODE_FAMILIES.host.some(prefix => code.startsWith(prefix)), true, code);
  }
});
