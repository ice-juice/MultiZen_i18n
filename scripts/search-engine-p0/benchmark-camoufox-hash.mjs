import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {basename} from 'node:path';
const started=Date.now(),hash=createHash('sha256');let bytes=0;
for await(const chunk of createReadStream(process.argv[2],{highWaterMark:4*1024*1024})){hash.update(chunk);bytes+=chunk.length;}
console.log(JSON.stringify({file:basename(process.argv[2]),bufferBytes:4*1024*1024,bytes,elapsedMs:Date.now()-started,sha256:hash.digest('hex')}));
