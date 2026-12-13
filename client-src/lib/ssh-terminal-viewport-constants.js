// Shared ssh terminal geometry/search constants.

export const SSH_TERMINAL_FIT_MIN_WIDTH = 40;
export const SSH_TERMINAL_FIT_MIN_HEIGHT = 32;
export const SSH_TERMINAL_FIT_DELAY_MS = 16;
export const SSH_TERMINAL_SEARCH_DECORATIONS = Object.freeze({
  matchBackground: '#7a6a2a',
  matchBorder: '#b8a04a',
  matchOverviewRuler: '#b8a04a',
  activeMatchBackground: '#d69e2e',
  activeMatchBorder: '#f6c453',
  activeMatchColorOverviewRuler: '#f6c453',
});

// Vendored xterm.js assets. In DSH the Host serves them at `/serialLog/vendor/*`
// (`host/xterm-assets.js`); the standalone shell has no HTTP origin, so it ships
// a same-origin copy under `shell/vendor/xterm/` and injects that base through
// the shell seam (`window.ioWorkbench.assets.vendorBase`). Plugin paths must not
// change — U36.

export const XTERM_VENDOR_BASE = '/serialLog/vendor';

/**
 * The base every xterm asset path is derived from.
 *
 * Shell: the preload kernel injects `assets.vendorBase` as a document-relative
 * path (`./vendor/xterm`). It is turned into an **absolute** URL here because
 * the same string feeds two resolvers: dynamic `import()` resolves against the
 * script that calls it (`client.js` at the repo root), while the stylesheet
 * `link` element resolves against the document (`shell/window.html`). Absolutes
 * make both agree without a second base. Plugin/DSH: no injection, the Host's
 * exact route stays the default and is used verbatim.
 */
export function xtermVendorBase() {
  const shellWire = typeof window !== 'undefined' && window.ioWorkbench !== null && typeof window.ioWorkbench === 'object'
    ? window.ioWorkbench
    : null;
  const injected = shellWire !== null && shellWire.assets !== null && typeof shellWire.assets === 'object'
    ? shellWire.assets.vendorBase
    : '';
  const base = typeof injected === 'string' ? injected.trim() : '';
  if (base === '') return XTERM_VENDOR_BASE;
  if (typeof document === 'undefined' || typeof document.baseURI !== 'string' || document.baseURI === '') return base;
  try {
    return new URL(base, document.baseURI).href.replace(/\/+$/u, '');
  } catch {
    return base;
  }
}

/** One asset path from the same base (the stylesheet link and every `import()` read this). */
export function xtermAssetPath(fileName) {
  const file = typeof fileName === 'string' ? fileName.replace(/^\/+/u, '') : '';
  return `${xtermVendorBase()}/${file}`;
}

// Plugin defaults (the Host's exact routes); kept as constants so the frozen
// plugin path stays visible and greppable.
export const XTERM_MODULE_PATH = `${XTERM_VENDOR_BASE}/xterm.mjs`;
export const XTERM_FIT_MODULE_PATH = `${XTERM_VENDOR_BASE}/addon-fit.mjs`;
export const XTERM_SEARCH_MODULE_PATH = `${XTERM_VENDOR_BASE}/addon-search.mjs`;
export const XTERM_STYLESHEET_PATH = `${XTERM_VENDOR_BASE}/xterm.css`;
