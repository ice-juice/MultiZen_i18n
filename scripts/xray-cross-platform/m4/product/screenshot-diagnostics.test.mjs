import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,readFile,access,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative,isAbsolute,sep} from 'node:path';
import {captureProductScreenshot,isFontsReadyScreenshotTimeout} from './screenshot-diagnostics.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=','base64');
const timeout=message=>Object.assign(new Error(message??'page.screenshot: Timeout 17000ms exceeded.\nCall log:\n\u001b[2m  - taking page screenshot\u001b[22m\n\u001b[2m  - waiting for fonts to load...\u001b[22m\n'),{name:'TimeoutError'});
async function owned(t) {
  const directory=await realpath(await mkdtemp(join(tmpdir(),'m4-screenshot-')));
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),directory);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(directory,{recursive:true,force:true});});
  return {path:join(directory,'proxy-management.png'),nativePath:join(directory,'proxy-management.native.png'),diagnostics:[],stage:'firefox'};
}
function windowFixture({capture}={}) {
  const calls={evaluate:0,capture:0,dispose:0};
  const window={evaluate:async fn=>{calls.evaluate++;return fn({webContents:{capturePage:async()=>{calls.capture++;
    if(capture)return capture();return {isEmpty:()=>false,getSize:()=>({width:1,height:1}),toPNG:()=>png};}}});},dispose:async()=>{calls.dispose++;}};
  return {window,calls};
}
test('only the exact terminal fonts-ready TimeoutError is classified as recoverable',()=>{
  assert.equal(isFontsReadyScreenshotTimeout(timeout()),true);
  for(const error of [new Error(timeout().message),timeout('page.screenshot: Timeout 17000ms exceeded.\nCall log:\n - taking page screenshot'),
    timeout('page.screenshot: Timeout 17000ms exceeded.\nCall log:\n - waiting for fonts to load...\n - fonts loaded\n - taking page screenshot'),
    timeout('page.click: Timeout 17000ms exceeded.\nCall log:\n - waiting for fonts to load...')])assert.equal(isFontsReadyScreenshotTimeout(error),false);
});
test('normal screenshot keeps its normal path and never invokes Electron fallback',async t=>{
  const options=await owned(t);let selected;
  const result=await captureProductScreenshot({...options,page:{screenshot:async value=>{selected=value;return png;}},application:{browserWindow:()=>assert.fail('Unexpected fallback')}});
  assert.deepEqual(selected,{path:options.path,timeout:17000});assert.equal(result.method,'page.screenshot');assert.deepEqual(options.diagnostics,[]);
  await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
test('known font timeout records diagnostics and captures the exact page through public Electron API',async t=>{
  const options=await owned(t),fixture=windowFixture(),page={screenshot:async()=>{throw timeout();}};
  const application={browserWindow:async requested=>{assert.equal(requested,page);return fixture.window;}};
  const result=await captureProductScreenshot({...options,page,application});
  assert.equal(options.diagnostics.length,1);assert.equal(result.status,'FONTS_READY_TIMEOUT');assert.equal(result.native.status,'CAPTURED');
  assert.equal(result.budgetMs,20000);assert.equal(result.primary.timeoutMs,17000);assert.equal(result.native.file,'proxy-management.native.png');
  assert.match(result.native.sha256,/^[a-f0-9]{64}$/);assert.ok((await readFile(options.nativePath)).equals(png));
  assert.deepEqual(fixture.calls,{evaluate:1,capture:1,dispose:1});await assert.rejects(()=>access(options.path),{code:'ENOENT'});
});
test('unknown primary screenshot errors propagate unchanged without diagnostic recovery',async t=>{
  const options=await owned(t);
  for(const failure of [new Error('Target page, context or browser has been closed'),timeout('page.screenshot: Timeout 17000ms exceeded.\n - taking page screenshot')]) {
    await assert.rejects(()=>captureProductScreenshot({...options,page:{screenshot:async()=>{throw failure;}},application:{browserWindow:()=>assert.fail('Unknown error must not recover')}}),error=>error===failure);
  }
  assert.deepEqual(options.diagnostics,[]);
});
test('unknown native capture failure is recorded and rethrown without hiding it',async t=>{
  const options=await owned(t),failure=new Error('Native capture failed with fixture-secret'),fixture=windowFixture({capture:async()=>{throw failure;}});
  await assert.rejects(()=>captureProductScreenshot({...options,page:{screenshot:async()=>{throw timeout();}},application:{browserWindow:async()=>fixture.window},
    redact:value=>String(value).replaceAll('fixture-secret','[redacted]')}),error=>error===failure);
  assert.equal(options.diagnostics[0].native.status,'FAILED');assert.ok(!options.diagnostics[0].native.error.includes('fixture-secret'));
  assert.equal(fixture.calls.dispose,1);await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
test('native capture timeout returns within the shared budget and a late result cannot write or mutate evidence',{timeout:2000},async t=>{
  const options=await owned(t);let release,disposed=0;
  const pending=new Promise(yes=>{release=yes;}),window={evaluate:()=>pending,dispose:async()=>{disposed++;}};
  const started=performance.now();const result=await captureProductScreenshot({...options,budgetMs:100,nativeReserveMs:40,
    page:{screenshot:async()=>{throw timeout();}},application:{browserWindow:async()=>window}});
  assert.equal(result.native.status,'CAPTURE_DEADLINE_EXHAUSTED');assert.ok(performance.now()-started<500);
  const before=structuredClone(result);release({width:1,height:1,data:png.toString('base64')});await new Promise(setImmediate);
  assert.equal(disposed,1);assert.deepEqual(result,before);await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
test('a late BrowserWindow handle is released without beginning another capture',{timeout:2000},async t=>{
  const options=await owned(t),fixture=windowFixture();let release;
  const pending=new Promise(yes=>{release=yes;});
  const result=await captureProductScreenshot({...options,budgetMs:100,nativeReserveMs:40,page:{screenshot:async()=>{throw timeout();}},application:{browserWindow:()=>pending}});
  assert.equal(result.native.status,'CAPTURE_DEADLINE_EXHAUSTED');release(fixture.window);await new Promise(setImmediate);
  assert.deepEqual(fixture.calls,{evaluate:0,capture:0,dispose:1});await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
test('primary elapsed time reduces the native allowance instead of adding a second timeout',{timeout:2000},async t=>{
  const options=await owned(t);let release;
  const pending=new Promise(yes=>{release=yes;}),window={evaluate:()=>pending,dispose:async()=>{}};
  const result=await captureProductScreenshot({...options,budgetMs:100,nativeReserveMs:40,
    page:{screenshot:async()=>{await new Promise(yes=>setTimeout(yes,80));throw timeout();}},application:{browserWindow:async()=>window}});
  assert.equal(result.native.status,'CAPTURE_DEADLINE_EXHAUSTED');assert.ok(result.native.timeoutMs<40);
  release({width:1,height:1,data:png.toString('base64')});await new Promise(setImmediate);await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
test('original capture budget cannot be increased and malformed native images are not accepted',async t=>{
  const options=await owned(t),fixture=windowFixture();
  await assert.rejects(()=>captureProductScreenshot({...options,budgetMs:20001,page:{},application:{}}),/PRODUCT_SCREENSHOT_BUDGET_INVALID/);
  await assert.rejects(()=>captureProductScreenshot({...options,nativeReserveMs:3001,page:{},application:{}}),/PRODUCT_SCREENSHOT_BUDGET_INVALID/);
  fixture.window.evaluate=async()=>({width:1,height:1,data:Buffer.from('not png').toString('base64')});
  await assert.rejects(()=>captureProductScreenshot({...options,page:{screenshot:async()=>{throw timeout();}},application:{browserWindow:async()=>fixture.window}}),/PRODUCT_NATIVE_SCREENSHOT_INVALID_PNG/);
  assert.equal(options.diagnostics[0].native.status,'FAILED');await assert.rejects(()=>access(options.nativePath),{code:'ENOENT'});
});
