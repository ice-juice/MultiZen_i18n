/** Optional screenshot recovery only for the observed Playwright fonts-ready timeout. */
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {basename,dirname,extname,join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';

const MAX_PNG_BYTES=8*1024*1024;
const PNG_HEADER=Buffer.from([137,80,78,71,13,10,26,10]);
const withoutAnsi=value=>String(value).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g,'');
export function isFontsReadyScreenshotTimeout(error) {
  if(error?.name!=='TimeoutError'||typeof error.message!=='string')return false;
  const message=withoutAnsi(error.message),lines=message.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  return /^page\.screenshot: Timeout [1-9][0-9]*ms exceeded\./.test(message)
    &&lines.at(-1)?.replace(/^-\s*/,'')==='waiting for fonts to load...';
}
class ScreenshotDiagnosticDeadline extends Error {
  constructor(){super('Optional native screenshot reached the original shared capture deadline');this.name='ScreenshotDiagnosticDeadline';}
}
async function until(promise,milliseconds) {
  if(milliseconds<=0)throw new ScreenshotDiagnosticDeadline();let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new ScreenshotDiagnosticDeadline()),milliseconds);})]);}
  finally{clearTimeout(timer);}
}

export async function captureProductScreenshot({application,page,path,diagnostics,stage,budgetMs=20000,nativeReserveMs=3000,redact=String}) {
  if(!Array.isArray(diagnostics)||!Number.isInteger(budgetMs)||budgetMs<2||budgetMs>20000
    ||!Number.isInteger(nativeReserveMs)||nativeReserveMs<1||nativeReserveMs>=budgetMs||nativeReserveMs>3000)
    throw new Error('PRODUCT_SCREENSHOT_BUDGET_INVALID');
  const target=resolve(path);if(extname(target)!=='.png')throw new Error('PRODUCT_SCREENSHOT_PNG_REQUIRED');
  const started=performance.now(),deadline=started+budgetMs,primaryTimeoutMs=budgetMs-nativeReserveMs;
  try {await page.screenshot({path:target,timeout:primaryTimeoutMs});return {status:'CAPTURED',method:'page.screenshot',file:basename(target)};}
  catch(error) {
    if(!isFontsReadyScreenshotTimeout(error))throw error;
    const message=value=>String(redact(withoutAnsi(value))).slice(0,1800);
    const record={kind:'PRODUCT_SCREENSHOT_DIAGNOSTIC',stage,file:basename(target),status:'FONTS_READY_TIMEOUT',budgetMs,
      primary:{status:'TIMEOUT_WAITING_FONTS',timeoutMs:primaryTimeoutMs,elapsedMs:Math.round(performance.now()-started),error:message(error.message)},
      native:{method:'ElectronApplication.browserWindow(page).webContents.capturePage',status:'NOT_EXECUTED'},
      scope:'Optional image evidence; network assertions, page errors and owned normal cleanup remain required'};
    diagnostics.push(record);
    let acceptCapture=true;
    const remaining=Math.min(nativeReserveMs,deadline-performance.now());
    record.native.timeoutMs=Math.max(0,Math.floor(remaining));
    if(remaining<=0){record.native.status='CAPTURE_DEADLINE_EXHAUSTED';record.elapsedMs=Math.round(performance.now()-started);return record;}
    const work=(async()=>{
      const window=await application.browserWindow(page);
      try {
        if(!acceptCapture)throw new ScreenshotDiagnosticDeadline();
        return await window.evaluate(async value=>{
          const image=await value.webContents.capturePage();
          if(image.isEmpty())throw new Error('PRODUCT_NATIVE_SCREENSHOT_EMPTY');
          const size=image.getSize(),png=image.toPNG();
          if(!size.width||!size.height||png.length>8*1024*1024)throw new Error('PRODUCT_NATIVE_SCREENSHOT_INVALID_SIZE');
          return {width:size.width,height:size.height,data:png.toString('base64')};
        });
      }finally{await window.dispose();}
    })();
    try {
      const captured=await until(work,remaining);acceptCapture=false;
      if(performance.now()>=deadline)throw new ScreenshotDiagnosticDeadline();
      if(typeof captured?.data!=='string'||captured.data.length>Math.ceil(MAX_PNG_BYTES/3)*4)throw new Error('PRODUCT_NATIVE_SCREENSHOT_INVALID_DATA');
      const png=Buffer.from(captured.data,'base64');
      if(png.length<PNG_HEADER.length||png.length>MAX_PNG_BYTES||!png.subarray(0,PNG_HEADER.length).equals(PNG_HEADER))throw new Error('PRODUCT_NATIVE_SCREENSHOT_INVALID_PNG');
      const nativePath=join(dirname(target),basename(target,'.png')+'.native.png');
      // Only a completed, in-budget capture reaches this write. A late Promise
      // settlement cannot write an image or change this diagnostic record.
      await writeFile(nativePath,png,{flag:'wx'});
      record.native={...record.native,status:'CAPTURED',file:basename(nativePath),width:captured.width,height:captured.height,bytes:png.length,
        sha256:createHash('sha256').update(png).digest('hex')};
    }catch(failure) {
      acceptCapture=false;
      if(failure instanceof ScreenshotDiagnosticDeadline)record.native.status='CAPTURE_DEADLINE_EXHAUSTED';
      else {record.native.status='FAILED';record.native.error=message(failure?.message??failure);throw failure;}
    }finally{record.elapsedMs=Math.round(performance.now()-started);}
    return record;
  }
}
