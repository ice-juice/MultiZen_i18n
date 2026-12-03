import net from 'node:net';
export async function freePort() {
  const s=net.createServer(); await new Promise(r=>s.listen(0,'127.0.0.1',r)); const p=s.address().port; await new Promise(r=>s.close(r));return p;
}
export async function connectMarionette(port) {
  let sock;
  for(let i=0;i<100;i++) { try { sock=await new Promise((ok,no)=>{const s=net.connect(port,'127.0.0.1');s.once('connect',()=>ok(s));s.once('error',no);}); break; } catch { await new Promise(r=>setTimeout(r,100)); } }
  if(!sock)throw Error('Marionette unavailable');
  let buf=Buffer.alloc(0), id=0;const pending=new Map();
  sock.on('data',b=>{buf=Buffer.concat([buf,b]);for(;;){const n=buf.indexOf(':');if(n<0)return;const len=Number(buf.subarray(0,n));if(buf.length<n+1+len)return;const msg=JSON.parse(buf.subarray(n+1,n+1+len).toString());buf=buf.subarray(n+1+len);if(Array.isArray(msg)&&msg[0]===1){const q=pending.get(msg[1]);if(q){pending.delete(msg[1]);clearTimeout(q.timer);msg[2]?q.no(Error(JSON.stringify(msg[2]))):q.ok(msg[3]);}}}});
  const call=(method,params={})=>new Promise((ok,no)=>{const seq=++id;const timer=setTimeout(()=>{pending.delete(seq);no(Error(`Timeout ${method}`));},15000);pending.set(seq,{ok,no,timer});const data=JSON.stringify([0,seq,method,params]);sock.write(Buffer.byteLength(data)+':'+data);});
  await call('WebDriver:NewSession',{capabilities:{alwaysMatch:{}}});
  await call('Marionette:SetContext',{value:'chrome'});
  return { call, async exec(script,args=[]) {return (await call('WebDriver:ExecuteScript',{script,args,newSandbox:false,sandbox:'default',line:1,filename:'search-p0'})).value;}, async asyncExec(script,args=[]) {return (await call('WebDriver:ExecuteAsyncScript',{script,args,newSandbox:false,sandbox:'default',line:1,filename:'search-p0',scriptTimeout:12000})).value;}, close(){sock.destroy();} };
}
