/** Real SQLite/helper and producer-to-collector file handoff; no native app or Keychain. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath,readdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {captureRoundtripCiphertext} from './run-macos-roundtrip.mjs';
import {retainBusinessCiphertext,BUSINESS_STAGES} from './keychain-business-gate.mjs';

const execute=promisify(execFile),python=process.env.PRODUCT_PYTHON??(process.platform==='win32'?'python':'python3');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
test('four original helper snapshots survive the distinct runtime and evidence directories for business collection',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'m6-ciphertext-handoff-')));
  try {
    const run=join(root,'runtime'),evidence=join(root,'evidence'),bundle=join(root,'bundle');
    await mkdir(run);await mkdir(evidence);await mkdir(bundle);
    const database=join(run,'profiles.db'),output=join(evidence,'roundtrip.json');
    await execute(python,['-c',"import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE proxy_catalog(id TEXT,protocol TEXT,secret BLOB)'); c.executemany('INSERT INTO proxy_catalog VALUES(?,?,?)',[('node','vless',bytes(range(32))),('proxy','socks5',bytes(range(40)))]); c.commit(); c.close()",database],{windowsHide:true});
    const before=await readFile(database),snapshots=new Map();
    const command=(program,args,timeout)=>execute(program,args,{cwd:run,timeout,windowsHide:true});
    for(const stage of BUSINESS_STAGES.roundtrip) {
      const snapshot=await captureRoundtripCiphertext({output,stage,database,ids:['node','proxy'],command,python});
      assert.equal(snapshot.status,'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT');
      assert.equal(snapshot.decryptionExecuted,false);assert.equal(snapshot.databaseUnchangedDuringRead,true);
      assert.deepEqual(snapshot.credentials.map(row=>row.ciphertextSha256),[hash(Buffer.from(Array.from({length:32},(_,i)=>i))),hash(Buffer.from(Array.from({length:40},(_,i)=>i)))]);
      snapshots.set(stage,await readFile(join(evidence,stage+'-ciphertext.json')));
    }
    assert.deepEqual(await readFile(database),before);assert.deepEqual(await readdir(run),['profiles.db']);
    const refs=await retainBusinessCiphertext('roundtrip',output,async(source,name)=>{
      const bytes=await readFile(source),destination=join(bundle,name);await mkdir(dirname(destination),{recursive:true});
      await writeFile(destination,bytes,{flag:'wx'});return {path:name,sha256:hash(bytes)};
    });
    assert.deepEqual(Object.keys(refs),BUSINESS_STAGES.roundtrip);
    for(const [stage,ref] of Object.entries(refs)) {
      assert.deepEqual(await readFile(join(bundle,ref.path)),snapshots.get(stage));assert.equal(ref.sha256,hash(snapshots.get(stage)));
    }
    const stage=BUSINESS_STAGES.roundtrip[0];
    await assert.rejects(captureRoundtripCiphertext({output,stage,database,ids:['node','proxy'],command,python}),/FileExistsError/);
    assert.deepEqual(await readFile(join(evidence,stage+'-ciphertext.json')),snapshots.get(stage));
    await rm(join(evidence,stage+'-ciphertext.json'));
    await assert.rejects(retainBusinessCiphertext('roundtrip',output,source=>readFile(source)),{code:'ENOENT'});
    assert.deepEqual(await readFile(database),before);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('unknown stages or business names cannot select arbitrary metadata paths',async()=>{
  let called=false;const command=()=>{called=true;throw Error('must not execute');};
  await assert.rejects(captureRoundtripCiphertext({output:join(tmpdir(),'roundtrip.json'),stage:'../foreign',database:'unused',ids:[],command}),/EXACT_ROUNDTRIP_STAGE_REQUIRED/);
  await assert.rejects(retainBusinessCiphertext('../foreign','unused',command),/EXACT_BUSINESS_NAME_REQUIRED/);
  assert.equal(called,false);
});
