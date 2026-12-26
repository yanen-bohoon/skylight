import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { REQUIRED_FILES } from './required-files.mjs';

/** 检查 root 下每个受保护文件存在且非空；返回缺失/空的相对路径列表。 */
export function checkRequiredFiles({ root = process.cwd(), files = REQUIRED_FILES } = {}) {
  const base = path.resolve(root);
  const missing = [];
  for (const relative of files) {
    let present = false;
    try {
      const stat = statSync(path.resolve(base, relative));
      present = stat.isFile() && stat.size > 0;
    } catch {
      present = false;
    }
    if (!present) missing.push(relative);
  }
  return { ok: missing.length === 0, missing };
}

const invokedDirectly = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const root = process.argv[2] ?? process.cwd();
  const result = checkRequiredFiles({ root });
  if (!result.ok) {
    for (const relative of result.missing) {
      console.error(`::error::required regression file missing or empty: ${relative}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`verified ${REQUIRED_FILES.length} required regression files`);
  }
}
