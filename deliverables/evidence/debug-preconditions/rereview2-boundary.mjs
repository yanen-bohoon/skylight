import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TOOLS } from '../../../host/mcp-face.js';

const manifest = readFileSync(new URL('SHA256.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
for (const row of manifest) {
  const path = row.slice(66);
  const digest = x => createHash('sha256').update(x).digest('hex');
  assert.equal(digest(execFileSync('git', ['show','8c39855:'+path])), row.slice(0,64), path);
  assert.equal(digest(readFileSync(path)), row.slice(0,64), path);
}
console.log({ verified: manifest.length, tools:TOOLS.length, bytes:Buffer.byteLength(JSON.stringify(TOOLS)) });
const root = mkdtempSync(join(tmpdir(),'a2-review-'));
const run = join(root, 'driver.mjs');
const source = readFileSync(new URL('check.mjs',import.meta.url),'utf8').replaceAll('../../../',pathToFileURL(resolve('.')).href+'/');
const driver = source.slice(0,source.indexOf("  try {\n    if (phase === 'race')"))
  .replace("}[point];", "}[point] ?? 'halt';");
assert.ok(driver.endsWith('\n'));
const cases = {
  duplicate:[[' cleanup ','cleanup'],[' control ','control']],
  reversed:[['cleanup'],[' control ','capture','control']],
  allDup:[['cleanup'],['all',' all ']],
  caseAction:[['Cleanup'],['control']],
  caseImpact:[['cleanup'],['Control']],
  multi:[['resume',' cleanup ','resume'],['control']],
  newMixed:[['cleanup','capture'],['all']],
  changed:[['cleanup'],['control']],
  ordinary:[['capture'],['all']],
  old:[['cleanup','capture'],['all']],
  primary:[['cleanup','capture'],['all']],
};
const body = String.raw`
  const [actions,impact] = JSON.parse(process.argv[4]);
  const file = join(home,'debug-approvals.json');
  const read = () => JSON.parse(readFileSync(file,'utf8'));
  const clean = {...grant, id:'clean', actions,impact};
  try {
    if (phase === 'primary' || phase === 'ordinary') {
      if (phase === 'ordinary') {
        check(await rpc('approve'));
        check(await rpc('approve',ROOT_TOKEN,'shell',clean));
      }
      const { sessionId,generation }=check(await call(open)).session;
      check(await rpc('revoke'));
      const boundary=commands.length;
      const result=await call({action:'capture',sessionId,generation,requestId:phase,grantRef:'clean',
        maxPauseMs:800,include:[{kind:'registers',names:['pc']}]});
      log({tail:commands.slice(boundary),stored:read().find(g=>g.id==='clean').actions,ok:result.ok,after:result.after,code:result.error?.code});
    } else {
      check(await rpc('approve'));
      const issue=await rpc('approve',ROOT_TOKEN,'shell',clean);
      log({actions,impact,issued:issue.ok,code:issue.error?.code});
      if (phase==='old') check(issue);
      else {
        const { sessionId,generation }=check(await call(open)).session;
        const insert = row => writeFileSync(file,JSON.stringify([...read().filter(g=>g.id!=='clean'),row]));
        if (!issue.ok && phase!=='caseImpact') insert({...clean,scope:'device',issuedAt:Date.now()});
        const pending=call({action:'capture',sessionId,generation,requestId:phase,grantRef:grant.id,
          cleanupGrantRef:'clean',maxPauseMs:800,include:[{kind:'registers',names:['pc']}]});
        const deadline=Date.now()+3000;
        while(!commands.includes('halt') && Date.now()<deadline) await new Promise(r=>setTimeout(r,2));
        check(await rpc('revoke'));
        if(phase==='changed') insert({...read().find(g=>g.id==='clean'),impact:['all']});
        if(phase==='caseImpact') insert({...clean,scope:'device',issuedAt:Date.now()});
        const boundary=commands.length;
        assert.equal(commands.at(-1),'halt');
        const result=await pending;
        await services.dispose();
        const used=disk('host-audit').filter(r=>r.details.grantId==='clean'&&r.details.grantResult==='used').length;
        log({tail:commands.slice(boundary),after:result.after,restore:result.restore,warning:result.error?.details?.warning,used});
        assert.equal(issue.ok,['duplicate','changed'].includes(phase));
        if(phase!=='duplicate') {
          assert.equal(commands.length,boundary);
          assert.equal(result.error.details.warning,'manual-intervention-required');
          assert.equal(used,0);
        } else assert.equal(result.restore,'resumed');
      }
    }
  } finally {await host.close(); await services.dispose();}
}
`;
try {
  for(const [label,params] of Object.entries(cases)){
    let text = driver+body;
    if(label==='old') {
      const old = execFileSync('git',['show','6adbf82:host/debug-approvals.js'],{encoding:'utf8'});
      text = text.replace('  syncBuiltinESMExports();',
        "  registerHooks({load(url,c,next){const r=next(url,c);return url.endsWith('/host/debug-approvals.js')?{...r,source:"+JSON.stringify(old)+"}:r;}}); syncBuiltinESMExports();");
    }
    writeFileSync(run,text);
    const r=spawnSync(process.execPath,[run,label,join(root,label==='primary'?'old':label),JSON.stringify(params)],{encoding:'utf8',timeout:20000});
    process.stdout.write(r.stdout);
    assert.equal(r.status,0,r.stderr);
  }
} finally {rmSync(root,{recursive:true,force:true});}
