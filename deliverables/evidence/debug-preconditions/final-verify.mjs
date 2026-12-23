import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const d='deliverables/evidence/debug-preconditions/';
const frozen='39da2ff';
const blob=(rev,path)=>execFileSync('git',['show',rev+':'+path],{maxBuffer:16*1024*1024});
const sha=data=>createHash('sha256').update(data).digest('hex');
const manifest=blob(frozen,d+'SHA256.txt').toString().trim().split(/\r?\n/);
for(const row of manifest) {
  const file=row.slice(66);
  assert.equal(sha(blob(frozen,file)),row.slice(0,64),file);
  assert.equal(sha(readFileSync(file)),row.slice(0,64),file);
}
console.log(JSON.stringify({frozen,verified:manifest.length,unique:new Set(manifest.map(r=>r.slice(66))).size}));
const face='host/mcp-face.js';
for(const [path,from,to] of [
  [face,'pure plan. Sample: ','pure plan. Example: '],
  ['test/mcp-face.test.mjs',"'resume', 'grantRef', 'maxPauseMs'","'resume', 'grantRef', 'cleanupGrantRef', 'maxPauseMs'"],
  [d+'expert.mjs','bytes !== 12286','bytes !== 12287']]){
  const current=blob(frozen,path).toString();
  const refs=path===face?['6adbf82','137d8a6','4c8b190']:['137d8a6','4c8b190'];
  for(const ref of refs) assert.ok(blob(ref,path).toString().replace(from,to)===current,ref+' '+path);
  console.log(JSON.stringify({path,refs,onlyChange:[from,to]}));
}
const {TOOLS}=await import(pathToFileURL(resolve(face)));
const bytes=Buffer.byteLength(JSON.stringify(TOOLS));
const control=TOOLS.find(t=>t.name==='debug_control').inputSchema;
assert.equal(TOOLS.length,17);
assert.ok(bytes<=12288);
assert.equal(control.required.includes('cleanupGrantRef'),false);
assert.deepEqual(control.properties.cleanupGrantRef,{type:'string'});
console.log(JSON.stringify({bytes,remaining:12288-bytes,tools:TOOLS.map(t=>t.name),controlRequired:control.required}));
if(process.argv[2]){
  function parse(s) {
    const lines=s.split('✖ failing tests:')[0].split(/\r?\n/);
    const names=mark=>lines.filter(x=>x.startsWith(mark+' ')).map(x=>x.slice(2).replace(/ \([\d.]+ms\).*$/,'')).sort();
    const counts=Object.fromEntries([...s.matchAll(/^ℹ (tests|pass|fail|skipped|cancelled|todo) (\d+)/gm)].map(m=>[m[1],+m[2]]));
    const red=names('✖'),skip=names('﹣'),green=names('✔');
    assert.equal(red.length,counts.fail);
    assert.equal(skip.length,counts.skipped);
    return {counts,red,skip,green};
  }
  const main=parse(blob(frozen,d+'merge-verify/main-npm-test.txt').toString());
  const raw=readFileSync(process.argv[2]);
  const branch=parse(raw.toString(raw[0]===255?'utf16le':'utf8'));
  const difference=(a,b)=>a.filter(n=>!b.includes(n));
  console.log(JSON.stringify({main:main.counts,branch:branch.counts,red:branch.red,skip:branch.skip,
    newRed:difference(branch.red,main.red),mainOnly:difference(main.red,branch.red),
    addedGreen:difference(branch.green,main.green),removedGreen:difference(main.green,branch.green)},null,2));
  assert.deepEqual(branch.red,main.red);
  assert.deepEqual(branch.skip,main.skip);
}
