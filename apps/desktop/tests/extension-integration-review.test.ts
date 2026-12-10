import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {EventEmitter} from "node:events";
import {readFileSync} from "node:fs";

const seam=vi.hoisted(()=>({launch:vi.fn(),identity:vi.fn(),verify:vi.fn(),stopped:vi.fn()}));
vi.mock("electron",()=>({app:{getPath:()=>"C:/synthetic"}}));
vi.mock("node:child_process",()=>({spawn:vi.fn(),execFile:(_file:unknown,...args:any[])=>{args[args.length-1](null,"","");}}));
vi.mock("@multizen/profile-manager",()=>({fingerprintSource:(value:unknown)=>value}));
vi.mock("@multizen/cdp-driver",()=>({CdpSession:class{}}));
vi.mock("../src/main/engineRegistry",()=>({EngineRegistry:class{},isChromiumEngine:(engine:string)=>engine==="cloakbrowser"}));
vi.mock("../src/main/firefoxFingerprint",()=>({camoufoxConfigForProfile:()=>({})}));
vi.mock("../src/main/kernel/KernelPackage",()=>({kernelError:(code:string)=>Object.assign(new Error(code),{errorCode:code})}));
vi.mock("../src/main/cdpReadiness",()=>({waitForCdpSessionReady:vi.fn()}));
vi.mock("../src/main/extensions/companion",()=>({companionDir:()=>undefined}));
vi.mock("../src/main/extensions/extensionStore",()=>({resolveLoadDir:()=>"synthetic"}));
vi.mock("../src/main/search/chromiumSearch",()=>({applyChromiumSearchProvider:vi.fn()}));
vi.mock("../src/main/chromiumIdentity",()=>({assertChromiumProtocolVersion:vi.fn(),chromiumFingerprintSeed:()=>"12345",chromiumIdentityKernelKey:vi.fn(),equivalentLocale:()=>true,fingerprintStartupError:(code:string)=>new Error(code),readChromiumIdentityVersion:vi.fn(),resolveChromiumGeography:vi.fn(),verifyChromiumNativeLocale:vi.fn()}));
vi.mock("playwright-core",()=>({firefox:{launchPersistentContext:seam.launch}}));
vi.mock("@multizen/browser-automation/execution",()=>({AutomationExecutionError:class extends Error{}}));
vi.mock("../src/main/proxyGeo",()=>({probeProxyGeo:vi.fn()}));
vi.mock("../src/main/privacy/managedPreferences",()=>({prepareManagedPrivacyPreferences:vi.fn(async()=>{})}));
vi.mock("../src/main/socks5Bridge",()=>({startBridgeForProfile:vi.fn(),stopBridgeForProfile:vi.fn(async()=>{})}));
vi.mock("../src/main/startPage",()=>({sanitizeStartUrl:()=>"about:blank"}));
vi.mock("../src/main/extensions/ExtensionProfileGuard",()=>({assertExtensionProfileStopped:seam.stopped}));
vi.mock("../src/main/extensions/ExtensionRuntime",()=>({withFirefoxObserverEnvironment:(env:unknown)=>env}));
vi.mock("../src/main/privacy/browserPrivacy",()=>({
  beginPrivacyApplication:vi.fn(),resolvePrivacyLaunch:()=>({}),privacyNeedsProxyCountry:()=>false,
  camoufoxPrivacyInput:()=>({}),camoufoxPrivacyPrefs:()=>({}),camoufoxDefaultFontPrefs:()=>({}),
  camoufoxPrivacyEnvironment:(env:unknown)=>env,verifyPrivacyKernel:async()=>"fixture",
  verifyAppliedPrivacy:async()=>{},completePrivacyApplication:()=>({}),failPrivacyApplication:vi.fn(),getPrivacyApplication:()=>({}),
}));
vi.mock("../src/main/camoufoxIdentity",()=>({
  prepareCamoufoxIdentityLaunch:seam.identity,verifyCamoufoxIdentity:seam.verify,
  decodeCamoufoxConfig:()=>({}),encodeCamoufoxConfig:(_:unknown,env:unknown)=>env,
  describeCamoufoxIdentityKernel:async()=>({identity:"fixture"}),
}));
vi.mock("../src/main/search/camoufoxSearch",()=>({
  prepareCamoufoxSearch:async()=>({result:{state:"unmanaged"},finish:async()=>({state:"unmanaged"})}),
  resolveAdoptedCamoufoxSearchCandidate:async()=>undefined,assertCamoufoxSearchLaunchPath:()=>{},
}));
import {FirefoxBrowserDriver} from "../src/main/FirefoxBrowserDriver";
import {ChromiumBrowserDriver} from "../src/main/ChromiumBrowserDriver";
import {updateProfileWithExtensions} from "../src/main/extensions/updateProfile";
import {EngineRouter} from "../src/main/engineRouter";
import {join} from "node:path";

function deferred(){let resolve!:(value?:unknown)=>void;const promise=new Promise<unknown>(done=>{resolve=done});return {promise,resolve};}
class Context extends EventEmitter{
  page={goto:vi.fn(async()=>{}),isClosed:()=>false};
  pages=()=>[this.page];
  browser=()=>({version:()=>"152.0.4"});
  close=vi.fn(async()=>{this.emit("close");});
}
function harness(){
  const profile={id:"review-profile",engine:"camoufox",dataDir:"C:/synthetic/review-profile",name:"Review",fingerprint:{timezone:"America/New_York",timezonePolicy:"fixed",identity:{revision:1}}};
  const contexts:Context[]=[],prepared:Array<{profileId:string;runSessionId:string;observerDirectory:string;firefoxPreferences:Record<string,unknown>;finish:ReturnType<typeof vi.fn>;close:ReturnType<typeof vi.fn>}>=[];
  const runtime={closeProfile:vi.fn(async()=>{}),prepare:vi.fn(async()=>{
    const run={profileId:profile.id,runSessionId:"run-"+prepared.length,observerDirectory:"synthetic-observer",firefoxPreferences:{},finish:vi.fn(async()=>({state:"loaded"})),close:vi.fn(async()=>{})};
    prepared.push(run);return run;
  })};
  seam.launch.mockImplementation(async()=>{const context=new Context();contexts.push(context);return context;});
  seam.identity.mockImplementation(async()=>({options:{headless:true,executablePath:"synthetic-firefox.exe",env:{}},snapshot:{kernelIdentity:"fixture",config:{},identityRevision:1},needsSave:false}));
  const pm={ensureFingerprintIdentity:()=>profile,get:()=>profile,markOpened:vi.fn(),saveEngineFingerprintSnapshot:vi.fn()};
  const driver=new FirefoxBrowserDriver({profileManager:pm as never,extensionRuntime:runtime as never,browserDataDir:()=>profile.dataDir});
  const events:unknown[]=[];driver.on("running-changed",event=>events.push(event));
  return {driver,contexts,prepared,runtime,events,profile};
}
const cleanups:Array<()=>void>=[];
beforeEach(()=>{vi.clearAllMocks();seam.stopped.mockResolvedValue(undefined);seam.verify.mockResolvedValue(undefined);});
afterEach(()=>{for(const fn of cleanups.splice(0))fn();vi.useRealTimers();});
function ownTimers(driver:FirefoxBrowserDriver){cleanups.push(()=>{for(const record of (driver as any).running.values())clearInterval(record.windowWatcher);});}
const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};

describe("independent extension and identity lifecycle integration review",()=>{
  it("does not release another run when identity preparation fails before this launch acquires extensions",async()=>{
    const h=harness();ownTimers(h.driver);seam.identity.mockRejectedValueOnce(new Error("identity preflight rejected"));
    await expect(h.driver.launch(h.profile.id)).rejects.toThrow();
    expect(h.prepared).toHaveLength(0);expect(h.runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("retains prepared artifacts when failed initialization cannot confirm browser termination",async()=>{
    const h=harness();ownTimers(h.driver);
    seam.launch.mockImplementationOnce(async()=>{const c=new Context();c.close.mockRejectedValue(new Error("context refused shutdown"));h.contexts.push(c);return c;});
    seam.verify.mockRejectedValueOnce(new Error("identity mismatch"));
    seam.stopped.mockRejectedValue(new Error("EXT_SOURCE_BUSY"));
    await expect(h.driver.launch(h.profile.id)).rejects.toThrow();
    expect(h.contexts[0]!.close).toHaveBeenCalled();
    expect(h.prepared[0]!.close).not.toHaveBeenCalled();expect(h.runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("releases only this launch after initialization fails and browser termination is confirmed",async()=>{
    const h=harness();ownTimers(h.driver);seam.verify.mockRejectedValueOnce(new Error("identity mismatch"));
    await expect(h.driver.launch(h.profile.id)).rejects.toThrow();
    expect(seam.stopped).toHaveBeenCalledWith(h.profile.dataDir);
    expect(h.prepared[0]!.close).toHaveBeenCalledTimes(1);expect(h.runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("waits for confirmed termination and its own lease cleanup before reporting explicit close complete",async()=>{
    const h=harness();ownTimers(h.driver);await h.driver.launch(h.profile.id);
    const guard=deferred(),release=deferred();seam.stopped.mockImplementationOnce(()=>guard.promise);
    h.prepared[0]!.close.mockImplementationOnce(()=>release.promise);
    let done=false;const closing=h.driver.close(h.profile.id).then(()=>{done=true;});await flush();
    expect(done).toBe(false);expect(h.prepared[0]!.close).not.toHaveBeenCalled();
    expect(h.events.filter((e:any)=>e.kind==="closed")).toHaveLength(0);
    guard.resolve();await flush();expect(done).toBe(false);expect(h.prepared[0]!.close).toHaveBeenCalledTimes(1);
    release.resolve();await closing;
    expect(h.driver.isRunning(h.profile.id)).toBe(false);expect(h.runtime.closeProfile).not.toHaveBeenCalled();
    expect(h.events.filter((e:any)=>e.kind==="closed")).toHaveLength(1);
  });
  it("ignores a delayed old context close after a replacement run has started",async()=>{
    const h=harness();ownTimers(h.driver);await h.driver.launch(h.profile.id);await h.driver.close(h.profile.id);
    await h.driver.launch(h.profile.id);expect(h.prepared).toHaveLength(2);
    h.contexts[0]!.emit("close");await flush();
    expect(h.driver.isRunning(h.profile.id)).toBe(true);
    expect(h.prepared[1]!.close).not.toHaveBeenCalled();expect(h.prepared[0]!.close).toHaveBeenCalledTimes(1);
    expect(h.runtime.closeProfile).not.toHaveBeenCalled();
    expect(h.events.filter((e:any)=>e.kind==="closed")).toHaveLength(1);
    await h.driver.close(h.profile.id);
  });
  it("retains runtime ownership on an external close whose processes still own the directory",async()=>{
    const h=harness();ownTimers(h.driver);await h.driver.launch(h.profile.id);
    seam.stopped.mockRejectedValueOnce(new Error("EXT_SOURCE_BUSY"));h.contexts[0]!.emit("close");await flush();
    expect(h.driver.isRunning(h.profile.id)).toBe(true);
    expect(h.prepared[0]!.close).not.toHaveBeenCalled();expect(h.runtime.closeProfile).not.toHaveBeenCalled();
    expect(h.events.filter((e:any)=>e.kind==="closed")).toHaveLength(0);
    seam.stopped.mockResolvedValue(undefined);await h.driver.close(h.profile.id);
  });
  it("Chromium preflight failure never closes an existing profile-scoped extension run",async()=>{
    const runtime={closeProfile:vi.fn(async()=>{})};
    const driver=new ChromiumBrowserDriver({profileManager:{get:()=>null} as never,extensionRuntime:runtime as never,getDefaultEngine:()=>"cloakbrowser",engineRegistry:{} as never,extensionStoreRoot:"synthetic"});
    (driver as any).launchWithExtensions=async()=>{throw new Error("preflight failed");};
    await expect(driver.launch("chrome-review")).rejects.toThrow("preflight failed");
    expect(runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("Chromium delayed launch-error cleanup closes the captured run, not a replacement runtime",async()=>{
    const profile={id:"chrome-review",dataDir:"C:/synthetic/chrome",engine:"cloakbrowser"};
    const runtime={closeProfile:vi.fn(async()=>{})},old={close:vi.fn(async()=>{})},replacement={close:vi.fn(async()=>{})};
    const driver=new ChromiumBrowserDriver({profileManager:{get:()=>profile} as never,extensionRuntime:runtime as never,getDefaultEngine:()=>"cloakbrowser",engineRegistry:{} as never,extensionStoreRoot:"synthetic"});
    (driver as any).launchWithExtensions=async(_id:string,onPrepared?:(run:unknown)=>void)=>{onPrepared?.(old);throw new Error("startup error");};
    const gate=deferred();seam.stopped.mockImplementationOnce(()=>gate.promise);
    const result=driver.launch(profile.id).catch(error=>error);await flush();expect(old.close).not.toHaveBeenCalled();
    runtime.closeProfile.mockImplementation(async()=>{await replacement.close();});
    gate.resolve();expect(await result).toBeInstanceOf(Error);
    expect(old.close).toHaveBeenCalledTimes(1);expect(replacement.close).not.toHaveBeenCalled();
    expect(runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("Chromium failed process-ownership check preserves the running record and artifact lease",async()=>{
    vi.spyOn(process,"kill").mockImplementation(()=>{throw Object.assign(new Error("synthetic process already exited"),{code:"ESRCH"});});
    const runtime={closeProfile:vi.fn(async()=>{})},prepared={close:vi.fn(async()=>{})};
    const driver=new ChromiumBrowserDriver({profileManager:{} as never,extensionRuntime:runtime as never,getDefaultEngine:()=>"cloakbrowser",engineRegistry:{} as never,extensionStoreRoot:"synthetic"});
    const record={pid:99999999,automationAbort:new AbortController(),windowWatcher:setInterval(()=>{},60000),browserDataDir:"C:/synthetic/chrome",session:{close:vi.fn(async()=>{})},extensionLaunch:prepared};
    cleanups.push(()=>clearInterval(record.windowWatcher));(driver as any).running.set("chrome-review",record);
    seam.stopped.mockRejectedValueOnce(new Error("EXT_SOURCE_BUSY"));
    await expect(driver.close("chrome-review")).rejects.toThrow("EXT_SOURCE_BUSY");
    expect(driver.isRunning("chrome-review")).toBe(true);expect(prepared.close).not.toHaveBeenCalled();expect(runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("Chromium external-exit finalizer retains ownership until both process guard and captured lease settle",async()=>{
    const runtime={closeProfile:vi.fn(async()=>{})},prepared={close:vi.fn(async()=>{})};
    const driver=new ChromiumBrowserDriver({profileManager:{} as never,extensionRuntime:runtime as never,getDefaultEngine:()=>"cloakbrowser",engineRegistry:{} as never,extensionStoreRoot:"synthetic"});
    const record={browserDataDir:"C:/synthetic/chrome",extensionLaunch:prepared},events:any[]=[];(driver as any).running.set("chrome-review",record);driver.on("running-changed",event=>events.push(event));
    const guard=deferred(),lease=deferred();seam.stopped.mockImplementationOnce(()=>guard.promise);prepared.close.mockImplementationOnce(()=>lease.promise);
    const closing=(driver as any).finalizeExternalExit("chrome-review",record);
    expect((driver as any).finalizeExternalExit("chrome-review",record)).toBe(closing);await flush();
    expect(driver.isRunning("chrome-review")).toBe(true);expect(events).toHaveLength(0);expect(prepared.close).not.toHaveBeenCalled();
    guard.resolve();await flush();expect(driver.isRunning("chrome-review")).toBe(true);expect(prepared.close).toHaveBeenCalledTimes(1);
    lease.resolve();await closing;expect(driver.isRunning("chrome-review")).toBe(false);expect(events).toEqual([{kind:"closed",profileId:"chrome-review",reason:"external-exit"}]);expect(runtime.closeProfile).not.toHaveBeenCalled();
  });
  it("Chromium external-exit refusal remains retryable and its late finalizer cannot clear a replacement owner",async()=>{
    const driver=new ChromiumBrowserDriver({profileManager:{} as never,getDefaultEngine:()=>"cloakbrowser",engineRegistry:{} as never,extensionStoreRoot:"synthetic"});
    const old={browserDataDir:"C:/synthetic/chrome",extensionLaunch:{close:vi.fn(async()=>{})}},replacement={extensionLaunch:{close:vi.fn(async()=>{})}},events:any[]=[];
    (driver as any).running.set("chrome-review",old);driver.on("running-changed",event=>events.push(event));seam.stopped.mockRejectedValueOnce(new Error("EXT_SOURCE_BUSY"));
    await expect((driver as any).finalizeExternalExit("chrome-review",old)).rejects.toThrow("EXT_SOURCE_BUSY");await flush();expect(driver.isRunning("chrome-review")).toBe(true);expect(old.extensionLaunch.close).not.toHaveBeenCalled();expect(events).toHaveLength(0);
    const gate=deferred();seam.stopped.mockImplementationOnce(()=>gate.promise);const retry=(driver as any).finalizeExternalExit("chrome-review",old);await flush();
    (driver as any).running.set("chrome-review",replacement);gate.resolve();await retry;
    expect((driver as any).running.get("chrome-review")).toBe(replacement);expect(replacement.extensionLaunch.close).not.toHaveBeenCalled();expect(old.extensionLaunch.close).toHaveBeenCalledTimes(1);expect(events).toHaveLength(0);
  });
  it("the native Chromium exit callback delegates to the guarded finalizer before reporting stopped",()=>{
    const source=readFileSync(new URL("../src/main/ChromiumBrowserDriver.ts",import.meta.url),"utf8");
    const callback=source.slice(source.indexOf('    child.on("exit", () => {'),source.indexOf('    const privacyState = completePrivacyApplication',source.indexOf('    child.on("exit", () => {')));
    expect(callback).toContain('if (this.running.get(profileId) !== record) return');
    expect(callback).toContain('this.finalizeExternalExit(profileId, record)');
    expect(callback).not.toContain('this.running.delete');expect(callback).not.toContain('kind: "closed"');
  });
});

describe("profile update across asynchronous extension validation",()=>{
  function editing(){
    let profile:any={id:"edit-profile",engine:"cloakbrowser",extensions:[],extensionsRevision:3,fingerprint:{identity:{revision:7}}};
    let running=false,launching=false,busy=false,defaultEngine:any="cloakbrowser";
    const gate=deferred(),reached=deferred();
    const update=vi.fn((id:string,patch:any)=>({...profile,...patch}));
    const validate=vi.fn(async()=>{reached.resolve();await gate.promise;});
    const deps={profileManager:{get:()=>profile,update},extensionsService:{withStoreCommit:async(fn:()=>Promise<any>)=>fn(),validateBindingsForEngine:validate},browserDriver:{isRunning:()=>running,isLaunching:()=>launching,isExtensionBusy:()=>busy},getDefaultEngine:()=>defaultEngine};
    return {deps,gate,reached,update,validate,set:(value:any)=>{profile=value;},get:()=>profile,state:(value:{running?:boolean;launching?:boolean;busy?:boolean;defaultEngine?:string})=>{running=value.running??running;launching=value.launching??launching;busy=value.busy??busy;defaultEngine=value.defaultEngine??defaultEngine;}};
  }
  it.each(["running","launching","busy"] as const)("rejects an engine switch when %s begins while validation is pending",async state=>{
    const h=editing();const result=updateProfileWithExtensions(h.deps as never,"edit-profile",{engine:"camoufox"}).catch(e=>e);
    await h.reached.promise;h.state({[state]:true});h.gate.resolve();
    expect(await result).toMatchObject({errorCode:"PROFILE_RUNNING_ENGINE_CHANGE"});expect(h.update).not.toHaveBeenCalled();
  });
  it.each(["engine","extensionsRevision","defaultEngine","deleted"] as const)("rejects stale validation after concurrent %s change",async field=>{
    const h=editing();const result=updateProfileWithExtensions(h.deps as never,"edit-profile",{extensions:[],expectedExtensionsRevision:3}).catch(e=>e);
    await h.reached.promise;
    if(field==="defaultEngine")h.state({defaultEngine:"camoufox"});
    else if(field==="deleted")h.set(null);
    else h.set({...h.get(),[field]:field==="engine"?"camoufox":4});
    h.gate.resolve();expect(await result).toMatchObject({errorCode:field==="deleted"?"PROFILE_NOT_FOUND":"EXT_CONFIG_CONFLICT"});expect(h.update).not.toHaveBeenCalled();
  });
  it("allows same-engine running edits and passes the caller's fingerprint revision to SQLite CAS",async()=>{
    const h=editing();h.state({running:true});
    const patch={engine:"cloakbrowser" as const,notes:"edited while running"};
    const result=updateProfileWithExtensions(h.deps as never,"edit-profile",patch,7);
    await h.reached.promise;h.gate.resolve();await result;
    expect(h.update).toHaveBeenCalledWith("edit-profile",patch,{expectedFingerprintRevision:7});
  });
  it("validates an explicit null engine against the app default that will actually run",async()=>{
    const h=editing();h.state({defaultEngine:"camoufox"});
    const result=updateProfileWithExtensions(h.deps as never,"edit-profile",{engine:null});
    await h.reached.promise;h.gate.resolve();await result;
    expect(h.validate).toHaveBeenCalledWith([],"camoufox");
  });
});

describe("router retained initialization ownership",()=>{
  it("blocks relaunch, export reservation and engine updates until a retained failed startup is confirmed stopped",async()=>{
    let active=true;const profile={id:"retained-profile",engine:"camoufox",dataDir:"C:/synthetic/retained-profile"};
    const runtime={activeEngine:vi.fn(()=>active?"cloakbrowser":undefined),isEngineInUse:(engine:string)=>active&&engine==="cloakbrowser",closeProfile:vi.fn(async()=>{active=false;})};
    const chromium=Object.assign(new EventEmitter(),{launch:vi.fn(),close:vi.fn(),isRunning:()=>false});
    const network={release:vi.fn(async()=>{})};
    const router=new EngineRouter({profileManager:{get:()=>profile} as never,engineRegistry:{get:vi.fn()} as never,getDefaultEngine:()=>"camoufox",chromiumDriver:chromium as never,extensionRuntime:runtime as never,networkService:network as never});
    const events:any[]=[];router.on("running-changed",event=>events.push(event));
    expect(router.isRunning(profile.id)).toBe(true);expect(router.isExtensionBusy(profile.id)).toBe(true);expect(router.isEngineInUse("cloakbrowser")).toBe(true);
    expect(()=>router.reserveStoppedProfile(profile.id)).toThrow("FINGERPRINT_PROFILE_BUSY");
    await expect(router.launch(profile.id)).rejects.toThrow("EXT_SOURCE_BUSY");expect(chromium.launch).not.toHaveBeenCalled();
    seam.stopped.mockRejectedValueOnce(new Error("EXT_SOURCE_BUSY"));await expect(router.close(profile.id)).rejects.toThrow("EXT_SOURCE_BUSY");
    expect(runtime.closeProfile).not.toHaveBeenCalled();expect(network.release).not.toHaveBeenCalled();expect(events).toHaveLength(0);expect(router.isRunning(profile.id)).toBe(true);
    const gate=deferred();seam.stopped.mockImplementationOnce(()=>gate.promise);const closed=router.close(profile.id);await flush();
    expect(seam.stopped).toHaveBeenLastCalledWith(join(profile.dataDir,"engines","cloakbrowser"));
    expect(()=>router.reserveStoppedProfile(profile.id)).toThrow("FINGERPRINT_PROFILE_BUSY");
    gate.resolve();await closed;await flush();
    expect(runtime.closeProfile).toHaveBeenCalledTimes(1);expect(network.release).toHaveBeenCalledTimes(1);
    expect(router.isRunning(profile.id)).toBe(false);expect(router.isExtensionBusy(profile.id)).toBe(false);expect(router.isEngineInUse("cloakbrowser")).toBe(false);
    expect(events).toEqual([{kind:"closed",profileId:profile.id,reason:"user-close"}]);router.reserveStoppedProfile(profile.id)();
  });
});
