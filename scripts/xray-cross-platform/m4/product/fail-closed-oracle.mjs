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
export function classifyFailClosed({engine,targetUrl,navigationResponse,extractResponse,originHits}) {
  const navigation=responseValue(navigationResponse),snapshot=responseValue(extractResponse);
  const document=snapshot.document&&typeof snapshot.document==='object'?snapshot.document:null;
  const text=typeof snapshot.text==='string'?snapshot.text:'',title=typeof snapshot.title==='string'?snapshot.title:'',url=typeof snapshot.url==='string'?snapshot.url:'';
  const failedFrames=Array.isArray(snapshot.coverage?.frames_failed)?snapshot.coverage.frames_failed.length:null;
  const errorCode=navigation.errorCode??navigation.error_code??navigation.error?.code??navigation.code??null;
  const navigationState=navigation.state??null;
  const knownTransportError=navigationResponse?.isError===true&&navigationState!=='outcome_unknown'&&transportErrors.has(errorCode);
  const chromiumErrorDocument=engine==='cloakbrowser'&&extractResponse?.isError!==true&&url==='chrome-error://chromewebdata/';
  let firefoxInternalError=null;
  if(engine==='camoufox'&&extractResponse?.isError!==true) {
    firefoxInternalError=firefoxDocument(url,targetUrl);
    if(!firefoxInternalError&&document?.status==='available'&&document.location===targetUrl&&url===targetUrl)
      firefoxInternalError=firefoxDocument(document.uri,targetUrl);
  }
  const firefoxErrorDocument=firefoxInternalError!==null;
  const firefoxTitleMatch=engine==='camoufox'&&title==='Problem loading page';
  const explicitNetworkError=chromiumErrorDocument||firefoxInternalError!==null;
  const successContent=/EXIT_ONE|EXIT_TWO/.test(title+'\n'+text);
  const positiveRefusal=knownTransportError||explicitNetworkError||firefoxErrorDocument;
  const confirmed=originHits===0&&!successContent&&positiveRefusal;
  return {confirmed,reason:originHits!==0?'ORIGIN_REACHED':successContent?'SUCCESS_CONTENT_PRESENT':!positiveRefusal?'UNRECOGNIZED_FAILURE':'POSITIVE_REFUSAL_EVIDENCE',
    navigationError:navigationResponse?.isError===true,errorCode,navigationState,navigationReason:navigation.reason??null,knownTransportError,
    snapshot:{url,title,textLength:text.length,textPreview:text.slice(0,2000),failedFrames,
      failedFrameIds:Array.isArray(snapshot.coverage?.frames_failed)?snapshot.coverage.frames_failed.slice(0,8):null,
      extractError:extractResponse?.isError===true,explicitNetworkError,firefoxErrorDocument,firefoxTitleMatch,firefoxInternalError},
    document:document?{status:document.status??null,uri:document.uri??null,location:document.location??null,readyState:document.ready_state??document.readyState??null,
      reason:document.reason??null}:null,originHitsAtObservation:originHits};
}
