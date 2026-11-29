#!/usr/bin/env node
/**
 * bench/benchmark.js — Performance evaluation for the report.
 *
 * Runs real clients (the same ChatClient engine as the app) against a server
 * and measures, with ONE clock (this process) so one-way times are valid:
 *
 *   1. Protocol comparison  - JSON/WebSocket vs CTP/WebSocket vs CTP/raw TCP:
 *                             end-to-end latency, ACK RTT, bytes per message, throughput
 *   2. Scalability          - latency/throughput with 2..100 simultaneous clients
 *   3. Group fan-out        - (additional feature) time until ALL members of a group
 *                             have a message, for group sizes 2..50, vs 1-to-1
 *   4. Persistence cost     - (additional feature) SQLite file DB vs in-memory DB
 *
 * Usage:
 *   npm run bench                         # in-process server on this machine (loopback)
 *   npm run bench -- --host 192.168.1.23  # against the real server over Wi-Fi
 *   npm run bench -- --quick              # fewer iterations
 * Results are printed and saved to bench/results-<date>.md
 */
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { startServer } from '../server/index.js';
import { ChatClient, webSocketTransport, summarize } from '../shared/chatClient.js';
import { tcpTransport } from '../clients/tcpTransport.js';
import * as json from '../shared/jsonCodec.js';
import * as ctp from '../shared/ctpCodec.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const QUICK = args.includes('--quick');
const REMOTE = opt('host', null);
const RUN = Date.now().toString(36).slice(-5);
const KINDS = ['ws/json', 'ws/ctp', 'tcp/ctp'];
const out = []; // markdown lines
const log = (s = '') => {
  console.log(s);
  out.push(s);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- client helpers
function clientFor(target, kind) {
  const transport =
    kind === 'tcp/ctp'
      ? tcpTransport(target.host, target.tcpPort)
      : webSocketTransport(`ws://${target.host}:${target.httpPort}/ws`, kind === 'ws/ctp' ? ctp : json, kind === 'ws/ctp' ? 'ctp.v1' : 'json.v1');
  return new ChatClient({ transport, autoReconnect: false });
}

let userCounter = 0;
async function makeUsers(target, n, kind) {
  const clients = await Promise.all(
    Array.from({ length: n }, async () => {
      const c = clientFor(target, kind);
      await c.register(`b${RUN}_${++userCounter}`, 'benchpass');
      return c;
    }),
  );
  await waitUntil(() => clients.every((c) => c.status === 'online'), 15000);
  return clients;
}

function waitUntil(pred, ms = 10000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (pred()) return clearInterval(iv), resolve();
      if (Date.now() - t0 > ms) return clearInterval(iv), reject(new Error('benchmark timeout'));
    }, 2);
  });
}

/**
 * Track deliveries: for every message we send, remember performance.now();
 * when a recipient's client emits 'message', record the latency.
 */
function tracker(clients) {
  const sentAt = new Map(); // clientMsgId -> t
  const received = new Map(); // clientMsgId -> number of recipients that got it
  const firstLat = new Map(); // clientMsgId -> latency to each recipient (array)
  for (const c of clients) {
    c.on('message', (m) => {
      if (m.from === c.username) return; // our own ACKed message
      const t = sentAt.get(m.clientMsgId);
      if (t == null) return;
      received.set(m.clientMsgId, (received.get(m.clientMsgId) ?? 0) + 1);
      (firstLat.get(m.clientMsgId) ?? firstLat.set(m.clientMsgId, []).get(m.clientMsgId)).push(performance.now() - t);
    });
  }
  return {
    send(client, dest, body) {
      const p = client.send({ ...dest, body });
      sentAt.set(p.clientMsgId, performance.now());
      return p.clientMsgId;
    },
    received,
    latencies: firstLat,
  };
}

const destroyAll = (cs) => cs.forEach((c) => c.destroy());
const fmt = (s) => `${s.avg} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max}`;
const BODY = 'Hey, are we meeting at 5?'; // typical short chat message (25 chars)

// ---------------------------------------------------------------- 1. protocol comparison
async function protocolComparison(target) {
  const N = QUICK ? 100 : 500;
  const BLAST = QUICK ? 500 : 2000;
  log(`\n### 1. Protocol comparison (${N} sequential messages, then ${BLAST} pipelined)\n`);
  log('| Transport / protocol | E2E latency avg | p50 | p95 | p99 | max (ms) | ACK RTT avg (ms) | Throughput (msg/s) | SEND frame (B) | MSG frame (B) |');
  log('|---|---|---|---|---|---|---|---|---|---|');
  const rows = {};
  for (const kind of KINDS) {
    const [a, b] = await makeUsers(target, 2, kind);
    const tr = tracker([b]);
    // (a) unloaded latency: one message at a time
    for (let i = 0; i < N; i++) {
      const id = tr.send(a, { to: b.username }, BODY);
      await waitUntil(() => tr.received.get(id) === 1);
    }
    const lat = summarize([...tr.latencies.values()].flat());
    const ack = a.avgAckRtt;
    // (b) throughput: pipeline BLAST messages and wait for all of them
    const before = tr.received.size;
    const t0 = performance.now();
    for (let i = 0; i < BLAST; i++) tr.send(a, { to: b.username }, BODY);
    await waitUntil(() => tr.received.size === before + BLAST, 60000);
    const tput = Math.round(BLAST / ((performance.now() - t0) / 1000));
    // (c) wire size of one typical frame in each syntax
    const codec = kind.endsWith('ctp') ? ctp : json;
    const send = codec.encode({ type: 'SEND', clientMsgId: 'lq3k2m-1a2b3c4d5e6f', to: 'bob_smith', sentAt: Date.now(), body: BODY });
    const msg = codec.encode({ type: 'MSG', seq: 12345, clientMsgId: 'lq3k2m-1a2b3c4d5e6f', from: 'alice_s', to: 'bob_smith', sentAt: Date.now(), ts: Date.now(), body: BODY });
    const sendB = Buffer.byteLength(send);
    const msgB = Buffer.byteLength(msg);
    rows[kind] = { lat, ack, tput, sendB, msgB };
    log(`| ${kind} | ${fmt(lat)} | ${ack.toFixed(2)} | ${tput} | ${sendB} | ${msgB} |`);
    destroyAll([a, b]);
    await sleep(200);
  }
  log('\n*Frame sizes are application-layer bytes only; WebSocket adds 2-8 B of framing per message (+4 B mask from client), TCP/IP adds 40+ B per segment.*');
  return rows;
}

// ---------------------------------------------------------------- 2. scalability
async function scalability(target) {
  const sizes = QUICK ? [2, 10, 25] : [2, 10, 25, 50, 100];
  const M = QUICK ? 10 : 20;
  log(`\n### 2. Scalability (ws/json, N clients in a ring, each sends ${M} messages to the next, all in one burst - latency includes queueing)\n`);
  log('| Clients | Messages | E2E latency avg | p50 | p95 | p99 | max (ms) | Total time (ms) | Throughput (msg/s) | Lost | Duplicated |');
  log('|---|---|---|---|---|---|---|---|---|---|---|');
  const rows = [];
  for (const n of sizes) {
    const cs = await makeUsers(target, n, 'ws/json');
    const tr = tracker(cs);
    const ids = [];
    const t0 = performance.now();
    for (let k = 0; k < M; k++) for (let i = 0; i < n; i++) ids.push(tr.send(cs[i], { to: cs[(i + 1) % n].username }, BODY));
    await waitUntil(() => ids.every((id) => tr.received.get(id) >= 1), 60000);
    const total = performance.now() - t0;
    await sleep(300); // give any duplicate a chance to show up
    const lost = ids.filter((id) => !tr.received.get(id)).length;
    const dup = ids.filter((id) => tr.received.get(id) > 1).length;
    const lat = summarize([...tr.latencies.values()].flat());
    const tput = Math.round(ids.length / (total / 1000));
    rows.push({ n, lat, tput });
    log(`| ${n} | ${ids.length} | ${fmt(lat)} | ${total.toFixed(0)} | ${tput} | ${lost} | ${dup} |`);
    destroyAll(cs);
    await sleep(300);
  }
  return rows;
}

// ---------------------------------------------------------------- 3. group fan-out
async function groupFanout(target) {
  const sizes = QUICK ? [2, 5, 10] : [2, 5, 10, 25, 50];
  const M = QUICK ? 20 : 50;
  log(`\n### 3. Group chat fan-out (ws/json, ${M} sequential messages; latency = until the LAST member has it)\n`);
  log('| Group size | Deliveries per msg | Completion latency avg | p50 | p95 | p99 | max (ms) |');
  log('|---|---|---|---|---|---|---|');
  const rows = [];
  for (const n of sizes) {
    const cs = await makeUsers(target, n, 'ws/json');
    const [owner, ...rest] = cs;
    owner.createGroup(`bench ${n}`, rest.map((c) => c.username));
    await waitUntil(() => cs.every((c) => c.groups.size === 1));
    const gid = [...owner.groups.keys()][0];
    const tr = tracker(rest);
    const complete = [];
    for (let i = 0; i < M; i++) {
      const id = tr.send(owner, { groupId: gid }, BODY);
      await waitUntil(() => tr.received.get(id) === n - 1);
      complete.push(Math.max(...tr.latencies.get(id))); // when the LAST member received it
    }
    const s = summarize(complete);
    rows.push({ n, s });
    log(`| ${n} | ${n - 1} | ${fmt(s)} |`);
    destroyAll(cs);
    await sleep(200);
  }
  return rows;
}

// ---------------------------------------------------------------- 4. persistence cost
async function persistenceCost() {
  const N = QUICK ? 200 : 500;
  log(`\n### 4. Persistence cost (ws/json, ${N} sequential messages): SQLite file (WAL) vs in-memory DB\n`);
  log('| Storage | E2E latency avg | p50 | p95 | p99 | max (ms) | Server processing avg (ms) |');
  log('|---|---|---|---|---|---|---|');
  const dir = mkdtempSync(join(tmpdir(), 'chatbench-'));
  for (const [label, dbPath] of [['SQLite file (durable)', join(dir, 'bench.db')], ['In-memory (lost on restart)', ':memory:']]) {
    const server = await startServer({ httpPort: 0, tcpPort: 0, discoveryPort: 0, dbPath, quiet: true });
    const target = { host: '127.0.0.1', httpPort: server.httpPort, tcpPort: server.tcpPort };
    const [a, b] = await makeUsers(target, 2, 'ws/json');
    const tr = tracker([b]);
    for (let i = 0; i < N; i++) {
      const id = tr.send(a, { to: b.username }, BODY);
      await waitUntil(() => tr.received.get(id) === 1);
    }
    const lat = summarize([...tr.latencies.values()].flat());
    log(`| ${label} | ${fmt(lat)} | ${server.snapshot().serverProcessingMs.avg} |`);
    destroyAll([a, b]);
    await server.close();
  }
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- main
const started = new Date();
let server = null;
let target;
if (REMOTE) {
  target = { host: REMOTE, httpPort: Number(opt('http', 3000)), tcpPort: Number(opt('tcp', 4000)) };
} else {
  const dir = mkdtempSync(join(tmpdir(), 'chatbench-'));
  server = await startServer({ httpPort: 0, tcpPort: 0, discoveryPort: 0, dbPath: join(dir, 'bench.db'), quiet: true });
  target = { host: '127.0.0.1', httpPort: server.httpPort, tcpPort: server.tcpPort };
}

log(`## Benchmark results - ${started.toISOString().slice(0, 16).replace('T', ' ')}`);
log(`\n- Server: ${REMOTE ? `${REMOTE} (remote, over the network)` : 'in-process on this machine (loopback - no Wi-Fi delay)'}`);
log(`- Node ${process.version}, ${process.platform}/${process.arch}${QUICK ? ', quick mode' : ''}`);
log('- E2E latency = time from `send()` on client A until client B emits the message (same process clock).');

await protocolComparison(target);
await scalability(target);
await groupFanout(target);
if (!REMOTE) await persistenceCost();

if (server) await server.close();
const file = new URL(`./results-${started.toISOString().slice(0, 10)}${REMOTE ? '-remote' : ''}.md`, import.meta.url);
writeFileSync(file, out.join('\n') + '\n');
console.log(`\nSaved to ${file.pathname}`);
process.exit(0);
