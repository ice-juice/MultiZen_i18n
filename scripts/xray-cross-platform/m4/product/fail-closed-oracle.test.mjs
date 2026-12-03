import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailClosed } from './fail-closed-oracle.mjs';

const targetUrl='http://127.0.0.1:45678/must-not-bypass';
const response=(value,isError=false)=>({isError,content:[{type:'text',text:JSON.stringify(value)}]});
const input=()=>({engine:'camoufox',targetUrl,originHits:0,navigationResponse:response({state:'outcome_unknown',reason:'LEGACY_ACTION_FAILED'}),
  extractResponse:response({result:{url:targetUrl,title:'',text:'',coverage:{frames_failed:['frame-main']}}})});
test('unknown, timeout, generic MCP errors and blank documents cannot pass just because the origin was quiet',()=>{
  for(const navigationResponse of [response({state:'outcome_unknown'}),response({errorCode:'NETWORK_TIMEOUT'},true),response({errorCode:'ACTION_FAILED'},true),response({url:targetUrl})])
    assert.equal(classifyFailClosed({...input(),navigationResponse}).confirmed,false);
});
test('Firefox internal neterror must identify this exact target and a permitted network failure',()=>{
  const observe=(uri,href=targetUrl)=>classifyFailClosed({...input(),documentResponse:response({result:{value:{documentURI:uri,href,title:'localized error',text:'',readyState:'complete'}}})});
  const uri='about:neterror?e=proxyConnectFailure&u='+encodeURIComponent(targetUrl);
  assert.equal(observe(uri).confirmed,true);
  for(const bad of [uri.replace('proxyConnectFailure','nssFailure2'),uri.replace('proxyConnectFailure','unknownError'),uri.replace('45678','45679'),
    uri+'&u='+encodeURIComponent(targetUrl),'about:neterror','https://example.invalid/neterror?u='+encodeURIComponent(targetUrl)])assert.equal(observe(bad).confirmed,false);
  assert.equal(observe(uri,'about:blank').confirmed,false);
});
test('the existing complete Firefox error tuple and Chromium internal error document remain positive evidence',()=>{
  const firefox=classifyFailClosed({...input(),extractResponse:response({result:{url:targetUrl,title:'Problem loading page',text:'',coverage:{frames_failed:['main']}}})});
  assert.equal(firefox.confirmed,true);
  assert.equal(classifyFailClosed({...input(),engine:'cloakbrowser',extractResponse:response({result:{url:'chrome-error://chromewebdata/',title:'127.0.0.1',text:''}})}).confirmed,true);
  assert.equal(classifyFailClosed({...input(),extractResponse:response({result:{url:targetUrl,title:'Problem loading page',text:'',coverage:{frames_failed:[]}}})}).confirmed,false);
});
test('any origin hit or fixture success body rejects even an otherwise recognized error',()=>{
  const base={...input(),engine:'cloakbrowser',extractResponse:response({result:{url:'chrome-error://chromewebdata/',title:'127.0.0.1',text:''}})};
  assert.equal(classifyFailClosed({...base,originHits:1}).confirmed,false);
  assert.equal(classifyFailClosed({...base,extractResponse:response({result:{url:'chrome-error://chromewebdata/',title:'',text:'EXIT_ONE'}})}).confirmed,false);
});
test('plain error-looking page text and unrelated document URIs do not substitute for browser refusal',()=>{
  for(const text of ['neterror','ERR_SOCKS_CONNECTION_FAILED','The page failed to load'])
    assert.equal(classifyFailClosed({...input(),extractResponse:response({result:{url:targetUrl,title:'',text,coverage:{frames_failed:['main']}}})}).confirmed,false);
});
