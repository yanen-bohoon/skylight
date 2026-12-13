import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_LIST, ACTION_NAMES } from '../host/protocol.js';
import { ACTION_PARAMS, createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';

/**
 * §8.3 退役：两个 `main` 端点不映射进动作面。
 *
 * `session/current`（壳用 `sessions.list` 的 `active` 字段就够）与 `ssh/terminal/active`
 * （只服务"agent 省略 sessionId 时附着人工当前终端"，而 MCP 9 工具必带 sessionId）。
 * 它们曾经是 RPC 路由；动作面把它们收掉之后，谁把它们"顺手"接回来都是第 40 个动作。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RETIRED = Object.freeze(['session/current', 'ssh/terminal/active']);

/** 43 字符 base64url 的假 root token。 */
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 5) & 0xff)).toString('base64url');

test('retired: session/current and ssh/terminal/active do not exist in the registry', async () => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: {} });

  for (const retired of RETIRED) {
    assert.ok(!ACTION_LIST.includes(retired), `${retired} 不许出现在 protocol.js 的动作表里`);
    assert.ok(!JSON.stringify(ACTION_NAMES).includes(retired), `${retired} 不许出现在任何一族的常量里`);
    assert.equal(dispatcher.actions().includes(retired), false, `${retired} 不许登记在动作表里`);
    assert.equal(Object.hasOwn(ACTION_PARAMS, retired), false, `${retired} 连参数表都不许有`);

    // 直接请求它：是"39 个之外的请求"（host/internal 兜底失败），绝不返回任何数据。
    const body = { action: retired, params: { sessionId: 's1' }, client: { kind: 'shell' } };
    const result = await dispatcher.dispatch(body, { token: ROOT_TOKEN });
    assert.equal(result.ok, false, `${retired} 绝不假装成功`);
    assert.equal(result.value, undefined, `${retired} 不许带任何返回值`);
  }
});

test('retired: no source file declares the retired endpoints as actions again', () => {
  // 逐文件扫：这两个名字作为"动作"只可能出现在解释里（注释），不许回到代码。
  const files = ['host/actions.js', 'host/host-server.js', 'host/protocol.js'];
  for (const relative of files) {
    const source = readFileSync(path.join(ROOT, relative), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const retired of RETIRED) {
      assert.equal(source.includes(retired), false, `${relative} 不许再出现 ${retired}`);
    }
  }
});
