/**
 * server/index.js — Entry point. Wires all layers together and starts listening.
 *
 *   npm start                      -> runs on the laptop
 *   phones open  http://<laptop-ip>:3000
 *   laptop opens http://localhost:3000/dashboard  for live metrics
 *
 * startServer() is also exported so tests and benchmarks can start an
 * in-process server on random ports with a throw-away database.
 */
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { ChatDatabase } from './storage/database.js';
import { Metrics } from './metrics/metrics.js';
import { SessionManager } from './core/sessionManager.js';
import { ChatService } from './core/chatService.js';
import { createHttpServer } from './http/httpServer.js';
import { attachWebSocket } from './transport/wsTransport.js';
import { startTcpServer } from './transport/tcpTransport.js';
import { startDiscoveryResponder } from './network/discovery.js';
import { lanAddresses } from './network/lan.js';

export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  const log = config.quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

  const db = new ChatDatabase(config.dbPath);
  const metrics = new Metrics();
  const sessions = new SessionManager(metrics);
  const chat = new ChatService(db, sessions, metrics, log);

  const info = () => ({
    lan: lanAddresses(),
    httpPort: httpServer.address()?.port,
    tcpPort: tcpServer.address()?.port,
    discoveryPort: config.discoveryPort,
  });
  const snapshot = () =>
    metrics.snapshot(sessions.list(), { storedMessagesTotal: db.messageCount(), registeredUsers: db.listUsernames().length });

  // Application layer over HTTP + WebSocket (phones), and raw TCP (CLI / benchmark).
  const httpServer = createHttpServer({ metrics: snapshot, info });
  const wss = attachWebSocket(httpServer, chat, metrics);
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.httpPort, config.host, resolve);
  });
  const tcpServer = await startTcpServer({ host: config.host, port: config.tcpPort }, chat, metrics);
  const udp = config.discoveryPort ? await startDiscoveryResponder({ ...config, httpPort: httpServer.address().port, tcpPort: tcpServer.address().port }, log) : null;

  metrics.start(() => sessions.connections.size);
  sessions.startHeartbeat(config.heartbeatIntervalMs, config.heartbeatTimeoutMs);

  let metricsLogTimer = null;
  if (!config.quiet && config.logMetricsEveryMs > 0) {
    metricsLogTimer = setInterval(() => {
      const m = snapshot();
      log(
        `[metrics] active=${m.activeConnections} online=${m.onlineUsers.length} ` +
          `msg/s=${m.rates.messagesPerSec} in=${m.rates.bytesInPerSec}B/s out=${m.rates.bytesOutPerSec}B/s ` +
          `stored=${m.counters.messagesStored} dupSuppressed=${m.counters.duplicatesSuppressed} avgRTT=${m.avgRttMs ?? '-'}ms`,
      );
    }, config.logMetricsEveryMs);
    metricsLogTimer.unref();
  }

  async function close() {
    clearInterval(metricsLogTimer);
    sessions.stopHeartbeat();
    metrics.stop();
    for (const c of sessions.connections) c.terminate();
    wss.close();
    udp?.close();
    await Promise.all([new Promise((r) => httpServer.close(r)), new Promise((r) => tcpServer.close(r))]);
    db.close();
  }

  return { config, close, info, snapshot, httpPort: httpServer.address().port, tcpPort: tcpServer.address().port };
}

// ---------------------------------------------------------------- run directly
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startServer().catch((e) => {
    console.error(`Could not start: ${e.message}`);
    process.exit(1);
  });
  const { httpPort, tcpPort } = server;
  const lan = lanAddresses();
  console.log('\n  Real-time chat server is running');
  console.log('  ─────────────────────────────────');
  if (!lan.length) console.log('  (no LAN address found - connect the laptop to Wi-Fi)');
  for (const { iface, address, cidr } of lan) {
    console.log(`  [${iface}] ${cidr}`);
    console.log(`     Phones open:  http://${address}:${httpPort}`);
    console.log(`     Dashboard:    http://${address}:${httpPort}/dashboard`);
    console.log(`     Raw TCP/CTP:  ${address}:${tcpPort}`);
  }
  console.log(`  UDP discovery on port ${server.config.discoveryPort}`);
  console.log('  Press Ctrl+C to stop.\n');

  const shutdown = async () => {
    console.log('\nShutting down...');
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
