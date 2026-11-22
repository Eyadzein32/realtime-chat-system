/**
 * server/storage/database.js — Persistent storage (Additional feature #1).
 *
 * Uses SQLite through Node's built-in `node:sqlite` module (no extra install).
 * All queries are synchronous: Node runs our JavaScript on ONE thread, so a
 * synchronous insert-then-broadcast can never interleave with another client's
 * request. That property is what lets us guarantee ordering and no duplicates
 * without locks.
 *
 * Tables
 *   users          registered accounts (password stored as salted scrypt hash)
 *   sessions       login tokens so a phone can reconnect without re-typing the password
 *   groups_        group chats (trailing underscore: GROUPS is an SQL keyword)
 *   group_members  which user is in which group
 *   messages       every chat message. id = global sequence number ("seq").
 *                  UNIQUE(sender, client_msg_id) is the duplicate filter.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  username   TEXT PRIMARY KEY,
  pass_hash  TEXT NOT NULL,
  salt       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS groups_ (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups_(id),
  username TEXT NOT NULL REFERENCES users(username),
  PRIMARY KEY (group_id, username)
);
CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,  -- global sequence number (seq)
  sender        TEXT NOT NULL REFERENCES users(username),
  recipient     TEXT,                               -- set for direct messages
  group_id      INTEGER,                            -- set for group messages
  body          TEXT NOT NULL,
  client_msg_id TEXT NOT NULL,
  sent_at       INTEGER NOT NULL,                   -- sender's clock
  server_ts     INTEGER NOT NULL,                   -- server's clock when stored
  UNIQUE (sender, client_msg_id)                    -- duplicate suppression
);
CREATE INDEX IF NOT EXISTS idx_msg_recipient ON messages(recipient, id);
CREATE INDEX IF NOT EXISTS idx_msg_group     ON messages(group_id, id);
CREATE INDEX IF NOT EXISTS idx_msg_sender    ON messages(sender, id);
`;

/** Convert a DB row into the shape of a MSG frame. */
function rowToMsg(r) {
  return {
    seq: r.id,
    clientMsgId: r.client_msg_id,
    from: r.sender,
    to: r.recipient ?? undefined,
    groupId: r.group_id != null ? `g${r.group_id}` : undefined,
    sentAt: r.sent_at,
    ts: r.server_ts,
    body: r.body,
  };
}

/** "g12" -> 12 (or null if malformed) */
export function parseGroupId(groupId) {
  const m = /^g(\d+)$/.exec(groupId ?? '');
  return m ? Number(m[1]) : null;
}

export class ChatDatabase {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);

    // Prepared statements are compiled once and reused (faster, and safe from SQL injection).
    const p = (sql) => this.db.prepare(sql);
    this.q = {
      insertUser: p('INSERT INTO users (username, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)'),
      getUser: p('SELECT * FROM users WHERE username = ?'),
      allUsers: p('SELECT username FROM users ORDER BY username'),
      insertSession: p('INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)'),
      getSession: p('SELECT username FROM sessions WHERE token = ?'),
      insertGroup: p('INSERT INTO groups_ (name, created_by, created_at) VALUES (?, ?, ?)'),
      insertMember: p('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)'),
      getGroup: p('SELECT * FROM groups_ WHERE id = ?'),
      groupMembers: p('SELECT username FROM group_members WHERE group_id = ? ORDER BY username'),
      groupsOfUser: p(
        'SELECT g.* FROM groups_ g JOIN group_members m ON m.group_id = g.id WHERE m.username = ? ORDER BY g.id',
      ),
      insertMsg: p(
        `INSERT INTO messages (sender, recipient, group_id, body, client_msg_id, sent_at, server_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
      findMsgByClientId: p('SELECT * FROM messages WHERE sender = ? AND client_msg_id = ?'),
      // Every message the user is part of (sent, received, or in one of their groups) newer than lastSeq.
      messagesSince: p(
        `SELECT * FROM messages
          WHERE id > ?
            AND (sender = ? OR recipient = ?
                 OR group_id IN (SELECT group_id FROM group_members WHERE username = ?))
          ORDER BY id`,
      ),
      countMessages: p('SELECT COUNT(*) AS n FROM messages'),
    };
  }

  // ---- users & sessions ----
  createUser(username, passHash, salt) {
    this.q.insertUser.run(username, passHash, salt, Date.now());
  }
  getUser(username) {
    return this.q.getUser.get(username);
  }
  listUsernames() {
    return this.q.allUsers.all().map((r) => r.username);
  }
  createSession(token, username) {
    this.q.insertSession.run(token, username, Date.now());
  }
  usernameForToken(token) {
    return this.q.getSession.get(token)?.username ?? null;
  }

  // ---- groups ----
  createGroup(name, createdBy, members) {
    this.db.exec('BEGIN');
    try {
      const { lastInsertRowid } = this.q.insertGroup.run(name, createdBy, Date.now());
      const id = Number(lastInsertRowid);
      for (const m of new Set([createdBy, ...members])) this.q.insertMember.run(id, m);
      this.db.exec('COMMIT');
      return this.getGroup(`g${id}`);
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  getGroup(groupId) {
    const id = parseGroupId(groupId);
    if (id == null) return null;
    const g = this.q.getGroup.get(id);
    if (!g) return null;
    return {
      groupId: `g${g.id}`,
      name: g.name,
      createdBy: g.created_by,
      members: this.q.groupMembers.all(g.id).map((r) => r.username),
    };
  }
  groupsOf(username) {
    return this.q.groupsOfUser.all(username).map((g) => this.getGroup(`g${g.id}`));
  }

  // ---- messages ----
  /**
   * Store a message exactly once.
   * Returns { msg, duplicate }. If (sender, clientMsgId) already exists the
   * original row is returned with duplicate=true and NOTHING is inserted.
   */
  storeMessage({ from, to, groupId, body, clientMsgId, sentAt }) {
    const existing = this.q.findMsgByClientId.get(from, clientMsgId);
    if (existing) return { msg: rowToMsg(existing), duplicate: true };
    const ts = Date.now();
    const { lastInsertRowid } = this.q.insertMsg.run(
      from,
      to ?? null,
      groupId ? parseGroupId(groupId) : null,
      body,
      clientMsgId,
      sentAt,
      ts,
    );
    return {
      msg: { seq: Number(lastInsertRowid), clientMsgId, from, to, groupId, sentAt, ts, body },
      duplicate: false,
    };
  }
  messagesSince(username, lastSeq) {
    return this.q.messagesSince.all(lastSeq, username, username, username).map(rowToMsg);
  }
  messageCount() {
    return this.q.countMessages.get().n;
  }

  close() {
    this.db.close();
  }
}
