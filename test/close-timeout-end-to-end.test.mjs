import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SerialLogService } from '../host/serial-service.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { actionHarness } from './action-harness.mjs';
import {
  boot,
  byClass,
  findAll,
  flattenText,
  makeRouter,
  prepare,
  renderPanel,
} from './client-harness.mjs';

/**
 * 端到端：真 `SerialLogService` + 真 `SerialSession` + 真传输层（只有 OS 句柄是假的）
 * → 真动作面 → 真 `client.js` 面板。验收只认这里渲染出来的东西。
 *
 * 评审看到的是：真路径上标题/正文根本没被用上（节点按 recovery 取文案），
 * 英文界面还会把 Host 的中文 message 贴出来。这两件事都在这个文件里钉住。
 */

const CJK = /[\u3400-\u9fff]/;

function hangingPort() {
  const port = new EventEmitter();
  Object.assign(port, {
    isOpen: true,
    open(callback) { callback(null); },
    set(_options, callback) { callback(null); },
    flush(callback) { callback(null); },
    // 驱动拿到 CloseHandle 却永不回调：句柄没交还。
    close() {},
    destroy() {},
  });
  return port;
}

function createHost(transportFactory) {
  const service = new SerialLogService({ transportFactory });
  // 面板的模型方言（`serialLog/session/*`）在壳里由 `host-service-map` 翻译成冻结动作；
  // 这里用最小映射保持同一形状，宿主侧走真 dispatcher。会话开在默认项目（旧扁平 RPC
  // 的默认作用域），所以模型也要拿到项目令牌，`session/list` 才会报回同一个 projectKey。
  const harness = actionHarness({ services: { sessions: service } });
  const token = harness.tokenForProject('uncategorized');
  const call = (action, params) => harness.call(action, params, { token });
  return { service, call };
}

function hostRouterOf(call) {
  return makeRouter({
    'serialLog/session/list': () => call('sessions.list', {}),
    'serialLog/session/close': payload => call('sessions.close', payload),
  });
}

/** 客户端与真实 Host 的动作面对上，然后打开一个会话（Host 侧）。 */
async function bootWithHost(transportFactory) {
  const host = createHost(transportFactory);
  const router = hostRouterOf(host.call);
  const booted = await prepare(boot({ router }));
  const session = await host.service.open({ path: 'COM18', baudRate: 115200, channel: 'panel' });
  await booted.logModel.refreshSessions();
  // Host 的 state 帧也要说得出原因：面板可能先看到帧、后看到 RPC 结果。
  const frames = [];
  session.subscribe(frame => frames.push(frame));
  return { ...host, booted, frames, sessionId: session.getInfo().id };
}

function closeFailedNotice(booted, locale) {
  const tree = renderPanel(booted, locale).tree;
  const [notice] = byClass(tree, 'dsl-presence-close-failed');
  assert.ok(notice, `${locale} 面板必须画出「断开失败」`);
  return { tree, notice, text: flattenText(notice) };
}

function retryButtonOf(notice) {
  const [button] = findAll(notice, node => node.type === 'button'
    && node.props?.['data-dsl-action'] === 'retry-close');
  return button;
}

const closeCallsOf = booted => booted.calls.filter(call => call.endpoint === 'serialLog/session/close');

// ---------------------------------------------------------------- 驱动握着句柄

async function bootDriverClose() {
  return bootWithHost(options => new SerialPortTransport({
    ...options,
    portFactory: hangingPort,
    nativePurge: () => false,
    closeTimeoutMs: 30,
  }));
}

test('E2E 驱动握句柄 zh：面板标题/正文/重试都按 code 来，点了真重发关闭', async (t) => {
  const { booted, service, frames, sessionId } = await bootDriverClose();
  t.after(() => { void service.dispose(); booted.logModel.dispose(); });

  const result = await booted.logModel.closeSession(sessionId);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/close-timeout');
  assert.ok(frames.some(frame => frame.type === 'state' && frame.code === 'session/close-timeout'),
    'Host 的 state 帧必须带 code，不然面板只能拿英文 message 猜');

  const zh = closeFailedNotice(booted, 'zh');
  t.diagnostic('zh 驱动握句柄渲染：' + zh.text);
  assert.equal(zh.notice.props['data-dsl-close-failure-code'], 'session/close-timeout');
  assert.match(zh.text, /串口关闭超时/);
  assert.match(zh.text, /驱动仍握有串口句柄/);
  assert.match(zh.text, /重试/);
  assert.doesNotMatch(zh.text, /断开失败，已恢复刷新/);

  const before = closeCallsOf(booted).length;
  retryButtonOf(zh.notice).props.onClick();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(closeCallsOf(booted).length, before + 1, '重试必须真发起关闭请求');
});

test('E2E 驱动握句柄 en：标题/正文是英文，重试可用，整块面板没有中文', async (t) => {
  const { booted, service, frames, sessionId } = await bootDriverClose();
  t.after(() => { void service.dispose(); booted.logModel.dispose(); });

  await booted.logModel.closeSession(sessionId);
  const en = closeFailedNotice(booted, 'en');
  t.diagnostic('en 驱动握句柄渲染：' + en.text);

  assert.ok(frames.some(frame => frame.type === 'state' && frame.code === 'session/close-timeout'),
    'Host 的 state 帧必须带 code');
  assert.match(en.text, /Serial port close timed out/);
  assert.match(en.text, /The driver still holds the serial handle/);
  assert.match(en.text, /Retry/);
  assert.doesNotMatch(en.text, CJK, '英文面板里不许出现中文 message');
  assert.ok(retryButtonOf(en.notice), '真实路径必须有重试按钮');
});

