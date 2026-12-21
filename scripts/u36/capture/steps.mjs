/**
 * 驱动步骤：在真窗口里做真人会做的事。
 *
 * 每个步骤只碰 DOM（点、敲、等）或换一份主机回答——**不复制 UI 逻辑**：状态怎么变、
 * 画成什么样，都由壳自己的组件决定。等待一律等"这个选择器出现了"，不靠固定 sleep 猜。
 */

const STEP_TIMEOUT_MS = 8_000;

const quote = (value) => JSON.stringify(value);

/** 一个步骤 → 一段在驱动页里跑的代码。 */
export function stepScript(step) {
  switch (step.kind) {
    case 'wait':
      return `new Promise((resolve) => setTimeout(() => resolve({ ok: true }), ${step.ms}))`;
    case 'click':
      return `(() => {
        const node = document.querySelector(${quote(step.selector)});
        if (node === null) return { ok: false, reason: 'missing ${step.selector}' };
        node.scrollIntoView({ block: 'nearest' });
        node.click();
        return { ok: true };
      })()`;
    case 'hover':
      return `(() => {
        const node = document.querySelector(${quote(step.selector)});
        if (node === null) return { ok: false, reason: 'missing ${step.selector}' };
        for (const type of ['pointerover', 'mouseover', 'mouseenter']) {
          node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
        }
        return { ok: true };
      })()`;
    case 'type':
      return `(() => {
        const node = document.querySelector(${quote(step.selector)});
        if (node === null) return { ok: false, reason: 'missing ${step.selector}' };
        const proto = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(node, ${quote(step.value)});
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      })()`;
    case 'change':
      return `(() => {
        const node = document.querySelector(${quote(step.selector)});
        if (node === null) return { ok: false, reason: 'missing ${step.selector}' };
        const proto = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(node, ${quote(step.value)});
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      })()`;
    case 'press':
      return `(() => {
        const node = document.querySelector(${quote(step.selector)});
        if (node === null) return { ok: false, reason: 'missing ${step.selector}' };
        const options = { key: ${quote(step.key)}, bubbles: true, cancelable: true };
        node.dispatchEvent(new KeyboardEvent('keydown', options));
        node.dispatchEvent(new KeyboardEvent('keyup', options));
        return { ok: true };
      })()`;
    case 'until':
      return `new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          const found = document.querySelector(${quote(step.selector)});
          if (found !== null) { resolve({ ok: true, waited: Date.now() - started }); return; }
          if (Date.now() - started > ${step.timeoutMs ?? STEP_TIMEOUT_MS}) {
            resolve({ ok: false, reason: 'timeout ${step.selector}' });
            return;
          }
          setTimeout(tick, 50);
        };
        tick();
      })`;
    case 'eval':
      return `(() => (${step.code}))()`;
    case 'seed':
      return `(() => {
        localStorage.setItem(${quote(step.key)}, ${quote(JSON.stringify(step.value))});
        return { ok: true };
      })()`;
    default:
      return `({ ok: false, reason: 'unknown step ${String(step.kind)}' })`;
  }
}

/**
 * 跑完一串步骤。返回每一步的结果；任一步失败就停（截图记录里写清卡在哪）。
 *
 * `hostStep` 处理 `hostEvent`：主机侧的事件只能在主进程投递，渲染层没有伪造它的能力
 * （与真人无关的那一帧，典型是"主机报了 error"这一条系统事实）。
 */
export async function runSteps(run, steps, log = () => {}, hostStep = null) {
  const results = [];
  for (const step of steps) {
    // 只推进主进程内的剧本夹具，不向窗口派发事件或请求。
    if (step.kind === 'fixture') {
      await step.run();
      results.push({ step: step.kind, phase: step.phase });
      continue;
    }
    if ((step.kind === 'hostEvent' || step.kind === 'hostCalls') && typeof hostStep === 'function') {
      const outcome = await hostStep(step);
      results.push({ step: step.kind, type: step.event, ...(outcome ?? {}) });
      if (outcome !== null && typeof outcome === 'object' && outcome.ok === false) return { ok: false, step, results };
      continue;
    }
    const outcome = await run(stepScript(step));
    const row = { step: step.kind, selector: step.selector, ...(outcome ?? {}) };
    results.push(row);
    log(`  · ${step.kind}${step.selector === undefined ? '' : ` ${step.selector}`} → ${JSON.stringify(row)}`);
    if (outcome !== null && typeof outcome === 'object' && outcome.ok === false) return { ok: false, step, results };
  }
  return { ok: true, results };
}
