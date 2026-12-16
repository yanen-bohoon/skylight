import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive } from './host/log-archive.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-defaults-'));
const a = new SerialLogArchive({ directory: dir });
console.log(JSON.stringify(a.settings));
console.log('compressOnClose default =', a.compressOnClose);
