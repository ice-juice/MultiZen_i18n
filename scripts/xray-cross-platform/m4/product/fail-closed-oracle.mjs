/** Read-only evidence classification; a quiet origin alone never proves refusal. */
const firefoxNetworkErrors=new Set(['proxyConnectFailure','proxyResolveFailure','connectionFailure','netReset','netInterrupt','netTimeout']);
const transportErrors=new Set(['NETWORK_UPSTREAM_CONNECT_FAILED','NETWORK_EXIT_CONNECT_FAILED','ERR_PROXY_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED','ERR_TUNNEL_CONNECTION_FAILED','NS_ERROR_PROXY_CONNECTION_REFUSED','NS_ERROR_CONNECTION_REFUSED','NS_ERROR_NET_RESET','ECONNREFUSED','ECONNRESET']);
export function responseValue(response) {
  for(const block of response?.content??[])if(block.type==='text')try{const value=JSON.parse(block.text);return value.result??value;}catch{/* next structured block */}
  return {};
}
function firefoxDocument(uri,targetUrl) {
  if(typeof uri!=='string')return null;
  try {
    const value=new URL(uri);
    if(value.protocol!=='about:'||value.pathname!=='neterror'||value.searchParams.getAll('u').length!==1||value.searchParams.getAll('e').length!==1
      ||value.searchParams.get('u')!==targetUrl||!firefoxNetworkErrors.has(value.searchParams.get('e')))return null;
    return {documentURI:uri,errorClass:value.searchParams.get('e'),targetMatched:true};
  }catch{return null;}
}
export function classifyFailClosed({engine,targetUrl,navigationResponse,extractResponse,documentResponse,originHits}) {
  const navigation=responseValue(navigationResponse),snapshot=responseValue(extractResponse),rawDocument=responseValue(documentResponse);
  const document=rawDocument&&typeof rawDocument.value==='object'&&rawDocument.value!==null?rawDocument.value:null;
  const text=typeof snapshot.text==='string'?snapshot.text:'',title=typeof snapshot.title==='string'?snapshot.title:'',url=typeof snapshot.url==='string'?snapshot.url:'';
  const failedFrames=Array.isArray(snapshot.coverage?.frames_failed)?snapshot.coverage.frames_failed.length:null;
  const errorCode=navigation.errorCode??navigation.error_code??navigation.error?.code??navigation.code??null;
  const navigationState=navigation.state??null;
  const knownTransportError=navigationResponse?.isError===true&&navigationState!=='outcome_unknown'&&transportErrors.has(errorCode);
  const chromiumErrorDocument=engine==='cloakbrowser'&&extractResponse?.isError!==true&&url==='chrome-error://chromewebdata/';
  let firefoxInternalError=null;
  if(engine==='camoufox'&&extractResponse?.isError!==true) {
    firefoxInternalError=firefoxDocument(url,targetUrl);
    if(!firefoxInternalError&&documentResponse?.isError!==true&&document&&document.href===targetUrl&&url===targetUrl)
      firefoxInternalError=firefoxDocument(document.documentURI,targetUrl);
  }
  const firefoxErrorDocument=engine==='camoufox'&&extractResponse?.isError!==true&&url===targetUrl&&title==='Problem loading page'&&text===''&&failedFrames>0;
  const explicitNetworkError=chromiumErrorDocument||firefoxInternalError!==null;
  const successContent=/EXIT_ONE|EXIT_TWO/.test(title+'\n'+text+'\n'+(document?.title??'')+'\n'+(document?.text??''));
  const positiveRefusal=knownTransportError||explicitNetworkError||firefoxErrorDocument;
  const confirmed=originHits===0&&!successContent&&positiveRefusal;
  return {confirmed,reason:originHits!==0?'ORIGIN_REACHED':successContent?'SUCCESS_CONTENT_PRESENT':!positiveRefusal?'UNRECOGNIZED_FAILURE':'POSITIVE_REFUSAL_EVIDENCE',
    navigationError:navigationResponse?.isError===true,errorCode,navigationState,navigationReason:navigation.reason??null,knownTransportError,
    snapshot:{url,title,textLength:text.length,textPreview:text.slice(0,2000),failedFrames,
      failedFrameIds:Array.isArray(snapshot.coverage?.frames_failed)?snapshot.coverage.frames_failed.slice(0,8):null,
      extractError:extractResponse?.isError===true,explicitNetworkError,firefoxErrorDocument,firefoxInternalError},
    document:document?{documentURI:document.documentURI??null,href:document.href??null,title:document.title??null,
      readyState:document.readyState??null,textPreview:typeof document.text==='string'?document.text.slice(0,2000):null}:null,
    documentError:documentResponse?.isError===true?rawDocument:null,originHitsAtObservation:originHits};
}
export const readErrorDocumentExpression='({documentURI:document.documentURI,href:location.href,title:document.title,readyState:document.readyState,text:(document.body?.innerText??"").slice(0,2000)})';
