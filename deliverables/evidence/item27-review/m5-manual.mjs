import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
const file = 'client-src/ui/sheets.js';
const original = fs.readFileSync(file, 'utf8');
fs.writeFileSync(file, original.replace("'data-dsl-prune': 'failed',", "'data-dsl-prune': 'done',"), 'utf8');
fs.writeFileSync('C:\\Users\\Administrator\\AppData\\Local\\Temp\\dsh-SeRRNO\\item27-review-evidence\\run1.bat', `@echo off\r\n"${process.execPath}" scripts/build-client.mjs > "C:\\Users\\Administrator\\AppData\\Local\\Temp\\dsh-SeRRNO\\item27-review-evidence\\r1.log" 2>&1\r\n"${process.execPath}" --test --test-isolation=none test/log-viewer-ui.test.mjs >> "C:\\Users\\Administrator\\AppData\\Local\\Temp\\dsh-SeRRNO\\item27-review-evidence\\r1.log" 2>&1\r\n`, 'utf8');
spawnSync('cmd.exe', ['/c', 'C:\\Users\\Administrator\\AppData\\Local\\Temp\\dsh-SeRRNO\\item27-review-evidence\\run1.bat'], { cwd: process.cwd(), stdio: 'ignore' });
fs.writeFileSync(file, original, 'utf8');
spawnSync('cmd.exe', ['/c', `"${process.execPath}" scripts/build-client.mjs`], { cwd: process.cwd(), stdio: 'ignore' });
console.log('restored');
