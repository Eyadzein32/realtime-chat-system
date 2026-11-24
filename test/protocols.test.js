/** Unit tests for the two application-layer protocols (codecs). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as json from '../shared/jsonCodec.js';
import * as ctp from '../shared/ctpCodec.js';
import { ProtocolError } from '../shared/schema.js';

const samples = [
  { type: 'LOGIN', username: 'alice', password: 'p@ss word' },
  { type: 'SEND', clientMsgId: 'x1', to: 'bob', sentAt: 1732190000000, body: 'héllo 👋\r\n\r\nCTP/1 PING\r\n' },
  { type: 'SEND', clientMsgId: 'x2', groupId: 'g3', sentAt: 1, body: 'to the group' },
  { type: 'ACK', clientMsgId: 'x1', seq: 42, ts: 1732190000001, duplicate: false },
  { type: 'GROUP', groupId: 'g3', name: 'Team Rocket', members: ['alice', 'bob', 'carol'], createdBy: 'alice' },
  { type: 'PRESENCE', username: 'bob', online: true },
  { type: 'SYNC', lastSeq: 0 },
  { type: 'ERROR', code: 404, reason: 'no such user: zed', ref: 'x9' },
];

for (const codec of [json, ctp]) {
  test(`${codec.name}: every sample frame survives encode -> decode`, () => {
    for (const f of samples) assert.deepEqual(codec.decode(codec.encode(f)), f);
  });

  test(`${codec.name}: rejects malformed input`, () => {
    assert.throws(() => codec.decode('garbage'), ProtocolError);
    assert.throws(() => codec.encode({ type: 'SEND', clientMsgId: 'a', sentAt: 1, body: 'x' }), /exactly one/);
    assert.throws(() => codec.encode({ type: 'NOPE' }), /unknown frame type/);
    assert.throws(() => codec.encode({ type: 'LOGIN', username: 'a\r\nb', password: 'x' }), /CR\/LF/);
  });
}

test('ctp: wire format looks like HTTP (start line, headers, blank line, body)', () => {
  const text = ctp.encode({ type: 'SEND', clientMsgId: 'k1', to: 'bob', sentAt: 5, body: 'hi' });
  assert.equal(text, 'CTP/1 SEND\r\nClient-Msg-Id: k1\r\nTo: bob\r\nSent-At: 5\r\nContent-Length: 2\r\n\r\nhi');
});

test('ctp: Content-Length counts UTF-8 bytes, not characters', () => {
  const text = ctp.encode({ type: 'SEND', clientMsgId: 'k', to: 'bob', sentAt: 1, body: 'é👋' });
  assert.match(text, /Content-Length: 6\r\n/); // é = 2 bytes, 👋 = 4 bytes
  assert.throws(() => ctp.decode(text.replace('Content-Length: 6', 'Content-Length: 3')), /does not match/);
});

test('ctp stream parser: handles TCP fragmentation and coalescing', () => {
  const frames = samples.filter((f) => f.type !== 'LOGIN');
  const bytes = Buffer.from(frames.map((f) => ctp.encode(f)).join(''));
  for (const chunkSize of [1, 3, 17, 64, bytes.length]) {
    const p = new ctp.CtpStreamParser();
    const out = [];
    for (let i = 0; i < bytes.length; i += chunkSize) out.push(...p.push(bytes.subarray(i, i + chunkSize)));
    assert.deepEqual(out, frames, `chunk size ${chunkSize}`);
  }
});
