// Windows CreateProcess limits the argument list. Split only check-attr path arguments.
import { registerHooks } from 'node:module';
const test = new URL('../../../test/encoding.test.mjs', import.meta.url);
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== test.href) return result;
    const source = String(result.source).replace('function effectiveAttributes(patterns, paths) {',
      `function effectiveAttributes(patterns, paths) {
        if (paths.length > 80) {
          const all = new Map();
          for (let i = 0; i < paths.length; i += 80) {
            for (const [file, attrs] of effectiveAttributes(patterns, paths.slice(i, i + 80))) all.set(file, attrs);
          }
          return all;
        }`);
    return { ...result, source };
  },
});
await import(test.href);
