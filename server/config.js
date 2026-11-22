/**
 * server/config.js — All tunable settings in one place.
 * Every value can be overridden with an environment variable, e.g.
 *   HTTP_PORT=8080 npm start
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  return {
    host: env.HOST ?? '0.0.0.0', // 0.0.0.0 = listen on every network interface (Wi-Fi, Ethernet, loopback)
    httpPort: Number(env.HTTP_PORT ?? 3000), // web UI + WebSocket + REST metrics
    tcpPort: Number(env.TCP_PORT ?? 4000), // raw TCP sockets speaking CTP
    discoveryPort: Number(env.DISCOVERY_PORT ?? 41234), // UDP broadcast discovery
    dbPath: env.DB_PATH ?? 'data/chat.db',
    heartbeatIntervalMs: Number(env.HEARTBEAT_MS ?? 5000), // server PINGs every client this often
    heartbeatTimeoutMs: Number(env.HEARTBEAT_TIMEOUT_MS ?? 15000), // no PONG for this long = dead socket
    logMetricsEveryMs: Number(env.LOG_METRICS_MS ?? 30000),
    quiet: env.QUIET === '1',
    ...overrides,
  };
}
