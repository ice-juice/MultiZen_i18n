import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {mkdir} from 'node:fs/promises';
const require=createRequire(join(process.cwd(),'apps/desktop/package.json'));
const {firefox}=require('playwright-core');
const profile=resolve('.xiaojiu/font-webrtc-preflight/ff-launch-control-'+Date.now());await mkdir(profile,{recursive:true});
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['path','systemroot','windir','systemdrive','userprofile','appdata','localappdata','temp','tmp','programfiles','pathext','lang'].includes(k.toLowerCase())));
let c;
try{c=await firefox.launchPersistentContext(profile,{executablePath:resolve('apps/desktop/release/network-acceptance/engines/camoufox/camoufox.exe'),headless:false,env,viewport:null,timeout:20000});console.log('LAUNCHED',await c.pages()[0].title());}finally{await c?.close()}
