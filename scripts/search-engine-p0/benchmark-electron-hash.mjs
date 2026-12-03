import {app} from 'electron';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {resolve} from 'node:path';
app.setPath('userData',resolve('scripts/search-engine-p0/.runtime/hash-benchmark/electron'));
app.setPath('sessionData',resolve('scripts/search-engine-p0/.runtime/hash-benchmark/session'));
app.whenReady().then(async()=>{try{
 const started=Date.now(),hash=createHash('sha256');let bytes=0;
 const highWaterMark=Number(process.env.MULTIZEN_HASH_CHUNK_BYTES)||4*1024*1024;
 for await(const chunk of createReadStream(process.env.MULTIZEN_HASH_FILE,{highWaterMark})){hash.update(chunk);bytes+=chunk.length;}
 console.log(JSON.stringify({context:'Electron after app ready',highWaterMark,bytes,elapsedMs:Date.now()-started,sha256:hash.digest('hex')}));app.exit(0);
}catch(e){console.error(e);app.exit(1);}});
