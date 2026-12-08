// Standalone exploratory probes. No production profile or browser preference is changed.
export async function fontProbe() {
  const names = ['Arial','Times New Roman','Segoe UI','Calibri','SimSun','NSimSun','SimHei','Microsoft YaHei','Microsoft YaHei UI','Microsoft JhengHei','Microsoft JhengHei UI','FangSong','KaiTi','PingFang SC','Heiti SC','Songti SC','Noto Sans CJK SC','WenQuanYi Micro Hei','DefinitelyMissingFont_MZ_94101'];
  const samples = ['mmmmmmmmmmlliWW@#123','中文汉字测试繁體國語'];
  const bases = ['monospace','sans-serif','serif'];
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const span = document.createElement('span');
  Object.assign(span.style,{position:'absolute',fontSize:'72px',whiteSpace:'nowrap',fontWeight:'normal',fontStyle:'normal',letterSpacing:'normal'});
  document.body.append(span);
  const measure = (name, sample, base) => {
    const family = name ? `"${name}",${base}` : base;
    ctx.font = `72px ${family}`;
    span.style.fontFamily = family; span.textContent = sample;
    return {canvas:ctx.measureText(sample).width,dom:span.getBoundingClientRect().width,height:span.getBoundingClientRect().height};
  };
  const baseline = samples.map(sample=>bases.map(base=>measure(null,sample,base)));
  const entries = [];
  for(const name of names) {
    const measures = samples.map(sample=>bases.map(base=>measure(name,sample,base)));
    const present = measures.some((a,i)=>a.some((m,j)=>Math.abs(m.canvas-baseline[i][j].canvas)>0.01||Math.abs(m.dom-baseline[i][j].dom)>0.01));
    let localLoad;
    try { const face = new FontFace(`probe_${entries.length}`,`local("${name}")`); await face.load(); localLoad=true; } catch { localLoad=false; }
    entries.push({name,check:document.fonts.check(`16px "${name}"`),localLoad,present,measures});
  }
  span.remove();
  const workerSource = `onmessage=()=>{const ctx=new OffscreenCanvas(100,100).getContext('2d');const out={};for(const f of ['monospace','SimSun','Microsoft YaHei','PingFang SC','Helvetica','Menlo','Songti SC','DefinitelyMissingFont_MZ_94101']){ctx.font='72px "'+f+'",monospace';out[f]=ctx.measureText('mmmm中文123').width;}postMessage(out)}`;
  let worker;
  try { worker = await new Promise(resolve=>{const url=URL.createObjectURL(new Blob([workerSource],{type:'text/javascript'}));const w=new Worker(url);const end=v=>{w.terminate();URL.revokeObjectURL(url);resolve(v)};const t=setTimeout(()=>end({error:'timeout'}),3000);w.onmessage=e=>{clearTimeout(t);end(e.data)};w.onerror=e=>{clearTimeout(t);end({error:e.message})};w.postMessage(null)}); } catch(e){ worker={error:String(e)}; }
  return {entries,baseline,worker,queryLocalFonts:typeof window.queryLocalFonts,language:navigator.language,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,userAgent:navigator.userAgent};
}

export async function rtcProbe({iceServers=[],timeout=9000}={}) {
  const result={available:typeof RTCPeerConnection==='function',candidates:[],errors:[],states:[]};
  if(!result.available)return result;
  let pc;
  try {
    pc=new RTCPeerConnection({iceServers}); pc.createDataChannel('preflight');
    pc.onicecandidate=e=>{if(e.candidate)result.candidates.push({candidate:e.candidate.candidate,address:e.candidate.address,type:e.candidate.type,protocol:e.candidate.protocol,port:e.candidate.port,relatedAddress:e.candidate.relatedAddress,relatedPort:e.candidate.relatedPort})};
    pc.onicecandidateerror=e=>result.errors.push({code:e.errorCode,text:e.errorText,url:e.url,address:e.address,port:e.port});
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve=>{const timer=setTimeout(resolve,timeout);pc.onicegatheringstatechange=()=>{result.states.push(pc.iceGatheringState);if(pc.iceGatheringState==='complete'){clearTimeout(timer);resolve()}};if(pc.iceGatheringState==='complete'){clearTimeout(timer);resolve()}});
    result.localSdp=pc.localDescription?.sdp;
    const statsReport=await pc.getStats(),statsEntries=[];
    statsReport.forEach(s=>statsEntries.push(s));
    result.statsCollectionVersion=2;
    result.statsEntryCount=statsEntries.length;
    result.statsTypes=[...new Set(statsEntries.map(s=>s.type))];
    result.stats=statsEntries.filter(s=>s.type==='local-candidate').map(s=>({id:s.id,address:s.address,ip:s.ip,port:s.port,protocol:s.protocol,candidateType:s.candidateType,relatedAddress:s.relatedAddress,url:s.url}));
    result.gatheringState=pc.iceGatheringState;
  } catch(e){result.error=String(e);} finally {pc?.close();}
  return result;
}

export async function dataChannelProbe() {
  if(typeof RTCPeerConnection!=='function')return {available:false};
  const a=new RTCPeerConnection(),b=new RTCPeerConnection(),errors=[];
  a.onicecandidate=e=>{if(e.candidate)b.addIceCandidate(e.candidate).catch(e=>errors.push(String(e)))};
  b.onicecandidate=e=>{if(e.candidate)a.addIceCandidate(e.candidate).catch(e=>errors.push(String(e)))};
  const result={available:true,connected:false,received:null,errors};
  let timer;
  const received=new Promise(resolve=>{timer=setTimeout(resolve,7000);b.ondatachannel=e=>{e.channel.onmessage=m=>{result.received=m.data;resolve()}};});
  try {const dc=a.createDataChannel('test');dc.onopen=()=>{result.connected=true;dc.send('multizen-preflight')};await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);await received;result.states=[a.connectionState,b.connectionState];}catch(e){result.error=String(e)}finally{clearTimeout(timer);a.close();b.close()}
  return result;
}
