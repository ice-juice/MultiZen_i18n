/** Shared fixed evidence I/O and one absolute deadline. No command selection. */
import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import {mkdir,lstat,realpath,open,readFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {privateBytes} from './keychain-fault-admission.mjs';
export function deadlineBudget(milliseconds,{now=()=>performance.now(),schedule=setTimeout,clear=clearTimeout}={}){
  assert.ok(Number.isFinite(milliseconds)&&milliseconds>0&&milliseconds<=900000);const deadline=now()+milliseconds,controller=new AbortController();
  const remaining=(maximum=milliseconds)=>{const left=deadline-now();if(!(left>0))controller.abort();
    assert.ok(left>0&&!controller.signal.aborted,'FAULT_ABSOLUTE_DEADLINE');return Math.min(left,maximum);};
  const run=async work=>{let timer;try{remaining();return await Promise.race([Promise.resolve().then(()=>{remaining();return work();}),new Promise((_,reject)=>{
    timer=schedule(()=>{controller.abort();reject(Error('FAULT_ABSOLUTE_DEADLINE'));},remaining());})]);}finally{clear(timer);} };
  return {remaining,run,signal:controller.signal,now};
}
export function assertDirectory(info,uid){assert.ok(info.isDirectory()&&!info.isSymbolicLink(),'FAULT_DIRECTORY_KIND');assert.equal(info.uid,uid,'FAULT_DIRECTORY_UID');assert.equal(info.mode&0o777,0o700,'FAULT_DIRECTORY_MODE');}
export async function ownedDirectory(path,{recursive=false,create=true,uid=process.getuid()}={}){
  if(create)await mkdir(path,{recursive,mode:0o700});assert.equal(await realpath(path),path,'FAULT_DIRECTORY_ALIAS');assertDirectory(await lstat(path),uid);return path;
}
export async function writeOwnedFile(path,bytes,{mode=0o600,uid=process.getuid(),checkpoint=()=>{}}={}){
  checkpoint();await ownedDirectory(dirname(path),{create:false,uid});const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,mode);let created;
  try{created=await handle.stat();assert.ok(created.isFile()&&created.nlink===1);assert.equal(created.uid,uid);await handle.chmod(mode);assert.equal((await handle.stat()).mode&0o777,mode);
    checkpoint();await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  const current=await lstat(path);assert.equal(current.dev,created.dev);assert.equal(current.ino,created.ino);assert.equal(current.nlink,1);assert.equal(current.uid,uid);assert.equal(current.mode&0o777,mode);
  assert.equal(await realpath(path),path);assert.deepEqual(await readFile(path),Buffer.from(bytes),'FAULT_WRITE_READBACK_CHANGED');checkpoint();
  const directory=await open(dirname(path),constants.O_RDONLY|constants.O_NOFOLLOW);try{assertDirectory(await directory.stat(),uid);await directory.sync();}finally{await directory.close();}
}
export async function preserveOwnedFile(path,bytes,options={}){
  try{const saved=await privateBytes(path,24*1024*1024);assert.deepEqual(saved,Buffer.from(bytes),'FAULT_EXISTING_ORIGINAL_CHANGED');}
  catch(error){if(error.code!=='ENOENT')throw error;await writeOwnedFile(path,bytes,options);}
}
