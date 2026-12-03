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
  const observe=(uri,location=targetUrl)=>classifyFailClosed({...input(),extractResponse:response({result:{url:targetUrl,title:'localized error',text:'',coverage:{frames_failed:[]},
    document:{status:'available',uri,location,ready_state:'complete'}}})});
  const uri='about:neterror?e=proxyConnectFailure&u='+encodeURIComponent(targetUrl);
  assert.equal(observe(uri).confirmed,true);
  for(const bad of [uri.replace('proxyConnectFailure','nssFailure2'),uri.replace('proxyConnectFailure','unknownError'),uri.replace('45678','45679'),
    uri+'&u='+encodeURIComponent(targetUrl),'about:neterror','https://example.invalid/neterror?u='+encodeURIComponent(targetUrl)])assert.equal(observe(bad).confirmed,false);
  assert.equal(observe(uri,'about:blank').confirmed,false);
});
test('Firefox title and frame extraction failures never substitute for a machine error identity; Chromium internal error stays recognized',()=>{
  for(const frames_failed of [[],['main']])assert.equal(classifyFailClosed({...input(),extractResponse:response({result:{url:targetUrl,title:'Problem loading page',text:'',coverage:{frames_failed}}})}).confirmed,false);
  assert.equal(classifyFailClosed({...input(),engine:'cloakbrowser',extractResponse:response({result:{url:'chrome-error://chromewebdata/',title:'127.0.0.1',text:''}})}).confirmed,true);
});
test('unavailable document metadata and stale snapshot URLs stay failures even with matching title and quiet origin',()=>{
  const uri='about:neterror?e=proxyConnectFailure&u='+encodeURIComponent(targetUrl);
  for(const value of [
    {url:targetUrl,document:{status:'unavailable',reason:'READ_TIMEOUT',uri,location:targetUrl}},
    {url:'http://website.invalid/',document:{status:'available',uri,location:targetUrl,ready_state:'complete'}},
  ])assert.equal(classifyFailClosed({...input(),extractResponse:response({result:{...value,title:'Problem loading page',text:'',coverage:{frames_failed:[]}}})}).confirmed,false);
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
