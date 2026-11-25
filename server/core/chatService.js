/**
 * server/core/chatService.js — The application logic. Protocol- and transport-agnostic:
 * it receives already-decoded frame objects and replies with frame objects.
 *
 * Reliability design (ideas from reliable data transfer, Lecture 6):
 *
 *  1. Sequence numbers. Every stored message gets a global, increasing seq
 *     (the SQLite row id). Clients remember the highest seq they have seen.
 *
 *  2. ACKs + retransmission (sender side). A client keeps each outgoing message
 *     in an "outbox" until it receives ACK {clientMsgId, seq}. If the ACK does
 *     not arrive (socket died, timeout) it RE-SENDS the same frame with the SAME
 *     clientMsgId.                                          -> no message LOSS
 *
 *  3. Duplicate detection (receiver side). Because of (2) the server may get the
 *     same message twice. UNIQUE(sender, clientMsgId) in the DB catches that: the
 *     server re-ACKs with the original seq and does NOT store/forward it again.
 *                                                           -> no DUPLICATION
 *
 *  4. Store-then-forward. A message is written to the DB before anyone is told
 *     about it, so an offline recipient never misses it.
 *
 *  5. Sync on reconnect (like a cumulative ACK). After (re)connecting, the client
 *     sends SYNC {lastSeq}; the server replays every newer message the user is
 *     part of. The connection is registered as online BEFORE the replay query,
 *     and Node is single-threaded, so a message cannot fall in a gap between
 *     "replayed" and "pushed live". (It may arrive both ways - the client drops
 *     the copy by seq.)
 */
import { performance } from 'node:perf_hooks';
import { ERR, USERNAME_RE, ProtocolError } from '../../shared/schema.js';
import { hashPassword, verifyPassword, newToken } from '../auth/auth.js';

const MAX_ERRORS_PER_CONNECTION = 20;

export class ChatService {
  /**
   * @param {import('../storage/database.js').ChatDatabase} db
   * @param {import('./sessionManager.js').SessionManager} sessions
   * @param {import('../metrics/metrics.js').Metrics} metrics
   */
  constructor(db, sessions, metrics, log = () => {}) {
    this.db = db;
    this.sessions = sessions;
    this.metrics = metrics;
    this.log = log;
  }

  // ------------------------------------------------------------------ entry points

  /** A transport accepted a new socket. */
  onOpen(conn) {
    this.sessions.add(conn);
    this.log(`+ conn #${conn.id} ${conn.protocol} from ${conn.remoteAddress}`);
  }

  /** A transport decoded a frame. Errors become ERROR frames, never crashes. */
  onFrame(conn, frame) {
    try {
      this._dispatch(conn, frame);
    } catch (err) {
      this.onProtocolError(conn, err, frame);
    }
  }

  /** A frame could not be decoded / was invalid. The connection stays up. */
  onProtocolError(conn, err, frame) {
    const known = err instanceof ProtocolError;
    if (!known) this.log(`! internal error on #${conn.id}: ${err.stack}`);
    this.metrics.inc('protocolErrors');
    conn.send({
      type: 'ERROR',
      code: known ? err.code : ERR.SERVER,
      reason: known ? err.message : 'internal server error',
      ref: frame?.clientMsgId, // lets the client mark exactly which message failed
    });
    if (++conn.errorCount > MAX_ERRORS_PER_CONNECTION) conn.terminate();
  }

  /** The socket closed (cleanly or not). Other clients are unaffected. */
  onClose(conn) {
    const wentOffline = this.sessions.remove(conn);
    this.log(`- conn #${conn.id} ${conn.username ?? '(anonymous)'} closed`);
    if (wentOffline) this.sessions.broadcast({ type: 'PRESENCE', username: wentOffline, online: false });
  }

  // ------------------------------------------------------------------ dispatch

  _dispatch(conn, frame) {
    // Frames allowed before login
    switch (frame.type) {
      case 'PING':
        return conn.send({ type: 'PONG', t: frame.t });
      case 'PONG':
        conn.lastPongAt = Date.now();
        conn.rttMs = Math.max(0, Date.now() - frame.t);
        return;
      case 'REGISTER':
        return this._register(conn, frame);
      case 'LOGIN':
        return this._login(conn, frame);
      case 'RESUME':
        return this._resume(conn, frame);
    }

    if (!conn.username) throw new ProtocolError('log in first', ERR.UNAUTHORIZED);

    switch (frame.type) {
      case 'SYNC':
        return this._sync(conn, frame);
      case 'SEND':
        return this._send(conn, frame);
      case 'CREATE_GROUP':
        return this._createGroup(conn, frame);
      default:
        throw new ProtocolError(`${frame.type} is not a client frame`);
    }
  }

  // ------------------------------------------------------------------ auth

  _register(conn, { username, password }) {
    if (conn.username) throw new ProtocolError('already logged in');
    if (!USERNAME_RE.test(username)) throw new ProtocolError('username: 3-20 letters, digits or _');
    if (password.length < 4) throw new ProtocolError('password: at least 4 characters');
    if (this.db.getUser(username)) throw new ProtocolError('username already taken', ERR.CONFLICT);
    const { hash, salt } = hashPassword(password);
    this.db.createUser(username, hash, salt);
    this.log(`  registered ${username}`);
    // Tell everyone already online that a new user exists (they can now message them).
    this.sessions.broadcast({ type: 'PRESENCE', username, online: true });
    this._authenticated(conn, username);
  }

  _login(conn, { username, password }) {
    if (conn.username) throw new ProtocolError('already logged in');
    const user = this.db.getUser(username);
    if (!user || !verifyPassword(password, user.salt, user.pass_hash))
      throw new ProtocolError('wrong username or password', ERR.UNAUTHORIZED);
    this._authenticated(conn, username);
  }

  _resume(conn, { token }) {
    if (conn.username) throw new ProtocolError('already logged in');
    const username = this.db.usernameForToken(token);
    if (!username) throw new ProtocolError('session expired, log in again', ERR.UNAUTHORIZED);
    this._authenticated(conn, username, token);
  }

  /** Common path after any successful authentication. */
  _authenticated(conn, username, existingToken) {
    const token = existingToken ?? newToken();
    if (!existingToken) this.db.createSession(token, username);

    // Register as online FIRST (see point 5 in the header comment).
    const cameOnline = this.sessions.bind(conn, username);
    conn.send({ type: 'AUTH_OK', token, username });

    // Initial state: every registered user with online flag, and the user's groups.
    for (const u of this.db.listUsernames()) {
      if (u !== username) conn.send({ type: 'PRESENCE', username: u, online: this.sessions.isOnline(u) });
    }
    for (const g of this.db.groupsOf(username)) conn.send({ type: 'GROUP', ...g });

    if (cameOnline) this.sessions.broadcast({ type: 'PRESENCE', username, online: true }, conn);
    this.log(`  #${conn.id} authenticated as ${username}`);
  }

  // ------------------------------------------------------------------ sync

  _sync(conn, { lastSeq }) {
    const missed = this.db.messagesSince(conn.username, lastSeq);
    for (const m of missed) conn.send({ type: 'MSG', ...m });
    this.metrics.inc('syncReplayed', missed.length);
    const newest = missed.length ? missed.at(-1).seq : lastSeq;
    conn.send({ type: 'SYNC_DONE', lastSeq: newest, count: missed.length });
  }

  // ------------------------------------------------------------------ messaging

  _send(conn, frame) {
    const t0 = performance.now();
    const from = conn.username;
    let recipients;

    if (frame.to) {
      if (frame.to === from) throw new ProtocolError('cannot message yourself');
      if (!this.db.getUser(frame.to)) throw new ProtocolError(`no such user: ${frame.to}`, ERR.NOT_FOUND);
      recipients = [frame.to, from]; // sender's OTHER devices also need a copy
    } else {
      const group = this.db.getGroup(frame.groupId);
      if (!group) throw new ProtocolError(`no such group: ${frame.groupId}`, ERR.NOT_FOUND);
      if (!group.members.includes(from)) throw new ProtocolError('you are not in this group', ERR.FORBIDDEN);
      recipients = group.members;
    }

    // Store exactly once (dedup by sender + clientMsgId).
    const { msg, duplicate } = this.db.storeMessage({ ...frame, from });

    // ACK = "your message is safely stored as #seq". Sent even for duplicates,
    // because a duplicate usually means our previous ACK was lost.
    conn.send({ type: 'ACK', clientMsgId: msg.clientMsgId, seq: msg.seq, ts: msg.ts, duplicate });

    if (duplicate) {
      this.metrics.inc('duplicatesSuppressed');
      return; // already delivered the first time; do NOT forward again
    }
    this.metrics.messageStored(conn.protocol);

    // Forward instantly to every online device of every recipient.
    // Offline devices will get it later through SYNC.
    const out = { type: 'MSG', ...msg };
    for (const user of recipients) {
      this.metrics.inc('liveDeliveries', this.sessions.sendToUser(user, out, conn));
    }
    this.metrics.processingTime(performance.now() - t0);
  }

  // ------------------------------------------------------------------ groups

  _createGroup(conn, { name, members }) {
    const clean = name.trim();
    if (!clean) throw new ProtocolError('group name required');
    for (const m of members) {
      if (!this.db.getUser(m)) throw new ProtocolError(`no such user: ${m}`, ERR.NOT_FOUND);
    }
    const group = this.db.createGroup(clean, conn.username, members);
    this.log(`  group ${group.groupId} "${group.name}" created by ${conn.username}`);
    for (const user of group.members) this.sessions.sendToUser(user, { type: 'GROUP', ...group });
  }
}
