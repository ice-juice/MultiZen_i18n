import { app } from "electron";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createDecipheriv, createCipheriv, scryptSync } from "node:crypto";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseBrowserPrivacyPolicy, mergeBrowserPrivacyPolicy, FONT_PRESET_REVISION, FONT_PRESET_REVISION_MACOS, defaultBrowserPrivacyPolicy, type BrowserPrivacyPolicyV1 } from "../../packages/types/src/index";
import { ProfileManager } from "../../packages/profile-manager/src/ProfileManager";
import { defaultFingerprint, reconcileFingerprint } from "../../packages/profile-manager/src/fingerprint";
import { exportProfile, importProfile } from "../../packages/profile-manager/src/archive";
import { createMultizenMcpServer } from "../../packages/mcp-server/src/server";
import { MockBrowserDriver } from "../../packages/mcp-server/src/MockBrowserDriver";

const root=process.env.MULTIZEN_PRIVACY_TEST_ROOT!,reportPath=process.env.MULTIZEN_PRIVACY_TEST_REPORT!;
app.setPath("userData",join(root,"electron"));
const report:{result:string;checks:string[];error?:string}={result:"RUNNING",checks:[]};
const check=(name:string)=>report.checks.push(name);
const invalid=(fn:()=>unknown)=>assert.throws(fn,e=>(e as {errorCode?:string}).errorCode==="PRIVACY_INVALID");
const fixed={schemaVersion:1,fonts:{mode:"region-preset",regionSource:"fixed",country:"US",presetRevision:FONT_PRESET_REVISION},webrtc:"disabled"} as const;
const macFixed={...fixed,fonts:{...fixed.fonts,presetRevision:FONT_PRESET_REVISION_MACOS}} as const;
let pm:ProfileManager|undefined,client:Client|undefined,server:ReturnType<typeof createMultizenMcpServer>["server"]|undefined;

async function run(){
  assert.equal(parseBrowserPrivacyPolicy(undefined),undefined);
  for(const value of [null,{},[],{schemaVersion:2},{schemaVersion:1,webrtc:"allow"},{schemaVersion:1,webrtc:null},{schemaVersion:1,rawArgs:[]},{schemaVersion:1,fonts:null},{schemaVersion:1,fonts:{mode:"engine-default",country:"US"}},{schemaVersion:1,fonts:{mode:"region-preset",regionSource:"proxy",country:"US",presetRevision:FONT_PRESET_REVISION}},{schemaVersion:1,fonts:{mode:"region-preset",regionSource:"fixed",country:"ZZ",presetRevision:FONT_PRESET_REVISION}},{schemaVersion:1,fonts:{mode:"region-preset",regionSource:"fixed",country:"US",presetRevision:"future"}}])invalid(()=>parseBrowserPrivacyPolicy(value));
  const normalized=parseBrowserPrivacyPolicy({...fixed,fonts:{...fixed.fonts,country:"us"}})!;
  assert.deepEqual(normalized,fixed);assert.notEqual(normalized.fonts,fixed.fonts);
  assert.deepEqual(parseBrowserPrivacyPolicy(macFixed),macFixed);
  check("strict policy parsing rejects unknown/null fields and normalizes detached fixed regions");
  assert.deepEqual(mergeBrowserPrivacyPolicy(fixed,{schemaVersion:1,webrtc:"real"}),{schemaVersion:1,webrtc:"real"});
  assert.deepEqual(mergeBrowserPrivacyPolicy(fixed,{schemaVersion:1,fonts:{mode:"engine-default"}}),{schemaVersion:1,fonts:{mode:"engine-default"}});
  assert.deepEqual(mergeBrowserPrivacyPolicy(fixed,undefined),fixed);
  check("omission/undefined preserve the whole policy; explicit envelopes replace and can restore legacy WebRTC");
  const fp={...defaultFingerprint("stable"),privacy:fixed};
  const reconciled=reconcileFingerprint(fp,{localeId:"en-US"});
  assert.deepEqual(reconciled.privacy,fixed);assert.equal(reconciled.seed,"stable");
  assert.equal(reconcileFingerprint(defaultFingerprint("legacy"),{localeId:"en-US"}).privacy,undefined);
  check("device/locale reconciliation preserves policy and seed without migrating legacy fingerprints");

  const dbPath=join(root,"profiles.db"),profilesRoot=join(root,"profiles");
  pm=new ProfileManager({dbPath,profilesRoot});
  const legacy=pm.create({name:"Legacy",engine:"cloakbrowser"});assert.equal(legacy.fingerprint.privacy,undefined);
  const cam=pm.create({name:"New Firefox",engine:"camoufox"});assert.deepEqual(cam.fingerprint.privacy,defaultBrowserPrivacyPolicy("camoufox",{platform:process.platform,arch:process.arch}));
  if(process.platform==="darwin"&&process.arch==="arm64")assert.deepEqual(cam.fingerprint.privacy,{schemaVersion:1,webrtc:"disabled"});
  const custom=pm.create({name:"Custom",engine:"camoufox",fingerprint:{privacy:fixed}});assert.deepEqual(custom.fingerprint.privacy,fixed);
  const before=readdirSync(profilesRoot).length;
  invalid(()=>pm!.create({name:"Invalid",fingerprint:{privacy:null as never}}));assert.equal(readdirSync(profilesRoot).length,before);
  check("new Camoufox uses host-eligible defaults; Chromium/legacy stay absent; invalid create leaves no directory");
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch")!;
  try {
    for (const [platform, arch, eligible] of [["darwin", "arm64", true], ["darwin", "x64", false], ["win32", "arm64", false], ["win32", "ia32", false]] as const) {
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
      Object.defineProperty(process, "arch", { ...archDescriptor, value: arch });
      const created = pm.create({ name: `Default ${platform}/${arch}`, engine: "camoufox" });
      assert.deepEqual(created.fingerprint.privacy, eligible ? { schemaVersion: 1, webrtc: "disabled" } : undefined);
      const explicit = pm.create({ name: `Explicit ${platform}/${arch}`, engine: "camoufox", fingerprint: { privacy: fixed } });
      assert.deepEqual(pm.get(explicit.id)!.fingerprint.privacy, fixed);
    }
  } finally {
    Object.defineProperty(process, "platform", platformDescriptor);
    Object.defineProperty(process, "arch", archDescriptor);
  }
  check("host-contract simulation: macOS arm64 gets the verified WebRTC default, unverified platforms get none, and explicit persisted requests remain intact; not native Mac evidence");
  let updated=pm.update(custom.id,{fingerprint:reconcileFingerprint(custom.fingerprint,{localeId:"en-US"})});assert.deepEqual(updated.fingerprint.privacy,fixed);
  updated=pm.update(custom.id,{fingerprint:{privacy:{schemaVersion:1,fonts:{mode:"engine-default"},webrtc:"disabled"}}});assert.equal(updated.fingerprint.privacy?.webrtc,"disabled");
  updated=pm.update(custom.id,{fingerprint:{privacy:{schemaVersion:1,fonts:{mode:"engine-default"}}}});assert.equal(updated.fingerprint.privacy?.webrtc,undefined);
  assert.throws(()=>pm!.update(custom.id,{privacyState:{state:"applied"}} as never),/PRIVACY_METADATA_READ_ONLY/);
  check("persistent updates preserve omitted privacy and reject injected runtime outcome metadata");

  const raw=new Database(dbPath);
  raw.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify({...legacy.fingerprint,privacy:{schemaVersion:99,webrtc:"real"}}),legacy.id);raw.close();
  assert.equal(pm.get(legacy.id)?.privacyDiagnostic,"PRIVACY_INVALID");assert.equal(pm.list().find(x=>x.id===legacy.id)?.privacyDiagnostic,"PRIVACY_INVALID");
  invalid(()=>parseBrowserPrivacyPolicy(pm!.get(legacy.id)!.fingerprint.privacy));
  invalid(()=>pm!.update(legacy.id,{name:"No fallback"}));
  updated=pm.update(legacy.id,{fingerprint:{privacy:{schemaVersion:1,webrtc:"disabled"}}});assert.equal(updated.privacyDiagnostic,undefined);
  check("corrupt stored policies remain listable/repairable, are not silently erased, and reject unrelated rewrites");

  const archive=join(root,"privacy.mzar"),importRoot=join(root,"imported");
  await exportProfile({...custom,privacyState:{state:"applied",engine:"camoufox",checkedAt:"test"}},"test-only",archive);
  const restored=await importProfile(archive,"test-only",importRoot);
  assert.deepEqual(restored.fingerprint.privacy,fixed);assert.equal(restored.privacyState,undefined);assert.equal(restored.privacyDiagnostic,undefined);
  const legacyArchive=join(root,"legacy.mzar");
  await exportProfile({...custom,id:"legacy-archive",fingerprint:defaultFingerprint("legacy")},"test-only",legacyArchive);
  const old=await importProfile(legacyArchive,"test-only",importRoot);assert.equal(old.fingerprint.privacy,undefined);
  pm.insertImported({...old,engine:"camoufox"});assert.equal(pm.get(old.id)?.fingerprint.privacy,undefined);
  check("archive round trip keeps requested policy, excludes outcomes, and imports old Camoufox data without new defaults");

  const source=readFileSync(archive),salt=source.subarray(6,22),iv=source.subarray(22,34),key=scryptSync("test-only",salt,32);
  const decipher=createDecipheriv("aes-256-gcm",key,iv);decipher.setAuthTag(source.subarray(source.length-16));
  const plain=Buffer.concat([decipher.update(source.subarray(34,source.length-16)),decipher.final()]);
  const oldLength=plain.readUInt32BE(0),manifest=JSON.parse(plain.subarray(4,4+oldLength).toString("utf8"));
  manifest.profile.fingerprint.privacy={schemaVersion:2,webrtc:"real"};
  const body=Buffer.from(JSON.stringify(manifest)),length=Buffer.alloc(4);length.writeUInt32BE(body.length);
  const cipher=createCipheriv("aes-256-gcm",key,iv),enc=Buffer.concat([cipher.update(Buffer.concat([length,body,plain.subarray(4+oldLength)])),cipher.final()]);
  const damaged=join(root,"invalid-policy.mzar");writeFileSync(damaged,Buffer.concat([source.subarray(0,34),enc,cipher.getAuthTag()]));
  const rejectRoot=join(root,"must-not-extract");await assert.rejects(importProfile(damaged,"test-only",rejectRoot),/PRIVACY_INVALID/);assert.equal(existsSync(rejectRoot),false);
  check("invalid policy archive is rejected before extracting profile files");

  ({server}=createMultizenMcpServer({profileManager:pm,browserDriver:new MockBrowserDriver()}));
  const [one,two]=InMemoryTransport.createLinkedPair();client=new Client({name:"privacy-model-tests",version:"1"});await server.connect(two);await client.connect(one);
  const tools=(await client.listTools()).tools;
  for(const name of ["create_profile","update_profile"]){const schema=tools.find(t=>t.name===name)!.inputSchema;const serialized=JSON.stringify(schema);assert.ok(serialized.includes('"privacy"'));assert.ok(serialized.includes(FONT_PRESET_REVISION));assert.ok(serialized.includes(FONT_PRESET_REVISION_MACOS));}
  const response=await client.callTool({name:"create_profile",arguments:{name:"MCP Privacy",fingerprint:{privacy:fixed}}});assert.notEqual(response.isError,true);
  const value=JSON.parse((response.content as {text:string}[])[0]!.text);assert.deepEqual(value.fingerprint.privacy,fixed);assert.equal(value.fingerprint.privacyState,undefined);
  const result=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{localeId:"en-US",privacy:{schemaVersion:1,fonts:{mode:"engine-default"},webrtc:"disabled"}}}});assert.notEqual(result.isError,true);
  assert.equal(pm.get(value.id)?.fingerprint.privacy?.webrtc,"disabled");
  for(const privacy of [null,{schemaVersion:1,webrtc:"true"},{schemaVersion:1,fonts:{mode:"engine-default",nativeFlag:"x"}}]){
    const rejected=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{privacy}}});assert.equal(rejected.isError,true);
  }
  const unknown=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{privacyState:"applied"}}});assert.equal(unknown.isError,true);
  const legacyResult=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{privacy:{schemaVersion:1,fonts:{mode:"engine-default"}}}}});assert.notEqual(legacyResult.isError,true);assert.equal(pm.get(value.id)?.fingerprint.privacy?.webrtc,undefined);
  check("actual MCP schemas/dispatch accept safe choices, honor explicit replacement, reject malformed requests and return saved state only");
  const beforePolicy=pm.get(value.id)!.fingerprint;
  const proxyTimezone=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{timezonePolicy:"proxy"}}});
  assert.notEqual(proxyTimezone.isError,true);
  const policyResult=JSON.parse((proxyTimezone.content as {text:string}[])[0]!.text);
  assert.equal(policyResult.fingerprint.timezonePolicy,"proxy");
  assert.equal(policyResult.fingerprint.identityRevision,beforePolicy.identity!.revision+1);
  assert.equal(pm.get(value.id)!.fingerprint.seed,beforePolicy.seed);
  assert.deepEqual(pm.get(value.id)!.fingerprint.webgl,beforePolicy.webgl);
  const invalidTimezone=await client.callTool({name:"update_profile",arguments:{profile_id:value.id,fingerprint:{timezonePolicy:"silent-fallback"}}});
  assert.equal(invalidTimezone.isError,true);
  check("MCP timezone policy is explicit, rejects unknown modes and preserves hardware/noise while advancing identity revision");
}

app.whenReady().then(async()=>{try{await run();report.result="PASS";}catch(e){report.result="FAIL";report.error=e instanceof Error?e.stack:String(e);}finally{await client?.close();await server?.close();pm?.close();writeFileSync(reportPath,JSON.stringify(report,null,2));app.exit(report.result==="PASS"?0:1);}});
