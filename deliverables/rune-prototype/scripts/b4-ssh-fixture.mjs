// In-memory PTY. No shell, SSH client, key store, DNS or outbound sockets.
import { TerminalInputArbiter } from '../../../host/terminal-input-arbiter.js';
import { SshCommandGuard } from '../../../host/ssh-command-guard.js';
import { SSH_FAILURE_CODES } from '../../../host/ssh-failure.js';

export function sshFixture({sessions,setActive,broadcast,record,ok,fail}) {
  const arbiter = new TerminalInputArbiter({humanIdleMs:900});
  const guard = new SshCommandGuard({state:{enabled:{A:true,custom:true},custom:['blocked-demo']}});
  const sockets = new Set();
  const lines = ['Rune | in-memory PTY'];
  let cols=80, rows=24, lease;
  const send = frame => {
    for (const ws of sockets) if (ws.readyState===1) ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame));
  };
  arbiter.subscribe(frame => {
    record({event:frame.event,owner:frame.owner,waiting:frame.queueLength});
    send(frame);
  });
  const output = text => {
    lines.push(text);
    send(Buffer.from(text+'\r\n'));
  };
  function attach(ws,query) {
    if (query.get('sessionId')!=='X' || query.get('screen')!=='1') return ws.close();
    sockets.add(ws);
    ws.on('close',()=>sockets.delete(ws));
    send({type:'ready',session:{state:'connected',input:arbiter.getState()},cols,rows});
    send({type:'screen',snapshot:'\x1b[32m'+lines.join('\r\n')+'\x1b[0m\r\n',cols,rows,state:'connected'});
  }
  async function rpc(action,p,client) {
    if (client?.kind!=='shell') return fail('host/unauthorized','shell required');
    if (action==='ssh.profiles.list') return ok({profiles:[{id:'demo'},{id:'demo-ok'}],hostKeyChanges:[]});
    if (action==='ssh.hostkey.changes') return ok({changes:[{profileId:'demo'}]});
    if (action==='ssh.guard.get') return ok({guard:guard.snapshot()});
    if (action==='ssh.open') {
      if (p.profileId==='demo') {
        const code=SSH_FAILURE_CODES.HOST_KEY_VERIFICATION_FAILED;
        record({code});
        return fail(code,'fixture mismatch');
      }
      if (p.profileId!=='demo-ok' && !(p.managedKey===true && p.host==='fixture.invalid' && p.user==='demo')) return fail('ssh/profile-not-found','fixture only');
      const session={id:'X',sessionType:'ssh',path:'demo@fixture.invalid',name:'Loopback PTY',state:'open',presence:'online',active:true};
      sessions.push(session);
      setActive('X');
      broadcast('session.opened',{session});
      broadcast('session.active',{activeSessionId:'X',unreadCleared:[]});
      lease=await arbiter.acquireAgent({operation:'fixture'});
      void arbiter.acquireAgent({operation:'queued',queue:true}).catch(e=>record({queuedRejected:e.code}));
      return ok({session});
    }
    if (p.sessionId!=='X') return fail('session/not-found','fixture only');
    if (action==='ssh.write'||action==='ssh.interrupt') {
      const bytes=action==='ssh.write'?Buffer.from(p.data,p.encoding):Buffer.from([3]);
      await arbiter.writeHuman(()=>output(bytes[0]===3?'^C':bytes.toString().trimEnd()));
      record({humanHex:bytes.toString('hex'),revoked:lease.revoked,owner:arbiter.getState().owner});
      return ok(action==='ssh.write'?{bytesWritten:bytes.length}:{ctrlC:true});
    }
    if (action==='ssh.exec') {
      const decision=guard.inspect(p.command);
      if (decision) {
        record({code:'terminal/command-blocked',rule:decision.rule.id});
        return fail('terminal/command-blocked',decision.rule.title);
      }
      const ticket=await arbiter.acquireAgent({operation:'exec'});
      try {
        output('fixture result');
        return ok({stdout:'fixture result',exitCode:0});
      } finally {ticket.release();}
    }
    if (action==='ssh.resize') {
      ({cols,rows}=p);
      send({type:'resize',cols,rows});
      return ok({cols,rows});
    }
    if (action==='ssh.snapshot') return ok({lines,cols,rows,cursor:{x:0,y:lines.length},altScreen:false});
    if (action==='ssh.read') return ok({text:lines.join('\n'),mode:'transcript',truncated:false});
    if (action==='ssh.wait') return ok({matched:true,text:lines.join('\n'),elapsedMs:250});
    return fail('host/internal','unsupported');
  }
  return {rpc,attach};
}
