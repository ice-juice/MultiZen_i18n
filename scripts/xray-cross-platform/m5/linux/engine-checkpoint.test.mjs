import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { checkpointChannel } from './engine-checkpoint.mjs';

function child() {return Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough()});}
test('malformed checkpoint output rejects waiters and closes only owned input',async()=>{
  const process=child(),channel=checkpointChannel(process),next=channel.next(1000);
  assert.doesNotThrow(()=>process.stdout.write('not-json\n'));
  await assert.rejects(next,SyntaxError);
  assert.equal(process.stdin.writableEnded,true);
  await assert.rejects(channel.next(),SyntaxError);
  process.stdout.end();
});
test('buffered final message is readable after the process closes',async()=>{
  const process=child(),channel=checkpointChannel(process);
  process.stdout.write(JSON.stringify({event:'finished',status:'PASS_TASK_APPARMOR_LIFECYCLE'})+'\n');
  process.stdout.end();process.emit('close',0);
  assert.equal((await channel.next()).event,'finished');
  await assert.rejects(channel.next(),/EXITED/);
  process.stdin.end();
});
test('spawn failure becomes a bounded channel failure',async()=>{
  const process=child(),channel=checkpointChannel(process),next=channel.next(1000);
  process.emit('error',Error('fixture spawn failed'));
  await assert.rejects(next,/fixture spawn failed/);
  assert.equal(process.stdin.writableEnded,true);process.stdout.end();
});
