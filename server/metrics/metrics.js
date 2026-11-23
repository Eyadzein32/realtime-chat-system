/**
 * server/metrics/metrics.js — Real-time statistics for monitoring and debugging.
 *
 * Counters are incremented by the transports and the chat service. Once per
 * second we take a sample (difference from the previous second) so we can show
 * RATES (messages/s, bytes/s). The last 60 samples are kept for the dashboard graph.
 *
 * Exposed over HTTP at GET /api/metrics and shown at http://<server>:3000/dashboard
 */
const HISTORY_SECONDS = 60;

export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.counters = {
      connectionsOpened: 0,
      connectionsClosed: 0,
      framesIn: 0,
      framesOut: 0,
      bytesIn: 0,
      bytesOut: 0,
      messagesStored: 0, // new chat messages accepted
      duplicatesSuppressed: 0, // retransmissions recognised and NOT stored/forwarded again
      liveDeliveries: 0, // MSG frames pushed instantly to an online device
      syncReplayed: 0, // MSG frames replayed during SYNC after a reconnect
      protocolErrors: 0, // malformed frames received
      heartbeatTimeouts: 0, // sockets closed because the peer stopped answering PINGs
    };
    this.perProtocol = {}; // e.g. { 'ws/json': { framesIn, bytesIn, ... } }
    this.processing = { count: 0, totalMs: 0, maxMs: 0 }; // SEND -> ACK time inside the server
    this.history = []; // [{ t, msgsPerSec, framesInPerSec, framesOutPerSec, bytesInPerSec, bytesOutPerSec, active }]
    this._last = { ...this.counters };
    this._timer = null;
  }

  start(getActiveCount) {
    this._timer = setInterval(() => this._sample(getActiveCount()), 1000);
    this._timer.unref(); // do not keep the process alive just for metrics
  }
  stop() {
    clearInterval(this._timer);
  }

  _proto(label) {
    return (this.perProtocol[label] ??= { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0, messages: 0 });
  }

  // ---- hooks called from transports / service ----
  /** `frames` > 1 when one TCP chunk carried several frames (or 0 when it carried only part of one). */
  frameIn(label, bytes, frames = 1) {
    this.counters.framesIn += frames;
    this.counters.bytesIn += bytes;
    const p = this._proto(label);
    p.framesIn += frames;
    p.bytesIn += bytes;
  }
  frameOut(label, bytes) {
    this.counters.framesOut++;
    this.counters.bytesOut += bytes;
    const p = this._proto(label);
    p.framesOut++;
    p.bytesOut += bytes;
  }
  messageStored(label) {
    this.counters.messagesStored++;
    this._proto(label).messages++;
  }
  inc(name, by = 1) {
    this.counters[name] += by;
  }
  processingTime(ms) {
    this.processing.count++;
    this.processing.totalMs += ms;
    if (ms > this.processing.maxMs) this.processing.maxMs = ms;
  }

  _sample(active) {
    const c = this.counters;
    const l = this._last;
    this.history.push({
      t: Date.now(),
      msgsPerSec: c.messagesStored - l.messagesStored,
      framesInPerSec: c.framesIn - l.framesIn,
      framesOutPerSec: c.framesOut - l.framesOut,
      bytesInPerSec: c.bytesIn - l.bytesIn,
      bytesOutPerSec: c.bytesOut - l.bytesOut,
      active,
    });
    if (this.history.length > HISTORY_SECONDS) this.history.shift();
    this._last = { ...c };
  }

  /** Full JSON snapshot for the dashboard. `connections` comes from the SessionManager. */
  snapshot(connections, extra = {}) {
    const last = this.history.at(-1) ?? {};
    const rtts = connections.map((c) => c.rttMs).filter((x) => x != null);
    const byProtocol = {};
    for (const c of connections) byProtocol[c.protocol] = (byProtocol[c.protocol] ?? 0) + 1;
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      activeConnections: connections.length,
      activeByProtocol: byProtocol,
      onlineUsers: [...new Set(connections.filter((c) => c.username).map((c) => c.username))],
      rates: {
        messagesPerSec: last.msgsPerSec ?? 0,
        framesInPerSec: last.framesInPerSec ?? 0,
        framesOutPerSec: last.framesOutPerSec ?? 0,
        bytesInPerSec: last.bytesInPerSec ?? 0,
        bytesOutPerSec: last.bytesOutPerSec ?? 0,
      },
      avgRttMs: rtts.length ? +(rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(1) : null,
      serverProcessingMs: {
        avg: this.processing.count ? +(this.processing.totalMs / this.processing.count).toFixed(3) : null,
        max: +this.processing.maxMs.toFixed(3),
      },
      counters: { ...this.counters },
      perProtocol: this.perProtocol,
      connections,
      history: this.history,
      ...extra,
    };
  }
}
