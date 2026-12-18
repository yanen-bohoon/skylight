// 首绘观测脚本：由 GPU_CARD_EARLY_SCRIPT 指向，经 Electron debugger 在文档创建前注入。
// 只读页面状态：记录设备状态卡在首绘到稳定之间的 DOM 状态变化、卡片几何、rAF 帧、
// paint / layout-shift / longtask 条目。不修改产品 DOM 文本，不伪造任何状态。
(() => {
  if (window.__cardObs) return;
  const round3 = value => Math.round(value * 1000) / 1000;
  const obs = window.__cardObs = {
    schema: 'skylight-gpu-card-first-paint-obs/1',
    injectedAt: round3(performance.now()),
    timeOrigin: performance.timeOrigin,
    states: [],
    cardMutations: [],
    frames: [],
    paints: [],
    layoutShifts: [],
    longTasks: [],
    readyState: [],
    errors: [],
  };

  const normalizeText = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const cardSnapshot = () => {
    const slot = document.querySelector('[data-sh-device-summary]');
    if (!slot) return null;
    const card = slot.querySelector('[data-sh-device-status]') || slot.firstElementChild;
    if (!card) {
      return { slot: true, card: false, text: normalizeText(slot.textContent), children: slot.children.length };
    }
    const rect = card.getBoundingClientRect();
    return {
      slot: true,
      card: true,
      tag: card.tagName,
      status: card.getAttribute('data-sh-device-status'),
      empty: card.getAttribute('data-sh-device-empty') ?? card.querySelector('[data-sh-device-empty]')?.getAttribute('data-sh-device-empty') ?? null,
      unavailable: card.getAttribute('data-sh-device-unavailable'),
      stale: card.getAttribute('data-sh-device-stale'),
      deviceId: card.getAttribute('data-sh-device-id') ?? null,
      text: normalizeText(card.textContent),
      rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
      offset: [card.offsetWidth, card.offsetHeight],
      client: [card.clientWidth, card.clientHeight],
      children: card.children.length,
      buttons: Array.from(card.querySelectorAll('button')).map(button => normalizeText(button.textContent)),
      html: card.outerHTML.slice(0, 1600),
    };
  };
  const signatureOf = snapshot => {
    if (snapshot === null) return 'none';
    if (snapshot.card === false) return JSON.stringify(['slot-only', snapshot.text, snapshot.children]);
    return JSON.stringify([snapshot.status, snapshot.empty, snapshot.unavailable, snapshot.stale, snapshot.text, snapshot.rect, snapshot.offset, snapshot.children, snapshot.buttons]);
  };
  let lastSignature = 'init';
  let firstCardAt = null;
  const record = (source, detail) => {
    const snapshot = cardSnapshot();
    const signature = signatureOf(snapshot);
    const t = round3(performance.now());
    if (snapshot !== null && snapshot.card === true && firstCardAt === null) firstCardAt = t;
    if (obs.states.length < 2000) {
      obs.states.push({ t, wall: Date.now(), source, detail: detail ?? null, signature, snapshot });
    }
    lastSignature = signature;
  };
  const check = (source, detail) => {
    const snapshot = cardSnapshot();
    const signature = signatureOf(snapshot);
    if (signature !== lastSignature) record(source, detail);
  };

  try {
    const observer = new MutationObserver(list => {
      let cardTouched = false;
      const summary = [];
      for (const mutation of list) {
        const element = mutation.target && mutation.target.nodeType === 1
          ? mutation.target
          : (mutation.target?.parentElement ?? null);
        const inCard = !!(element && element.closest && (element.closest('[data-sh-device-summary]') || element.closest('[data-sh-device-status]')));
        if (inCard) cardTouched = true;
        if (summary.length < 24) {
          const name = element === null
            ? String(mutation.target?.nodeName ?? '')
            : `${element.tagName}${element.id ? `#${element.id}` : ''}${typeof element.className === 'string' && element.className !== '' ? `.${element.className.split(/\s+/)[0]}` : ''}`;
          summary.push({
            type: mutation.type,
            attribute: mutation.attributeName ?? null,
            target: name,
            added: mutation.addedNodes?.length ?? 0,
            removed: mutation.removedNodes?.length ?? 0,
          });
        }
      }
      const t = round3(performance.now());
      if (cardTouched && obs.cardMutations.length < 2000) {
        obs.cardMutations.push({ t, wall: Date.now(), count: list.length, summary });
      }
      check(cardTouched ? 'mutation-card' : 'mutation', cardTouched ? summary.slice(0, 4) : null);
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch (error) {
    obs.errors.push(`mutation-observer: ${String(error)}`);
  }

  const raf = () => {
    try {
      check('raf', null);
      if (obs.frames.length < 6000) {
        const snapshot = cardSnapshot();
        obs.frames.push({
          t: round3(performance.now()),
          sig: snapshot === null ? null : (snapshot.card === false ? 'slot-only' : [snapshot.status, snapshot.rect, snapshot.text.slice(0, 80)]),
        });
      }
      if (performance.now() < 15000) requestAnimationFrame(raf);
    } catch (error) {
      obs.errors.push(`raf: ${String(error)}`);
    }
  };
  requestAnimationFrame(raf);

  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) obs.paints.push({ t: round3(entry.startTime), name: entry.name, duration: round3(entry.duration) });
    }).observe({ type: 'paint', buffered: true });
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        obs.layoutShifts.push({
          t: round3(entry.startTime),
          value: round3(entry.value),
          hadRecentInput: entry.hadRecentInput,
          sources: (entry.sources ?? []).map(source => ({
            node: source.node ? `${source.node.tagName ?? source.node.nodeName ?? ''}` : null,
            previousRect: source.previousRect ?? null,
            currentRect: source.currentRect ?? null,
          })),
        });
      }
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) obs.longTasks.push({ t: round3(entry.startTime), duration: round3(entry.duration) });
    }).observe({ type: 'longtask', buffered: true });
  } catch (error) {
    obs.errors.push(`performance-observer: ${String(error)}`);
  }
  document.addEventListener('DOMContentLoaded', () => obs.readyState.push({ t: round3(performance.now()), state: 'DOMContentLoaded' }));
  window.addEventListener('load', () => obs.readyState.push({ t: round3(performance.now()), state: 'load' }));
})();
