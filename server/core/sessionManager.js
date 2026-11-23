/**
 * server/core/sessionManager.js — Registry of live connections + heartbeat.
 *
 * One user can be connected from several devices at once (phone + laptop), so
 * we keep   username -> Set<Connection>.
 *
 * Heartbeat: every few seconds the server sends PING {t} to every connection.
 * The client answers PONG {t}; the difference gives the round-trip time (RTT).
 * A phone that walks out of Wi-Fi range or goes to sleep often disappears
 * WITHOUT closing its TCP connection (no FIN is ever sent - a "half-open"
 * connection). The heartbeat detects that: no PONG within the timeout means the
 * socket is dead, so we destroy it and mark the user offline.
 */
export class SessionManager {
  constructor(metrics) {
    this.metrics = metrics;
    this.connections = new Set();
    this.byUser = new Map(); // username -> Set<Connection>
    this._hb = null;
  }

  add(conn) {
    this.connections.add(conn);
    this.metrics.inc('connectionsOpened');
  }

  /** Attach an authenticated username. Returns true if the user just came online. */
  bind(conn, username) {
    conn.username = username;
    let set = this.byUser.get(username);
    const cameOnline = !set || set.size === 0;
    if (!set) this.byUser.set(username, (set = new Set()));
    set.add(conn);
    return cameOnline;
  }

  /** Remove a closed connection. Returns the username if that user is now fully offline. */
  remove(conn) {
    if (!this.connections.delete(conn)) return null;
    conn.closed = true;
    this.metrics.inc('connectionsClosed');
    if (!conn.username) return null;
    const set = this.byUser.get(conn.username);
    set?.delete(conn);
    if (set && set.size === 0) {
      this.byUser.delete(conn.username);
      return conn.username;
    }
    return null;
  }

  isOnline(username) {
    return (this.byUser.get(username)?.size ?? 0) > 0;
  }

  /** Send a frame to every device of a user (optionally skipping one). Returns #devices reached. */
  sendToUser(username, frame, except = null) {
    let n = 0;
    for (const c of this.byUser.get(username) ?? []) {
      if (c !== except && c.send(frame)) n++;
    }
    return n;
  }

  /** Send to every authenticated connection (used for presence updates). */
  broadcast(frame, except = null) {
    for (const c of this.connections) if (c.username && c !== except) c.send(frame);
  }

  list() {
    return [...this.connections].map((c) => c.info());
  }

  startHeartbeat(intervalMs, timeoutMs) {
    this._hb = setInterval(() => {
      const now = Date.now();
      for (const c of this.connections) {
        if (now - c.lastPongAt > timeoutMs) {
          this.metrics.inc('heartbeatTimeouts');
          c.terminate(); // transport 'close' event will call remove()
        } else {
          c.send({ type: 'PING', t: now });
        }
      }
    }, intervalMs);
    this._hb.unref();
  }

  stopHeartbeat() {
    clearInterval(this._hb);
  }
}
