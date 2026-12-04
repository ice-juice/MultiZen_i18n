/** Private inherited M6 channel, independent launch evidence and fixed deadlines. */
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createMountedChannel } from '../../../m5/installation/matrix-session.mjs';
import { projectRoot, inside, captureApplicationProcesses, captureLinuxElectronLaunch, assertLinuxElectronLaunch } from '../../../m4/product/support.mjs';
import { within } from '../../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';
import { credentialFreeChildEnvironment } from '../roundtrip-contract.mjs';

export const monotonic = () => Number(process.hrtime.bigint()) / 1e9;
export async function connectSession(path) {
  assert.equal(process.platform,'linux');assert.equal(process.env.PRODUCT_PHASE,'m5');
  path=resolve(path);assert.ok(inside(join(projectRoot,'scripts/xray-cross-platform/evidence/m5'),path));
  const receipt=JSON.parse(await readFile(path,'utf8')),context=receipt.context;
  assert.equal(context.root,await realpath(projectRoot));assert.equal(context.controllerIdentity.pid,process.ppid);
  const raw=await readFile('/proc/'+process.ppid+'/stat','utf8');
  assert.equal(raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/)[19],context.controllerIdentity.start);
  for(const [key,name]of [['sourceCommit','GITHUB_SHA'],['runId','GITHUB_RUN_ID'],['runAttempt','GITHUB_RUN_ATTEMPT'],['sessionId','XRAY_M5_SESSION_ID']])assert.equal(context[key],process.env[name]);
  assert.equal(context.target,process.platform+'-'+process.arch);assert.equal(context.requestingUid,process.getuid());
  assert.ok(receipt.deadline>monotonic()&&receipt.deadline-monotonic()<=1240);
  assert.match(receipt.token,/^[0-9a-f-]{36}$/);
  const fd=Number(process.env.XRAY_M6_ROUNDTRIP_FD);delete process.env.XRAY_M6_ROUNDTRIP_FD;
  assert.ok(Number.isInteger(fd)&&fd>=3&&fd<4096);
  const channel=createMountedChannel(new Socket({fd,readable:true,writable:true}),receipt.token);
  let phaseDeadline=receipt.deadline;
  function remaining(limit=30000) {
    const milliseconds=Math.min(limit,Math.floor((Math.min(receipt.deadline,phaseDeadline)-monotonic())*1000));
    assert.ok(milliseconds>0,'M6_ABSOLUTE_PHASE_DEADLINE');return milliseconds;
  }
  async function call(operation,values={}) {return await within(channel.call(operation,values),remaining(90000),'M6_CHANNEL_PHASE_TIMEOUT');}
  return {receipt,context,call,remaining,
    setPhaseDeadline(value){assert.ok(value>monotonic()&&value<=receipt.deadline);phaseDeadline=value;},
    async begin(stage){const value=await call('begin-stage',{stage});phaseDeadline=value.deadline;return value;},
    async cleanup(stage,failed=false){
      const milliseconds=Math.min(90000,Math.floor((receipt.deadline-monotonic())*1000));assert.ok(milliseconds>0,'M6_ABSOLUTE_RUN_DEADLINE');
      const value=await within(channel.call('cleanup-stage',{stage,failed}),milliseconds,'M6_CLEANUP_PHASE_TIMEOUT');phaseDeadline=value.deadline;return value;
    },
    async end(stage){const value=await call('end-stage',{stage});phaseDeadline=receipt.deadline;return value;},
    async launch(electron,bound,data,caPath,observer,stage,onOwned){
      const env=credentialFreeChildEnvironment(process.env);
      for(const key of ['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','ELECTRON_DISABLE_SANDBOX','CHROME_DEVEL_SANDBOX','XRAY_M6_ROUNDTRIP_FD'])delete env[key];
      Object.assign(env,{MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1',NODE_EXTRA_CA_CERTS:caPath});
      const app=await electron.launch({executablePath:bound.executable,args:[],cwd:projectRoot,env,chromiumSandbox:true,timeout:remaining(60000)});
      // The caller owns the SDK handle before any observation can fail.
      onOwned(app);
      const actors=await captureApplicationProcesses(app,{executable:bound.executable,runtime:{assets:observer}});
      const main=actors.find(row=>row.kind==='product-main');assert.ok(main);
      await call('register-main',{stage,pid:main.pid,start:main.start});
      const launch=await captureLinuxElectronLaunch(app,actors);assertLinuxElectronLaunch(launch);
      const observation=await call('observe-main',{stage,pid:main.pid,start:main.start});
      return {app,actors,launch,observation};
    },
    dispose:channel.dispose,
  };
}
