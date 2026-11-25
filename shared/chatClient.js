/**
 * shared/chatClient.js — Client-side protocol engine, shared by the browser UI,
 * the terminal client and the benchmark. No DOM and no Node-only APIs.
 *
 * Responsibilities (the client half of the reliability design in
 * server/core/chatService.js):
 *   - OUTBOX: every message stays here until the server ACKs it. Unacked
 *     messages are retransmitted after a timeout and after every reconnect,
 *     always with the same clientMsgId (so the server can drop duplicates).
 *     The outbox is persisted (localStorage in the browser) so even a page
 *     reload does not lose an unsent message.
 *   - DEDUP: received messages are stored by seq; a seq seen before is ignored.
 *   - SYNC: after every (re)connect we send SYNC {lastSeq} and get what we missed.
 *   - RECONNECT: automatic, with exponential back-off; reconnectNow() lets the UI
 *     reconnect immediately when the phone comes back online / to the foreground.
 *   - LIVENESS: if nothing is heard from the server for a while (it PINGs every
 *     5 s) we assume the connection is dead and reconnect.
 *
 * Events (client.on(name, fn)):
 *   status(status)            'offline' | 'connecting' | 'authenticating' | 'syncing' | 'online'
 *   auth(username)            logged in
 *   authRequired(reason)      saved token rejected - show login screen
 *   message(msg)              a new message (incoming, or own message confirmed by ACK)
 *   pending(msg)              own message queued (not yet ACKed)
 *   failed(msg, reason)       server rejected one of our messages
 *   presence(username, online)
 *   group(group)
 *   synced(count)             SYNC finished; count = messages replayed
 *   rtt(ms)                   client-measured round-trip time
 *   error(err)                server ERROR not tied to a message
 */

const RETRANSMIT_MS = 4000;
const CLIENT_PING_MS = 5000;
const DEAD_AFTER_MS = 12000;
const MAX_BACKOFF_MS = 5000;

/** Small cross-platform event emitter. */
class Emitter {
  constructor() {
    this._h = {};
  }
  on(ev, fn) {
    (this._h[ev] ??= []).push(fn);
    return this;
  }
  emit(ev, ...args) {
    for (const fn of this._h[ev] ?? []) fn(...args);
  }
}

/** Unique id for a message: time + randomness. Chosen by the SENDER. */
export function newClientMsgId() {
  const rnd = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return `${Date.now().toString(36)}-${rnd.slice(0, 12)}`;
}

/** Which conversation a message belongs to, from `me`'s point of view. */
export function conversationKey(msg, me) {
  if (msg.groupId) return msg.groupId;
  return msg.from === me ? msg.to : msg.from;
}

/**
 * WebSocket transport adapter. Works in browsers and in Node >= 22 (global WebSocket).
 * `subprotocol` ('json.v1' or 'ctp.v1') selects the application protocol on the server.
 */
export function webSocketTransport(url, codec, subprotocol) {
  return () => {
    const ws = new WebSocket(url, subprotocol);
    const t = {
      send: (frame) => ws.send(codec.encode(frame)),
      close: () => ws.close(),
      onopen: null,
      onframe: null,
      onerror: null,
      onclose: null,
    };
    ws.onopen = () => t.onopen?.();
    ws.onmessage = (ev) => {
      try {
        t.onframe?.(codec.decode(ev.data));
      } catch (e) {
        t.onerror?.(e);
      }
    };
    ws.onclose = () => t.onclose?.();
    ws.onerror = () => {}; // always followed by onclose
    return t;
  };
}

export class ChatClient extends Emitter {
  /**
   * @param {object} o
   * @param {() => object} o.transport   factory returning a transport adapter (see webSocketTransport)
   * @param {{get(k):string|null, set(k,v):void, remove(k):void}} [o.storage]  persistence (localStorage-like)
   * @param {boolean} [o.autoReconnect=true]
   */
  constructor({ transport, storage = memoryStorage(), autoReconnect = true }) {
    super();
    this.makeTransport = transport;
    this.storage = storage;
    this.autoReconnect = autoReconnect;

    this.status = 'offline';
    this.username = null;
    this.token = storage.get('token');
    this.lastSeq = 0; // highest seq received (cumulative, like a TCP ACK number)
    this.messages = new Map(); // seq -> msg
    this.outbox = new Map(); // clientMsgId -> { frame, lastTx, attempts }
    this.users = new Map(); // username -> online(bool)
    this.groups = new Map(); // groupId -> group
    this.stats = { retransmissions: 0, duplicatesDropped: 0, acks: 0, ackRttTotal: 0, lastRtt: null };

    this._t = null;
    this._backoff = 500;
    this._authWaiter = null;
    this._authFrame = null;
    this._probe = []; // temporary frame listeners used by measureRtt()
    this._lastHeard = 0;
    this._timer = setInterval(() => this._tick(), 1000);
  }

  // ---------------------------------------------------------------- public API

  connect() {
    if (this._t) return;
    this._setStatus('connecting');
    const t = this.makeTransport();
    this._t = t;
    t.onopen = () => {
      this._backoff = 500;
      this._lastHeard = Date.now();
      this._setStatus('authenticating');
      if (this._authFrame) {
        // login()/register() was called before the socket was open
        this._tx(this._authFrame);
        this._authFrame = null;
      } else if (this.token) {
        this._tx({ type: 'RESUME', token: this.token }); // silent re-login after reconnect
      } else {
        this.emit('authRequired', null); // UI should show the login form
      }
    };
    t.onframe = (f) => this._onFrame(f);
    t.onerror = (e) => this.emit('error', e);
    t.onclose = () => this._onClose(t);
  }

  login(username, password) {
    return this._auth({ type: 'LOGIN', username, password });
  }
  register(username, password) {
    return this._auth({ type: 'REGISTER', username, password });
  }

  logout() {
    this.storage.remove('token');
    this.token = null;
    this.autoReconnect = false;
    this._t?.close();
  }

  /** Disconnect permanently and stop timers. */
  destroy() {
    this.autoReconnect = false;
    clearInterval(this._timer);
    clearTimeout(this._reconnectTimer);
    this._t?.close();
  }

  /**
   * Called by the UI when the network or the app comes back.
   *  - force=true  ('online' event): always open a NEW connection. After Wi-Fi
   *    drops and returns, DHCP may give the phone a new IP address, so the old
   *    TCP connection (identified by src IP/port + dst IP/port) cannot be trusted.
   *  - force=false (app back in foreground): if the socket still looks alive,
   *    just re-SYNC on it (cheap and idempotent - duplicates are dropped by seq);
   *    otherwise reconnect.
   */
  reconnectNow({ force = false } = {}) {
    clearTimeout(this._reconnectTimer);
    const alive = this._t && this.status === 'online' && Date.now() - this._lastHeard < DEAD_AFTER_MS;
    if (alive && !force) {
      this._tx({ type: 'SYNC', lastSeq: this.lastSeq });
      return;
    }
    if (this._t && this.status === 'connecting' && !force) return; // already on its way
    const old = this._t;
    this._t = null; // so the old socket's close event is ignored
    old?.close();
    this._setStatus('offline');
    this.connect();
  }

  /** Queue a message. Returns the pending message object. */
  send({ to, groupId, body }) {
    const frame = { type: 'SEND', clientMsgId: newClientMsgId(), sentAt: Date.now(), body };
    if (groupId) frame.groupId = groupId;
    else frame.to = to;
    this.outbox.set(frame.clientMsgId, { frame, lastTx: 0, attempts: 0 });
    this._saveOutbox();
    const pending = this._pendingView(frame);
    this.emit('pending', pending);
    if (this.status === 'online') this._transmit(frame.clientMsgId);
    return pending;
  }

  createGroup(name, members) {
    this._tx({ type: 'CREATE_GROUP', name, members });
  }

  /** All messages of one conversation, confirmed ones by seq, then pending ones. */
  conversation(key) {
    const done = [...this.messages.values()].filter((m) => conversationKey(m, this.username) === key);
    done.sort((a, b) => a.seq - b.seq);
    const pend = [...this.outbox.values()]
      .map((o) => this._pendingView(o.frame))
      .filter((m) => conversationKey(m, this.username) === key)
      .sort((a, b) => a.sentAt - b.sentAt);
    return [...done, ...pend];
  }

  /**
   * Latency test: send `count` PINGs, one after another, and measure each
   * round-trip time. Used by the phone UI's "Network test" (near vs far from
   * the Wi-Fi access point). Resolves to { count, min, avg, p50, p95, max, lost }.
   */
  async measureRtt(count = 30, timeoutMs = 2000) {
    const samples = [];
    let lost = 0;
    for (let i = 0; i < count; i++) {
      const rtt = await new Promise((resolve) => {
        const t = Date.now();
        const start = now();
        const timer = setTimeout(() => {
          off();
          resolve(null);
        }, timeoutMs);
        const handler = (f) => {
          if (f.type === 'PONG' && f.t === t) {
            clearTimeout(timer);
            off();
            resolve(now() - start);
          }
        };
        const off = () => (this._probe = this._probe.filter((h) => h !== handler));
        this._probe.push(handler);
        this._tx({ type: 'PING', t });
      });
      if (rtt == null) lost++;
      else samples.push(rtt);
      await new Promise((r) => setTimeout(r, 20));
    }
    return { count, lost, ...summarize(samples) };
  }

  get avgAckRtt() {
    return this.stats.acks ? this.stats.ackRttTotal / this.stats.acks : null;
  }

  // ---------------------------------------------------------------- internals

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }

  _tx(frame) {
    try {
      this._t?.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  _auth(frame) {
    return new Promise((resolve, reject) => {
      this._authWaiter = { resolve, reject };
      if (this.status === 'authenticating') this._tx(frame); // socket already open
      else {
        this._authFrame = frame; // will be sent by onopen
        if (!this._t) this.connect();
      }
    });
  }

  _transmit(id) {
    const o = this.outbox.get(id);
    if (!o) return;
    if (o.attempts > 0) this.stats.retransmissions++;
    o.attempts++;
    o.lastTx = Date.now();
    o.txPerf = now();
    this._tx(o.frame);
  }

  _pendingView(frame) {
    return { ...frame, from: this.username, status: 'pending' };
  }

  /** Persist the outbox. Several changes in the same tick are written once (cheap bursts). */
  _saveOutbox() {
    if (!this.username || this._saveQueued) return;
    this._saveQueued = true;
    queueMicrotask(() => {
      this._saveQueued = false;
      const frames = [...this.outbox.values()].map((o) => o.frame);
      this.storage.set(`outbox:${this.username}`, JSON.stringify(frames));
    });
  }

  _loadOutbox() {
    try {
      const frames = JSON.parse(this.storage.get(`outbox:${this.username}`) ?? '[]');
      for (const f of frames) if (!this.outbox.has(f.clientMsgId)) this.outbox.set(f.clientMsgId, { frame: f, lastTx: 0, attempts: 0 });
    } catch {
      /* corrupt storage: ignore */
    }
  }

  _tick() {
    if (!this._t) return;
    const t = Date.now();
    // Liveness: the server PINGs every 5 s. Silence for 12 s = dead connection.
    if (this.status !== 'connecting' && this._lastHeard && t - this._lastHeard > DEAD_AFTER_MS) {
      this._t.close();
      this._onClose(this._t);
      return;
    }
    if (this.status !== 'online') return;
    // Retransmit anything not ACKed within the timeout (like the rdt 3.0 timer).
    for (const [id, o] of this.outbox) if (t - o.lastTx > RETRANSMIT_MS) this._transmit(id);
    // Our own RTT probe.
    if (!this._lastPing || t - this._lastPing >= CLIENT_PING_MS) {
      this._lastPing = t;
      this._tx({ type: 'PING', t });
    }
  }

  _onClose(t) {
    if (t !== this._t) return; // an old transport we already replaced
    this._t = null;
    this._setStatus('offline');
    if (this._authWaiter) {
      this._authWaiter.reject(new Error('connection closed'));
      this._authWaiter = null;
    }
    if (!this.autoReconnect) return;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => this.connect(), this._backoff);
    this._backoff = Math.min(this._backoff * 2, MAX_BACKOFF_MS);
  }

  _onFrame(f) {
    this._lastHeard = Date.now();
    for (const h of this._probe) h(f);
    switch (f.type) {
      case 'PING':
        return this._tx({ type: 'PONG', t: f.t });
      case 'PONG': {
        const rtt = Date.now() - f.t;
        this.stats.lastRtt = rtt;
        return this.emit('rtt', rtt);
      }
      case 'AUTH_OK': {
        const changedUser = this.username && this.username !== f.username;
        if (changedUser) {
          this.messages.clear();
          this.lastSeq = 0;
          this.outbox.clear();
        }
        this.username = f.username;
        this.token = f.token;
        this.storage.set('token', f.token);
        this._loadOutbox();
        this._authWaiter?.resolve(f.username);
        this._authWaiter = null;
        this.emit('auth', f.username);
        this._setStatus('syncing');
        return this._tx({ type: 'SYNC', lastSeq: this.lastSeq });
      }
      case 'SYNC_DONE':
        this._setStatus('online');
        this.emit('synced', f.count);
        // Retransmit everything still in the outbox (it may or may not have reached the server).
        for (const id of this.outbox.keys()) this._transmit(id);
        return;
      case 'ACK':
        return this._onAck(f);
      case 'MSG':
        return this._onMsg(f);
      case 'PRESENCE':
        this.users.set(f.username, f.online);
        return this.emit('presence', f.username, f.online);
      case 'GROUP':
        this.groups.set(f.groupId, f);
        return this.emit('group', f);
      case 'ERROR':
        return this._onError(f);
    }
  }

  _onAck(f) {
    const o = this.outbox.get(f.clientMsgId);
    if (!o) return; // ACK for something we already confirmed (duplicate ACK)
    this.outbox.delete(f.clientMsgId);
    this._saveOutbox();
    const rtt = o.txPerf != null ? now() - o.txPerf : null;
    if (rtt != null) {
      this.stats.acks++;
      this.stats.ackRttTotal += rtt;
    }
    const msg = { ...o.frame, seq: f.seq, ts: f.ts, from: this.username, status: 'sent', ackRttMs: rtt };
    delete msg.type;
    this._store(msg);
  }

  _onMsg(f) {
    const msg = { ...f, status: 'sent' };
    delete msg.type;
    // Our own message coming back (sent from another device or replayed by SYNC):
    // if it is still in our outbox, treat it as the ACK.
    if (msg.from === this.username && this.outbox.delete(msg.clientMsgId)) this._saveOutbox();
    this._store(msg);
  }

  _store(msg) {
    if (this.messages.has(msg.seq)) {
      this.stats.duplicatesDropped++;
      return;
    }
    this.messages.set(msg.seq, msg);
    if (msg.seq > this.lastSeq) this.lastSeq = msg.seq;
    this.emit('message', msg);
  }

  _onError(f) {
    if (f.ref && this.outbox.has(f.ref)) {
      const o = this.outbox.get(f.ref);
      this.outbox.delete(f.ref);
      this._saveOutbox();
      return this.emit('failed', { ...this._pendingView(o.frame), status: 'failed' }, f.reason);
    }
    if (this._authWaiter) {
      this._authWaiter.reject(new Error(f.reason));
      this._authWaiter = null;
      return;
    }
    if (f.code === 401 && this.status === 'authenticating') {
      this.storage.remove('token');
      this.token = null;
      return this.emit('authRequired', f.reason);
    }
    this.emit('error', new Error(`${f.code} ${f.reason}`));
  }
}

const now = () => globalThis.performance?.now?.() ?? Date.now();

/** min / avg / percentiles of a list of numbers (ms), rounded to 0.01. */
export function summarize(xs) {
  if (!xs.length) return { min: null, avg: null, p50: null, p95: null, p99: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  const r = (x) => Math.round(x * 100) / 100;
  return { min: r(s[0]), avg: r(s.reduce((a, b) => a + b, 0) / s.length), p50: r(pct(50)), p95: r(pct(95)), p99: r(pct(99)), max: r(s.at(-1)) };
}

export function memoryStorage() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}
