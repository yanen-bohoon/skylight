import fs from 'node:fs';
const src = fs.readFileSync('client-src/ui/sheets.js', 'utf8');
const a = src.split("'data-dsl-prune': 'failed',").length - 1;
const b = src.split("'data-dsl-prune': 'done',").length - 1;
console.log('failed 出现', a, '次；done 出现', b, '次');
