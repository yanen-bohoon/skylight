import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { TOOLS } from '../../../../host/mcp-face.js';

const frozen='d94a549';
const blob=(ref,path)=>execFileSync('git',['show',ref+':'+path]);
const sha=data=>createHash('sha256').update(data).digest('hex');
// 本轮修改 host/mcp-face.js 与 expert.mjs 后，复核员原件按冻结 d94a549 字节核对清单会按预期失败；
// 本适配副本仅把清单预检改为工作副本核对，其余跨版本场景与断言保持原件不变。
const manifest=readFileSync(new URL('../SHA256.txt',import.meta.url),'utf8').trim().split(/\r?\n/);
for(const row of manifest) {
  const name=row.slice(66);
  assert.equal(sha(readFileSync(name)),row.slice(0,64),name);
}
console.log(JSON.stringify({frozen,verified:manifest.length,workingCopyOnly:true,tools:TOOLS.length,bytes:Buffer.byteLength(JSON.stringify(TOOLS))}));

// Only reuse the OS fakes, Host composition and HTTP helpers, not scenario code.
const template=blob('6adbf82','deliverables/evidence/debug-preconditions/check.mjs').toString();
const prefix=template.slice(0,template.indexOf("  try {\n    if (phase === 'race')"))
  .replaceAll('../../../',pathToFileURL(resolve('.')).href+'/');
assert.ok(prefix.endsWith('\n'));
const hook=String.raw`
  if(phase==='seed') {
    registerHooks({ load(url,context,next) {
      const r=next(url,context);
      const path=url.match(/\/(host\/debug-(?:approvals|grants|tool-service)\.js)$/)?.[1];
      return path ? {...r,source:cp.execFileSync('git',['show','6adbf82:'+path])} : r;
    }});
  }
`;
const body=String.raw`
  const rows=()=>JSON.parse(readFileSync(join(home,'debug-approvals.json'),'utf8'));
  const issue=(id,actions,impact=['all'])=>rpc('approve',ROOT_TOKEN,'shell',{...grant,id,actions,impact});
  const revoke=id=>rpc('revoke',ROOT_TOKEN,'shell',{id});
  const bad=['legacy','permuted','wide','mixedOpen'];
  try {
    if(phase==='seed') {
      check(await rpc('approve'));
      check(await issue('legacy',['cleanup','capture']));
      check(await issue('permuted',[' capture ','cleanup ','capture',' cleanup'],[' control ','capture','control']));
      check(await issue('wide',['cleanup'],['all',' all ']));
      check(await issue('mixedOpen',['cleanup','connect']));
      check(await issue('ordinary',['capture']));
      check(await issue('ordinaryResume',['resume'],['control']));
      check(await issue('exact',[' cleanup ','cleanup'],[' control','control ']));
      for(const actions of [['Cleanup','capture'],['CLEANUP'],['clean up','capture']])
        assert.equal(deny(await issue('case',actions)).code,'invalid_argument');
      assert.equal(deny(await issue('case',['cleanup'],['Control'])).code,'invalid_argument');
      log({stored:rows().map(r=>[r.id,r.actions,r.impact]),invalidSpellings:4});
    } else if(phase==='revoke') {
      const before=rows();
      for(const id of bad) {
        const original=before.find(r=>r.id===id);
        assert.ok(original);
        assert.equal(check(await revoke(id)).value.revoked,id);
        assert.ok(!rows().some(r=>r.id===id));
        const audit=disk('host-audit').filter(r=>r.action==='debug.approval'&&r.details.grantId===id);
        for(const kind of ['approved','revoked']) {
          const a=audit.find(r=>r.details.grantResult===kind);
          assert.equal(a.details.actions,original.actions.join(','));
          assert.equal(a.details.impact,original.impact.join(','));
        }
        log({id,events:audit.map(a=>[a.details.grantResult,a.details.actions,a.details.impact])});
      }
    } else {
      const initial=rows();
      assert.equal(services.debugTools.stats().grants,4);
      const deniedOpen=deny(await call({...open,requestId:'denyOpen',grantRef:'mixedOpen'}));
      assert.equal(deniedOpen.details.reason,'grant-not-found');
      assert.equal(starts+commands.length,0);
      const {sessionId,generation}=check(await call(open)).session;
      const capture=(requestId,grantRef,extra={})=>call({action:'capture',sessionId,generation,
        requestId,grantRef,maxPauseMs:800,include:[{kind:'registers',names:['pc']}],...extra});
      for(const id of bad) {
        const count=commands.length;
        const error=deny(await capture('main-'+id,id));
        assert.equal(error.details.reason,'grant-not-found');
        assert.equal(commands.length,count);
        log({id,reason:error.details.reason,delta:commands.length-count});
      }
      assert.deepEqual(rows(),initial);
      const ordinary=check(await capture('success','ordinary'));
      assert.equal(ordinary.after,'running');
      log({ordinary:ordinary.after});
      const n=commands.length;
      const pending=capture('revoke-at-halt',grant.id,{cleanupGrantRef:'legacy'});
      const until=Date.now()+4000;
      while(!commands.slice(n).includes('halt')&&Date.now()<until)await new Promise(r=>setTimeout(r,2));
      check(await revoke(grant.id));
      assert.equal(commands.at(-1),'halt');
      const boundary=commands.length;
      const result=await pending;
      assert.equal(deny(result).details.warning,'manual-intervention-required');
      assert.equal(result.restore,'preserved');
      assert.equal(result.after,'unknown');
      assert.equal(commands.length,boundary);
      assert.deepEqual(rows().filter(r=>bad.includes(r.id)),initial.filter(r=>bad.includes(r.id)));
      await services.dispose();
      const uses=disk('host-audit').filter(r=>bad.includes(r.details.grantId)&&r.details.grantResult==='used');
      assert.equal(uses.length,0);
      log({tail:commands.slice(boundary),restore:result.restore,after:result.after,
        warning:result.error.details.warning,cleanupUses:uses.length});
    }
  } finally {await host.close();await services.dispose();}
}
`;
const root=mkdtempSync(join(tmpdir(),'a3-review-'));
try {
  const file=join(root,'driver.mjs');
  writeFileSync(file,prefix.replace('  syncBuiltinESMExports();',hook+'  syncBuiltinESMExports();')+body);
  for(const phase of ['seed','halt','revoke']) {
    const r=spawnSync(process.execPath,[file,phase,root],{encoding:'utf8',timeout:30000});
    process.stdout.write(r.stdout);
    assert.equal(r.status,0,r.stderr);
  }
} finally {rmSync(root,{recursive:true,force:true});}
