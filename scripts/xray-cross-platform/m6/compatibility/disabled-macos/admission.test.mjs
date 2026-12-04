import test from 'node:test';
import assert from 'node:assert/strict';
import {validateAdmissionReceipts} from './admission.mjs';
import {hashBytes} from './mac-support.mjs';
function fixture() {
  const ctx={platformKey:'darwin-arm64',sourceCommit:'a'.repeat(64),runId:'123',runAttempt:'1'},hashes=Object.fromEntries(
    ['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].map((name,index)=>[name,String(index+1).repeat(64)]));
  const candidate={...ctx,...hashes},raw=Buffer.from(JSON.stringify(candidate,null,2)+'\n'),matrix={
    product:'apps/desktop/release/xray-installation/owned/dmg/MultiZen.app/Contents/MacOS/MultiZen',
    shared:'apps/desktop/release/xray-installation/owned/zip/MultiZen.app/Contents/MacOS/MultiZen'};
  const installation={status:'PASS_MAC_DIRECTORY_INSTALLATION',sourceCommit:ctx.sourceCommit,platformKey:ctx.platformKey,sourceAppUnchanged:true,cleanupErrors:[],dmgCleanup:{confirmed:true},
    checks:['dmg_directory_install_and_cold_start','zip_directory_install_and_cold_start'].map(name=>({name,passed:true})),candidateSha256:hashBytes(raw),sourceInventorySha256:'f'.repeat(64),
    installed:Object.fromEntries([['dmg','product'],['zip','shared']].map(([kind,phase])=>[kind,{...hashes,executable:matrix[phase],readonly:{noWriteBits:true},inventorySha256:'f'.repeat(64)}]))};
  const matrixReport=count=>({result:'PASS',platformKey:ctx.platformKey,packaged:true,checks:Array.from({length:count},(_,index)=>'case-'+index),cleanupErrors:[],pageErrors:[],candidate});
  return {ctx,raw,reports:{environment:{...ctx,status:'PASS_NATIVE_IDENTITY'},gate:{...ctx,status:'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION',checks:Array.from({length:14},()=>({passed:true}))},
    candidate,installation,matrix,product:matrixReport(22),shared:matrixReport(9)}};
}
test('Mac B admission selects the same actual DMG matrix copy with both installed payloads bound',()=>{
  const f=fixture();assert.equal(validateAdmissionReceipts(f.reports,f.ctx,f.raw).executable,f.reports.matrix.product);
});
test('different run, matrix path, archive-copy identity, source or incomplete installation never substitute for B',()=>{
  const changes=[f=>f.reports.gate.runAttempt='2',f=>f.reports.matrix.product=f.reports.matrix.shared,
    f=>f.reports.installation.installed.zip.coreSha256='other',f=>f.reports.installation.installed.dmg.readonly.noWriteBits=false,
    f=>f.reports.installation.candidateSha256='other',f=>f.reports.installation.dmgCleanup.confirmed=false,
    f=>f.reports.product.checks.pop(),f=>f.reports.installation.sourceCommit='b'.repeat(64)];
  for(const [index,change]of changes.entries()){const f=fixture();change(f);assert.throws(()=>validateAdmissionReceipts(f.reports,f.ctx,f.raw),'Mutation '+index+' must fail');}
});
