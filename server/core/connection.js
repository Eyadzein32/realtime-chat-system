/**
 * server/core/connection.js — One connected client device, independent of transport.
 *
 * WebSocket and raw-TCP sockets are wrapped in this same class, so the chat
 * logic (chatService.js) never needs to know HOW bytes travel. This separation
 * mirrors the layered model from Lecture 1: the application layer uses a
 * service (send a frame) without caring about the layer below.
 */
let nextId = 1;

export class Connection {
  /**
   * @param {object} o
   * @param {'ws'|'tcp'} o.transport
   * @param {{name:string, encode:Function}} o.codec  - JSON or CTP codec
   * @param {string} o.remoteAddress                   - client IP (as seen by the server)
   * @param {number} o.remotePort
   * @param {(data:string)=>void} o.rawSend            - write bytes to the socket
   * @param {()=>void} o.rawTerminate                  - forcefully destroy the socket
   * @param {import('../metrics/metrics.js').Metrics} o.metrics
   */
  constructor({ transport, codec, remoteAddress, remotePort, rawSend, rawTerminate, metrics }) {
    this.id = nextId++;
    this.transport = transport;
    this.codec = codec;
    this.remoteAddress = (remoteAddress ?? '?').replace(/^::ffff:/, ''); // IPv4-mapped IPv6 -> IPv4
    this.remotePort = remotePort;
    this.rawSend = rawSend;
    this.rawTerminate = rawTerminate;
    this.metrics = metrics;

    this.username = null; // set after successful REGISTER / LOGIN / RESUME
    this.connectedAt = Date.now();
    this.lastPongAt = Date.now();
    this.rttMs = null; // last measured round-trip time (server PING -> client PONG)
    this.errorCount = 0;
    this.closed = false;
    this.stats = { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0 };
  }

  /** e.g. "ws/json", "ws/ctp", "tcp/ctp" */
  get protocol() {
    return `${this.transport}/${this.codec.name}`;
  }

  /** Encode a frame with this connection's protocol and write it to the socket. */
  send(frame) {
    if (this.closed) return false;
    const data = this.codec.encode(frame);
    const bytes = Buffer.byteLength(data);
    try {
      this.rawSend(data);
    } catch {
      return false; // socket died between checks; 'close' handler will clean up
    }
    this.stats.framesOut++;
    this.stats.bytesOut += bytes;
    this.metrics.frameOut(this.protocol, bytes);
    return true;
  }

  /** Called by the transport for incoming bytes (for statistics only). */
  countIn(bytes, frames = 1) {
    this.stats.framesIn += frames;
    this.stats.bytesIn += bytes;
    this.metrics.frameIn(this.protocol, bytes, frames);
  }

  terminate() {
    if (this.closed) return;
    try {
      this.rawTerminate();
    } catch {
      /* already gone */
    }
  }

  /** Plain object for the metrics dashboard. */
  info() {
    return {
      id: this.id,
      username: this.username,
      protocol: this.protocol,
      remote: `${this.remoteAddress}:${this.remotePort}`,
      connectedSec: Math.round((Date.now() - this.connectedAt) / 1000),
      rttMs: this.rttMs,
      ...this.stats,
    };
  }
}
