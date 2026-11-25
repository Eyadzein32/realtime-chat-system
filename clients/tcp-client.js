#!/usr/bin/env node
/**
 * clients/tcp-client.js — Terminal chat client over a RAW TCP socket, speaking CTP.
 *
 * Shows the transport layer without a browser in between:
 *   - finds the server automatically with a UDP broadcast (network/discovery.js)
 *   - opens a TCP connection to port 4000
 *   - uses the same ChatClient engine (outbox, ACK, retransmit, SYNC) as the web app
 *
 * Usage:
 *   npm run cli                       # discover the server on the LAN
 *   npm run cli -- 192.168.1.23       # or give the address (port 4000 by default)
 *   npm run cli -- 192.168.1.23 4000
 *
 * Commands:  /register <user> <pass>   /login <user> <pass>   /to <user|groupId>
 *            /users   /groups   /group <name> <user1,user2,...>   /history   /stats   /quit
 *            anything else = message to the current chat
 */
import dgram from 'node:dgram';
import readline from 'node:readline';
import { ChatClient } from '../shared/chatClient.js';
import { tcpTransport } from './tcpTransport.js';

const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT ?? 41234);

/** Broadcast "CTP-DISCOVER" on the LAN and wait for the server's "CTP-HERE ..." reply. */
function discover(timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('no server answered the UDP broadcast'));
    }, timeoutMs);
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString();
      if (!text.startsWith('CTP-HERE')) return;
      clearTimeout(timer);
      sock.close();
      const tcp = Number(/tcp=(\d+)/.exec(text)?.[1] ?? 4000);
      resolve({ host: rinfo.address, port: tcp, text });
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send('CTP-DISCOVER', DISCOVERY_PORT, '255.255.255.255');
    });
  });
}

const [argHost, argPort] = process.argv.slice(2);
let host = argHost;
let port = Number(argPort ?? 4000);
if (!host) {
  process.stdout.write('Looking for a server on the local network (UDP broadcast)... ');
  try {
    const found = await discover();
    ({ host, port } = found);
    console.log(`found ${host}:${port}  [${found.text}]`);
  } catch (e) {
    console.log(`\n${e.message}. Pass the address: npm run cli -- <server-ip>`);
    process.exit(1);
  }
}

const client = new ChatClient({ transport: tcpTransport(host, port) });
let current = null; // username or groupId we are typing to
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const print = (line) => {
  readline.clearLine(process.stdout, 0);
  readline.cursorTo(process.stdout, 0);
  console.log(line);
  rl.prompt(true);
};
const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const label = (key) => (client.groups.get(key) ? `#${client.groups.get(key).name}` : key);
const setPrompt = () => rl.setPrompt(current ? `[${label(current)}] > ` : `${client.username ?? '(not logged in)'} > `);

client.on('status', (s) => print(`* connection: ${s}`));
client.on('authRequired', (reason) => print(`* ${reason ?? 'log in with /login <user> <pass> or /register <user> <pass>'}`));
client.on('auth', (u) => {
  setPrompt();
  print(`* logged in as ${u}. /users to list people, /to <name> to start chatting`);
});
client.on('synced', (n) => n && print(`* synced ${n} message(s) from the server`));
client.on('message', (m) => {
  if (m.from === client.username && m.ackRttMs != null) return print(`  ✓ delivered to server (seq #${m.seq}, ACK in ${m.ackRttMs.toFixed(1)} ms)`);
  const where = m.groupId ? `#${client.groups.get(m.groupId)?.name ?? m.groupId} ` : '';
  print(`${time(m.ts)} ${where}${m.from}: ${m.body}`);
});
client.on('presence', (u, online) => client.status === 'online' && print(`* ${u} is ${online ? 'online' : 'offline'}`));
client.on('group', (g) => print(`* group ${g.groupId} "${g.name}": ${g.members.join(', ')}`));
client.on('failed', (m, reason) => print(`! not sent ("${m.body}"): ${reason}`));
client.on('error', (e) => print(`! ${e.message}`));

client.connect();
setPrompt();
rl.prompt();

rl.on('line', async (line) => {
  const text = line.trim();
  const [cmd, ...args] = text.split(/\s+/);
  try {
    switch (cmd) {
      case '/register':
      case '/login':
        await (cmd === '/register' ? client.register(args[0], args[1]) : client.login(args[0], args[1]));
        break;
      case '/to':
        current = args[0];
        setPrompt();
        break;
      case '/users':
        for (const [u, on] of client.users) print(`  ${on ? '●' : '○'} ${u}`);
        break;
      case '/groups':
        for (const g of client.groups.values()) print(`  ${g.groupId}  ${g.name}  (${g.members.join(', ')})`);
        break;
      case '/group':
        client.createGroup(args[0], (args[1] ?? '').split(',').filter(Boolean));
        break;
      case '/history':
        if (!current) print('! pick a chat first with /to <name>');
        for (const m of client.conversation(current)) print(`  #${m.seq ?? '…'} ${time(m.ts ?? m.sentAt)} ${m.from}: ${m.body}`);
        break;
      case '/stats':
        print(`  status=${client.status} lastSeq=${client.lastSeq} outbox=${client.outbox.size} retransmissions=${client.stats.retransmissions} ` +
          `duplicatesDropped=${client.stats.duplicatesDropped} avgAckRtt=${client.avgAckRtt?.toFixed(1) ?? '-'}ms lastPingRtt=${client.stats.lastRtt ?? '-'}ms`);
        break;
      case '/quit':
        client.destroy();
        process.exit(0);
      default:
        if (!text) break;
        if (!current) {
          print('! pick a chat first with /to <name>');
          break;
        }
        client.send(client.groups.has(current) ? { groupId: current, body: text } : { to: current, body: text });
    }
  } catch (e) {
    print(`! ${e.message}`);
  }
  rl.prompt();
});
rl.on('close', () => {
  client.destroy();
  process.exit(0);
});

