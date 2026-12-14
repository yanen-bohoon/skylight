// Dark/light detection for the Client half (CONTEXT.md: 主题判定).

/**
 * True when the DSH shell is rendering dark.
 *
 * Four signals, checked in order: the explicit shell theme written by the
 * desktop shell's boot script (0041), the explicit body attribute, the OS
 * preference, then the resolved CSS `color-scheme`. All of them matter — the
 * shell has used each — so every caller reads this one function instead of
 * inlining its own subset.
 *
 * The explicit shell theme comes first so a manual light choice on a dark OS
 * (or a manual dark choice on a light OS) wins over the system preference. DSH
 * mode never writes `data-sh-theme`, so its behaviour is unchanged.
 */
export function isDshDarkTheme() {
  try {
    if (typeof document === 'undefined') return false;
    const root = typeof document.documentElement !== 'undefined' ? document.documentElement : null;
    const explicit = root !== null && typeof root.getAttribute === 'function'
      ? root.getAttribute('data-sh-theme')
      : null;
    if (explicit === 'dark') return true;
    if (explicit === 'light') return false;
    const body = typeof document.querySelector === 'function' ? document.querySelector('body') : null;
    if (body?.hasAttribute?.('data-ds-dark-theme') === true) return true;
    if (typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return true;
    }
    return root !== null
      && typeof getComputedStyle === 'function'
      && getComputedStyle(root).colorScheme === 'dark';
  } catch {
    return false;
  }
}
