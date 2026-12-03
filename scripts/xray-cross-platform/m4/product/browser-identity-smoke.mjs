/** Targeted observer diagnostic, deliberately not a full product acceptance. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createBrowserIdentityObserver } from './browser-identity.mjs';
import { inspectProduct, captureApplicationProcesses, captureProductCores, waitProductCoresStopped,
  waitApplicationProcessesStopped, terminateApplicationProcesses, desktopRoot, taskRoot, inside, hashFile } from './support.mjs';
import { within } from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';

const {values}=parseArgs({strict:true,options:{executable:{type:'string'},data:{type:'string'},output:{type:'string'}}});
assert.ok(values.executable&&values.data&&values.output,'Required: --executable --data <prior task-owned run/userData> --output');
const data=await realpath(resolve(values.data)),owned=await realpath(join(desktopRoot,'release/network-acceptance/runs'));
assert.ok(inside(owned,data)&&/^[a-f0-9-]{36}[\\/]userData$/.test(data.slice(owned.length+1)),'Only a prior task-owned disposable run is allowed');
const run=join(taskRoot,'m4/product/.runtime/browser-identity-smoke',randomUUID()),output=resolve(values.output);
await mkdir(run,{recursive:true});await mkdir(dirname(output),{recursive:true});
const report={schemaVersion:1,result:'RUNNING',scope:'Targeted Firefox pid=0 OS-observer diagnostic using prior task-owned data; not full product acceptance',startedAt:new Date().toISOString(),cleanupErrors:[],pageErrors:[]};
let candidate,app,page,actors=[],browsers=[],cores=[],profileId;
try {
  candidate=await inspectProduct(values.executable,run);report.candidate=candidate.evidence;
  report.sourceSha256={browserIdentity:await hashFile(join(taskRoot,'m4/product/browser-identity.mjs')),processObserver:await hashFile(join(taskRoot,'m4/product/process-observer.c'))};
  const observer=await createBrowserIdentityObserver({candidate,data,stage:run});report.browserIdentity=observer.evidence;
  const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
  const env={...process.env,MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1'};
  delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL;delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  app=await _electron.launch({executablePath:candidate.executable,args:[],cwd:desktopRoot,env,timeout:60000});
  actors=await captureApplicationProcesses(app,candidate);report.applicationActors=actors;
  page=await app.firstWindow();page.on('pageerror',error=>report.pageErrors.push(error.message));
  await app.context().route(/^https?:/,route=>route.abort());await page.waitForFunction(()=>!!window.multizen?.profiles);
  const paths=await app.evaluate(({app})=>({userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),packaged:app.isPackaged}));
  assert.equal(paths.packaged,true);assert.equal(await realpath(paths.userData),data);assert.equal(await realpath(paths.sessionData),data);
  report.isolation={userDataVerified:true,sessionDataVerified:true};
  await page.evaluate(()=>window.multizen.settings.update({appProxyMode:'direct'}));
  const profile=await page.evaluate(()=>window.multizen.profiles.create({name:'Firefox identity diagnostic',engine:'camoufox',startUrl:'about:blank',network:{version:1,mode:'direct'}}));profileId=profile.id;
  const parent=actors.find(value=>value.kind==='product-main'),before=await observer.snapshot(parent);
  const launched=await page.evaluate(id=>window.multizen.profiles.launch(id),profileId);assert.equal(launched.pid,0);
  const identity=await observer.afterLaunch(parent,before,launched.pid);browsers.push({...identity,kind:'browser-main',engine:'camoufox',profileId});report.browserProcesses=browsers;
  await page.evaluate(id=>window.multizen.profiles.close(id),profileId);report.browserCleanup=await waitProductCoresStopped(candidate.runtime.assets,browsers);
  assert.deepEqual(report.pageErrors,[]);report.result='PASS_OBSERVER_DIAGNOSTIC';
}catch(error){report.result='FAIL';report.error=error.message;process.exitCode=1;}
finally {
  if(app) {
    page?.removeAllListeners('pageerror');
    try{if(page)cores=await captureProductCores(candidate.runtime.assets,await page.evaluate(()=>window.multizen.xray.list()));}catch(error){report.cleanupErrors.push(error.message);}
    try{await within(app.close(),15000,'SMOKE_CLOSE_TIMEOUT');report.applicationCleanup=await waitApplicationProcessesStopped(candidate.runtime.assets,actors);}
    catch(error){report.cleanupErrors.push(error.message);try{report.applicationCleanup=await terminateApplicationProcesses(candidate.runtime.assets,actors);}catch(failure){report.cleanupErrors.push(failure.message);}}
    try{report.productCleanup=await waitProductCoresStopped(candidate.runtime.assets,cores);if(browsers.length)report.browserCleanup=await waitProductCoresStopped(candidate.runtime.assets,browsers);}catch(error){report.cleanupErrors.push(error.message);}
  }
  if(report.cleanupErrors.length){report.result='FAIL';process.exitCode=1;}
  report.finishedAt=new Date().toISOString();await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}
