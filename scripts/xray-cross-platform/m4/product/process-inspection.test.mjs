import test from 'node:test';
import assert from 'node:assert/strict';
import {readProcessObservation} from './support.mjs';

test('native inspection preserves the exact PID result and supplies a bounded cold-start budget',async()=>{
  let calls=0;
  const result=await readProcessObservation(async(path,args,options)=>{
    calls++;assert.equal(path,'/owned/host');assert.deepEqual(args,['inspect','--pid','123','--start','456']);
    assert.deepEqual(options,{timeout:5000,maxBuffer:4096,windowsHide:true});
    return {stdout:JSON.stringify({pid:123,start:'456',status:'same-running'})};
  },'/owned/host',['inspect','--pid','123','--start','456'],123,5000);
  assert.equal(calls,1);assert.deepEqual(result,{pid:123,start:'456',status:'same-running'});
});

test('a helper failure is never an absent process and retains bounded non-secret diagnostics without retry',async()=>{
  let calls=0;
  await assert.rejects(readProcessObservation(async()=>{
    calls++;throw Object.assign(Error('private command details'),{killed:true,signal:'SIGTERM',stdout:'secret',stderr:'private'});
  },'/owned/host',[],123,5000),error=>{
    assert.equal(error.errorCode,'PRODUCT_ROLE_INSPECTION_FAILED');
    assert.deepEqual({...error.processInspection,elapsedMs:0},{pid:123,timeoutMs:5000,elapsedMs:0,killed:true,signal:'SIGTERM',exitCode:null,stdoutBytes:6,stderrBytes:7});
    assert.ok(!JSON.stringify(error).includes('private'));return true;
  });
  assert.equal(calls,1);
});

test('invalid budgets, mismatched identities and malformed observations fail closed',async()=>{
  for(const budget of [0,-1,5001,Infinity,NaN,0.5])
    await assert.rejects(readProcessObservation(()=>{throw Error('must not run');},'',[],123,budget),/BUDGET_INVALID/);
  for(const value of [{pid:124,status:'missing'},{pid:123,status:'assumed-absent'}])
    await assert.rejects(readProcessObservation(async()=>({stdout:JSON.stringify(value)}),'',[],123,1000),/OBSERVATION_INVALID/);
  assert.deepEqual(await readProcessObservation(async()=>({stdout:'{"pid":123,"status":"unknown"}'}),'',[],123,1000),{pid:123,status:'unknown'});
});
