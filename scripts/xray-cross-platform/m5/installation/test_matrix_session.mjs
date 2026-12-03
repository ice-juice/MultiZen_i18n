import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createMountedChannel } from './matrix-session.mjs';

class Peer extends EventEmitter {
  writes = [];
  write(value, callback) { this.writes.push(JSON.parse(value)); callback?.(); return true; }
  destroy() { this.emit('close'); }
  reply(value) { this.emit('data', Buffer.from(JSON.stringify(value) + '\n')); }
}
const token = 'saved-task-token';

test('fragmented reply binds sequence/token and reserved request fields cannot be replaced', async () => {
  const peer = new Peer(), channel = createMountedChannel(peer, token);
  const pending = channel.call('begin-suite', { seq: 999, token: 'other', op: 'replace' });
  assert.deepEqual(peer.writes[0], { seq: 1, token, op: 'begin-suite' });
  const text = JSON.stringify({ seq: 1, token, result: { ready: true } }) + '\n';
  peer.emit('data', Buffer.from(text.slice(0, 8))); peer.emit('data', Buffer.from(text.slice(8)));
  assert.deepEqual(await pending, { ready: true }); channel.dispose();
});

test('wrong token, sequence, malformed JSON and excess data fail the channel permanently', async () => {
  for (const data of [JSON.stringify({ seq: 1, token: 'other' }) + '\n',
    JSON.stringify({ seq: 2, token }) + '\n', '{bad}\n', 'x'.repeat(65538),
    JSON.stringify({ seq: 1, token }) + '\n{}\n']) {
    const peer = new Peer(), channel = createMountedChannel(peer, token);
    const rejected = assert.rejects(channel.call('observe-electron'));
    peer.emit('data', Buffer.from(data)); await rejected;
    await assert.rejects(channel.call('end-suite')); channel.dispose();
  }
});

test('EOF, timeout, write failure and explicit disposal reject a pending call', async () => {
  for (const action of ['end', 'timeout', 'write', 'dispose']) {
    const peer = new Peer(), channel = createMountedChannel(peer, token, 5);
    if (action === 'write') peer.write = (_value, callback) => callback(Error('owned write failed'));
    const rejected = assert.rejects(channel.call('before-launch'));
    if (action === 'end') peer.emit('end');
    if (action === 'dispose') channel.dispose();
    await rejected; await assert.rejects(channel.call('register-app')); channel.dispose();
  }
});

test('concurrent request is rejected without losing the first request and remote error is retained', async () => {
  const peer = new Peer(), channel = createMountedChannel(peer, token);
  const first = assert.rejects(channel.call('observe-cloak'), /native profile changed/);
  await assert.rejects(channel.call('observe-electron'), /CONCURRENT_CALL/);
  peer.reply({ seq: 1, token, error: 'native profile changed' }); await first;
  assert.equal(peer.writes.length, 1); channel.dispose();
});
