/**
 * shared/schema.js — The single source of truth for every frame (message) type.
 *
 * Both application-layer protocols (JSON and CTP) carry exactly the same
 * logical frames; they only differ in *syntax* (how a frame is turned into bytes).
 * This file defines the *semantics*: which frame types exist and which fields
 * each one has. Both codecs use it to validate frames, so a malformed frame is
 * rejected the same way no matter which protocol it arrived on.
 *
 * This module is plain ES JavaScript with no Node-only APIs, so the exact same
 * file is imported by the server, the browser client, the CLI client and the
 * benchmark.
 *
 * Field kinds:
 *   str  - text, must not contain CR or LF (so it can be a CTP header value)
 *   int  - non-negative integer (sequence numbers, timestamps)
 *   bool - true / false
 *   list - array of str (e.g. group members)
 *   body - free text, may contain anything (in CTP it travels in the body)
 */

export const PROTOCOL_VERSION = 1;

/** Limits that protect the server from abusive or broken clients. */
export const LIMITS = {
  MAX_FRAME_BYTES: 64 * 1024, // whole encoded frame
  MAX_BODY_CHARS: 4000, // chat message text
  MAX_STR_CHARS: 200, // any single header-like field
  MAX_LIST_ITEMS: 50, // e.g. members of a group
};

/** Usernames are restricted so they are safe inside comma-separated lists. */
export const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

// Helper to declare a field compactly: f('str') or f('str', { optional: true })
const f = (kind, opts = {}) => ({ kind, optional: false, ...opts });

/**
 * Frame catalogue. Direction: C->S = client to server, S->C = server to client.
 */
export const FRAME_TYPES = {
  // ---- Authentication (C->S) ----
  REGISTER: { dir: 'C->S', fields: { username: f('str'), password: f('str') } },
  LOGIN: { dir: 'C->S', fields: { username: f('str'), password: f('str') } },
  RESUME: { dir: 'C->S', fields: { token: f('str') } }, // reconnect with saved session token
  AUTH_OK: { dir: 'S->C', fields: { token: f('str'), username: f('str') } },

  // ---- Synchronisation after (re)connect ----
  // Client says "I have everything up to lastSeq"; server replays every newer message.
  SYNC: { dir: 'C->S', fields: { lastSeq: f('int') } },
  SYNC_DONE: { dir: 'S->C', fields: { lastSeq: f('int'), count: f('int') } },

  // ---- Messaging ----
  // clientMsgId is chosen by the sender; it lets the server detect retransmissions.
  SEND: {
    dir: 'C->S',
    fields: {
      clientMsgId: f('str'),
      to: f('str', { optional: true }), // direct message: recipient username
      groupId: f('str', { optional: true }), // OR group message: group id
      sentAt: f('int'),
      body: f('body'),
    },
  },
  // Server -> sender: "stored safely, your message got global sequence number seq".
  ACK: {
    dir: 'S->C',
    fields: { clientMsgId: f('str'), seq: f('int'), ts: f('int'), duplicate: f('bool') },
  },
  // Server -> recipients (and sender's other devices): a stored message.
  MSG: {
    dir: 'S->C',
    fields: {
      seq: f('int'),
      clientMsgId: f('str'),
      from: f('str'),
      to: f('str', { optional: true }),
      groupId: f('str', { optional: true }),
      sentAt: f('int'),
      ts: f('int'),
      body: f('body'),
    },
  },

  // ---- Groups ----
  CREATE_GROUP: { dir: 'C->S', fields: { name: f('str'), members: f('list') } },
  GROUP: {
    dir: 'S->C',
    fields: { groupId: f('str'), name: f('str'), members: f('list'), createdBy: f('str') },
  },

  // ---- Presence ----
  PRESENCE: { dir: 'S->C', fields: { username: f('str'), online: f('bool') } },

  // ---- Liveness / RTT measurement (either direction) ----
  PING: { dir: 'both', fields: { t: f('int') } },
  PONG: { dir: 'both', fields: { t: f('int') } },

  // ---- Errors ----
  ERROR: {
    dir: 'S->C',
    fields: { code: f('int'), reason: f('str'), ref: f('str', { optional: true }) },
  },
};

/** Error codes, loosely modelled on HTTP status codes from Lecture 2. */
export const ERR = {
  BAD_FRAME: 400, // could not parse / failed validation
  UNAUTHORIZED: 401, // must log in first, or wrong password
  FORBIDDEN: 403, // e.g. posting to a group you are not in
  NOT_FOUND: 404, // unknown user / group
  CONFLICT: 409, // username already taken
  TOO_LARGE: 413, // frame or body too big
  SERVER: 500,
};

/** Thrown by codecs/validation when a frame is malformed. */
export class ProtocolError extends Error {
  constructor(message, code = ERR.BAD_FRAME) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

const hasCRLF = (s) => /[\r\n]/.test(s);

/**
 * Validate a decoded frame object against the catalogue.
 * Returns a clean copy that contains only known fields (unknown ones are dropped).
 * Throws ProtocolError on any problem.
 */
export function validateFrame(frame) {
  if (!frame || typeof frame !== 'object') throw new ProtocolError('frame must be an object');
  const spec = FRAME_TYPES[frame.type];
  if (!spec) throw new ProtocolError(`unknown frame type: ${frame.type}`);

  const clean = { type: frame.type };
  for (const [name, field] of Object.entries(spec.fields)) {
    const value = frame[name];
    if (value === undefined || value === null || value === '') {
      if (field.optional) continue;
      // An empty body is still "present" but we do not allow empty chat messages.
      throw new ProtocolError(`${frame.type}: missing field "${name}"`);
    }
    switch (field.kind) {
      case 'str':
        if (typeof value !== 'string') throw new ProtocolError(`${name} must be a string`);
        if (hasCRLF(value)) throw new ProtocolError(`${name} must not contain CR/LF`);
        if (value.length > LIMITS.MAX_STR_CHARS) throw new ProtocolError(`${name} too long`, ERR.TOO_LARGE);
        break;
      case 'int':
        if (!Number.isSafeInteger(value) || value < 0) throw new ProtocolError(`${name} must be a non-negative integer`);
        break;
      case 'bool':
        if (typeof value !== 'boolean') throw new ProtocolError(`${name} must be a boolean`);
        break;
      case 'list':
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || hasCRLF(v) || v.includes(',')))
          throw new ProtocolError(`${name} must be a list of plain strings`);
        if (value.length > LIMITS.MAX_LIST_ITEMS) throw new ProtocolError(`${name} has too many items`, ERR.TOO_LARGE);
        break;
      case 'body':
        if (typeof value !== 'string') throw new ProtocolError(`${name} must be text`);
        if (value.length > LIMITS.MAX_BODY_CHARS) throw new ProtocolError('message body too long', ERR.TOO_LARGE);
        break;
    }
    clean[name] = value;
  }

  // Cross-field rule: a SEND goes to exactly one destination.
  if (frame.type === 'SEND' && !!clean.to === !!clean.groupId)
    throw new ProtocolError('SEND needs exactly one of "to" or "groupId"');

  return clean;
}
