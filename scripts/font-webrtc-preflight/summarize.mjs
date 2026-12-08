import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {readdir,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const root=process.cwd(),require=createRequire(join(root,'apps/desktop/package.json'));
const {JSDOM}=require('jsdom');
const base=resolve('.xiaojiu/font-webrtc-preflight'),output=resolve('docs/audit/evidence/font-webrtc-preflight');
await mkdir(output,{recursive:true});
const identity=JSON.parse(await readFile(join(base,'engine-identity.json'),'utf8'));
const summary={generatedAt:new Date().toISOString(),scope:'Windows x64; isolated profiles, actual local browser binaries, user-supplied SOCKS5 proxy, current application TCP bridge; exploratory launcher tests, not packaged-app acceptance',proxy:'socks5://127.0.0.1:10808',engines:Object.fromEntries(Object.entries(identity).map(([key,value])=>[key,value.files])),runs:[],limits:['No controlled public STUN/TURN server or WAN packet capture; local STUN observations cannot certify Internet transport privacy.','Same-page DataChannel is not a two-device voice/video or TURN acceptance.','Several ping0 runs retained pending/captcha-bound server rows; available client rows remain separately usable.','A Camoufox override combination including empty IPv6 and local-address fields produced SDP errors; IPv4-only config succeeded. The causal field was not isolated.','Early Camoufox baseline launch timed out; later independent runs succeeded. One early masked-open run was interrupted.','One Chromium LAN-STUN run failed loading its local fixture; it is retained as failed, not counted as a privacy pass.','Proxy endpoints returned different and changing egress IPs; a generic GeoIP endpoint does not establish the exit used by every website.','Only statsCollectionVersion=2 correctly reads RTCStatsReport values. Earlier statistics collections are invalid and omitted here.']};
const ipId=ip=>typeof ip==='string'?createHash('sha256').update(ip).digest('hex').slice(0,10):null;
for(const directory of await readdir(base,{withFileTypes:true})){
 if(!directory.isDirectory())continue;
 for(const name of ['chromium-report.json','camoufox-report.json']){
  let report;try{report=JSON.parse(await readFile(join(base,directory.name,name),'utf8'))}catch{continue}
  const geo=report.geoResults?.find(r=>r.result?.ip)?.result;
  for(const mode of report.modes){
   let rows=[];
   if(mode.ping0?.html){const html=await readFile(join(base,directory.name,mode.ping0.html),'utf8');const dom=new JSDOM(html);rows=[...dom.window.document.querySelectorAll('.ed-row')].map(row=>({label:row.querySelector('.ed-row-key')?.textContent.trim(),value:row.querySelector('.ed-row-val')?.textContent.trim(),pending:row.classList.contains('ed-row-pending')})).filter(row=>['中文字体','WebRTC 已禁用','公网 IPv4（WebRTC）','公网 IPv6（WebRTC）','IP 国家 ↔ 中文字体'].includes(row.label));rows=rows.map(row=>({...row,value:/公网 IPv/.test(row.label)&&row.value!=='—'?`address-id:${ipId(row.value)}`:row.value?.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g,value=>'address-id:'+ipId(value))}));dom.window.close()}
   const rtc=mode.rtcPublic;
   const statsValid=rtc?.statsCollectionVersion===2;
   summary.runs.push({run:directory.name,mode:mode.mode,engine:directory.name==='chrome-control'?'ordinary-chrome':report.engine,mainWorld:!!report.mainWorld,executionStatus:mode.error?'failed':mode.finishedAt?'finished':'interrupted',error:mode.error??null,source:'.xiaojiu/font-webrtc-preflight/'+directory.name+'/'+name,geoCountry:geo?.country_code,geoAddressId:ipId(geo?.ip),fontFamiliesMeasured:mode.fonts?.entries.filter(x=>x.present).map(x=>x.name)??null,missingFontMeasured:mode.fonts?.entries.find(x=>x.name==='DefinitelyMissingFont_MZ_94101')?.present??null,rtcApiAvailable:rtc?.available??null,rtcError:rtc?.error??null,candidateTypes:rtc?[...new Set(rtc.candidates.filter(x=>x.type).map(x=>x.type))]:null,candidateAddressIds:rtc?[...new Set(rtc.candidates.filter(x=>x.address&&!x.address.endsWith('.local')).map(x=>ipId(x.address)))]:null,configuredAddressObserved:rtc?rtc.candidates.some(x=>x.address===geo?.ip):null,statsProbeValid:statsValid,statsCount:statsValid?rtc.stats.length:null,statsAddressIds:statsValid?[...new Set(rtc.stats.map(x=>ipId(x.address??x.ip)).filter(Boolean))]:null,controlledStunPacketCount:mode.controlledStunPackets?.length??null,controlledStunPacketsOnPing0:mode.ping0?.controlledStunPackets?.length??null,dataChannelDelivered:mode.dataChannel?mode.dataChannel.received==='multizen-preflight':null,dataChannelError:mode.dataChannel?.error??null,ping0Error:mode.ping0?.error??null,ping0Rows:rows});
  }
 }
}
const rea=JSON.parse(await readFile(join(base,'rea-ping-analysis.json'),'utf8'));
summary.rea={evidenceId:rea.evidence_id,operation:rea.operation,limitations:rea.limitations,source:'.xiaojiu/font-webrtc-preflight/rea-ping-analysis.json'};
await writeFile(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify({runs:summary.runs.length,failedLaunchOrPageRuns:summary.runs.filter(x=>x.error).length,mainWorldRuns:summary.runs.filter(x=>x.mainWorld).length,output:'docs/audit/evidence/font-webrtc-preflight/summary.json'}));
