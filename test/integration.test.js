/**
 * End-to-end tests against a real server (random ports, in-memory DB).
 * Each test maps to an item of the grading checklist.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { testServer, makeClient, waitFor } from './helpers.js';

let server;
const clients = [];
before(async () => (server = await testServer()));
after(async () => {
  for (const c of clients) c.destroy();
  await server.close();
});

let n = 0;
/** Create a client, register a fresh user, wait until synced. */
async function user(kind = 'ws/json', name = `user${++n}_${Date.now() % 100000}`) {
  const c = makeClient(server, kind);
  clients.push(c);
  await c.register(name, 'secret');
  await waitFor(() => c.status === 'online', 3000, `${name} online`);
  return c;
}
async function loginAgain(kind, username) {
  const c = makeClient(server, kind);
  clients.push(c);
  await c.login(username, 'secret');
  await waitFor(() => c.status === 'online', 3000, `${username} online`);
  return c;
}
const bodiesIn = (c, key) => c.conversation(key).map((m) => m.body);

test('multiple simultaneous clients over all three transports exchange messages both ways', async () => {
  const a = await user('ws/json');
  const b = await user('ws/ctp');
  const c = await user('tcp/ctp');
  a.send({ to: b.username, body: 'json -> ctp(ws)' });
  b.send({ to: c.username, body: 'ctp(ws) -> ctp(tcp)' });
  c.send({ to: a.username, body: 'ctp(tcp) -> json' });
  await waitFor(() => b.conversation(a.username).length === 1 && c.conversation(b.username).length === 1 && a.conversation(c.username).length === 1);
  assert.deepEqual(bodiesIn(b, a.username), ['json -> ctp(ws)']);
  assert.deepEqual(bodiesIn(c, b.username), ['ctp(ws) -> ctp(tcp)']);
  assert.deepEqual(bodiesIn(a, c.username), ['ctp(tcp) -> json']);
  assert.ok(server.snapshot().activeConnections >= 3);
});

test('offline recipient receives missed messages instantly on reconnect, exactly once, in order', async () => {
  const a = await user('ws/json');
  const b = await user('ws/json');
  const bName = b.username;
  b.destroy(); // B goes offline
  await waitFor(() => a.users.get(bName) === false, 3000, 'presence offline');
  for (let i = 0; i < 20; i++) a.send({ to: bName, body: `m${i}` });
  await waitFor(() => a.outbox.size === 0, 3000, 'all ACKed');

  const b2 = await loginAgain('tcp/ctp', bName); // comes back (on another transport, even)
  await waitFor(() => b2.conversation(a.username).length === 20);
  assert.deepEqual(bodiesIn(b2, a.username), Array.from({ length: 20 }, (_, i) => `m${i}`));
});

test('retransmitted frame (same clientMsgId) is stored once and delivered once', async () => {
  const a = await user('ws/ctp');
  const b = await user('ws/json');
  const before = server.snapshot().counters.duplicatesSuppressed;
  const frame = { type: 'SEND', clientMsgId: 'retry-1', to: b.username, sentAt: Date.now(), body: 'only once' };
  a._tx(frame);
  a._tx(frame); // simulate a retransmission after a lost ACK
  a._tx(frame);
  await waitFor(() => server.snapshot().counters.duplicatesSuppressed === before + 2, 3000, 'dups counted');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(bodiesIn(b, a.username), ['only once']);
});

test('message queued while sender is disconnected is retransmitted after reconnect (no loss)', async () => {
  const a = await user('ws/json');
  const b = await user('ws/json');
  a._t.close(); // kill A's socket; client will auto-reconnect
  await waitFor(() => a.status !== 'online');
  a.send({ to: b.username, body: 'sent while offline' }); // goes to the outbox
  assert.equal(a.outbox.size, 1);
  await waitFor(() => a.status === 'online' && a.outbox.size === 0, 5000, 'reconnect + ACK');
  await waitFor(() => b.conversation(a.username).length === 1);
  assert.deepEqual(bodiesIn(b, a.username), ['sent while offline']);
});

test('a client that dies abruptly does not disrupt the others; garbage gets an ERROR, not a crash', async () => {
  const a = await user('ws/json');
  const b = await user('ws/json');

  // A raw TCP client sends garbage and then vanishes.
  const raw = net.connect(server.tcpPort, '127.0.0.1');
  const reply = await new Promise((resolve) => {
    raw.on('data', (d) => resolve(d.toString()));
    raw.on('connect', () => raw.write('THIS IS NOT CTP\r\n\r\n'));
  });
  assert.match(reply, /CTP\/1 ERROR[\s\S]*Code: 400/);
  raw.destroy();

  a._t.close(); // and A drops without logout
  b.send({ to: a.username, body: 'still works' });
  await waitFor(() => b.outbox.size === 0, 3000, 'B still served');
});

test('group chat: fan-out to all members, non-members are rejected', async () => {
  const [a, b, c, outsider] = await Promise.all([user(), user('ws/ctp'), user('tcp/ctp'), user()]);
  a.createGroup('Team', [b.username, c.username]);
  await waitFor(() => [a, b, c].every((x) => x.groups.size === 1));
  const gid = [...a.groups.keys()][0];
  b.send({ groupId: gid, body: 'hello team' });
  await waitFor(() => [a, c].every((x) => x.conversation(gid).length === 1));
  assert.equal(outsider.groups.size, 0);

  let failed = null;
  outsider.on('failed', (_m, reason) => (failed = reason));
  outsider.send({ groupId: gid, body: 'let me in' });
  await waitFor(() => failed !== null);
  assert.match(failed, /not in this group/);
});

test('history is persisted and available from a second device', async () => {
  const a = await user();
  const b = await user();
  a.send({ to: b.username, body: 'one' });
  b.send({ to: a.username, body: 'two' });
  await waitFor(() => a.conversation(b.username).length === 2);
  const laptop = await loginAgain('tcp/ctp', a.username);
  await waitFor(() => laptop.conversation(b.username).length === 2);
  assert.deepEqual(bodiesIn(laptop, b.username), ['one', 'two']);
});

test('wrong password and duplicate username are rejected', async () => {
  const a = await user();
  const c = makeClient(server);
  clients.push(c);
  await assert.rejects(c.login(a.username, 'wrong'), /wrong username or password/);
  await assert.rejects(c.register(a.username, 'whatever'), /already taken/);
});
