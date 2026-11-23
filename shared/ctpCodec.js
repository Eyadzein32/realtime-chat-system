/**
 * shared/ctpCodec.js — Application-layer protocol #2: CTP ("Chat Text Protocol"),
 * our own custom-designed protocol.
 *
 * CTP is deliberately modelled on HTTP/1.1 and SMTP from Lectures 1-2:
 * human-readable ASCII lines, CRLF line endings, a start line, header lines,
 * a blank line, then a body whose length is given by Content-Length.
 *
 *   CTP/1 SEND\r\n                      <- start line: version + frame type
 *   Client-Msg-Id: k3j9x\r\n             <- one header per field
 *   To: bob\r\n
 *   Sent-At: 1732190000000\r\n
 *   Content-Length: 5\r\n                <- size of body in BYTES (UTF-8)
 *   \r\n                                 <- blank line = end of headers
 *   hello                                <- body (may contain anything, even CRLF)
 *
 * Why Content-Length? TCP is a BYTE STREAM (Lecture 5/6): it does not keep
 * message boundaries. One recv() can contain half a frame, or three frames glued
 * together. CTP therefore carries its own framing, so it works over raw TCP
 * sockets (see CtpStreamParser below) as well as inside WebSocket messages.
 *
 * Header names are derived from schema field names: clientMsgId -> Client-Msg-Id.
 * Value encoding: int = decimal, bool = true/false, list = comma-separated.
 */
import { PROTOCOL_VERSION, LIMITS, FRAME_TYPES, ProtocolError, ERR, validateFrame } from './schema.js';

export const name = 'ctp';

const CRLF = '\r\n';
const START = `CTP/${PROTOCOL_VERSION}`;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

/** clientMsgId -> Client-Msg-Id */
export function toHeaderName(field) {
  return field
    .replace(/([A-Z])/g, '-$1')
    .split('-')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('-');
}

// Pre-compute, per frame type, a lowercase header name -> field name lookup.
const HEADER_LOOKUP = {};
for (const [type, spec] of Object.entries(FRAME_TYPES)) {
  HEADER_LOOKUP[type] = {};
  for (const field of Object.keys(spec.fields)) HEADER_LOOKUP[type][toHeaderName(field).toLowerCase()] = field;
}

/** frame object -> CTP text (string) */
export function encode(frame) {
  const clean = validateFrame(frame);
  const spec = FRAME_TYPES[clean.type];
  const lines = [`${START} ${clean.type}`];
  let body = '';

  for (const [field, def] of Object.entries(spec.fields)) {
    const value = clean[field];
    if (value === undefined) continue;
    if (def.kind === 'body') {
      body = value;
      continue;
    }
    const text = def.kind === 'list' ? value.join(',') : String(value);
    lines.push(`${toHeaderName(field)}: ${text}`);
  }
  lines.push(`Content-Length: ${enc.encode(body).length}`);
  return lines.join(CRLF) + CRLF + CRLF + body;
}

/** Parse the header block (text before the blank line) into { type, headers, contentLength }. */
function parseHead(headText) {
  const lines = headText.split(CRLF);
  const startParts = lines[0].split(' ');
  if (startParts.length !== 2 || startParts[0] !== START)
    throw new ProtocolError(`bad start line: "${lines[0].slice(0, 40)}"`);
  const type = startParts[1];
  if (!FRAME_TYPES[type]) throw new ProtocolError(`unknown frame type: ${type}`);

  const headers = {};
  let contentLength = 0;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) throw new ProtocolError(`bad header line: "${line.slice(0, 40)}"`);
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'content-length') {
      contentLength = Number(value);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) throw new ProtocolError('bad Content-Length');
      if (contentLength > LIMITS.MAX_FRAME_BYTES) throw new ProtocolError('frame too large', ERR.TOO_LARGE);
    } else {
      headers[key] = value;
    }
  }
  return { type, headers, contentLength };
}

/** Turn header strings back into typed field values, then validate. */
function buildFrame(type, headers, bodyText) {
  const spec = FRAME_TYPES[type];
  const frame = { type };
  for (const [key, raw] of Object.entries(headers)) {
    const field = HEADER_LOOKUP[type][key];
    if (!field) continue; // unknown headers are ignored (forward compatible, like HTTP)
    const kind = spec.fields[field].kind;
    if (kind === 'int') {
      if (!/^\d+$/.test(raw)) throw new ProtocolError(`${field} must be an integer`);
      frame[field] = Number(raw);
    } else if (kind === 'bool') {
      if (raw !== 'true' && raw !== 'false') throw new ProtocolError(`${field} must be true/false`);
      frame[field] = raw === 'true';
    } else if (kind === 'list') {
      frame[field] = raw === '' ? [] : raw.split(',').map((s) => s.trim());
    } else {
      frame[field] = raw;
    }
  }
  const bodyField = Object.entries(spec.fields).find(([, d]) => d.kind === 'body');
  if (bodyField) frame[bodyField[0]] = bodyText;
  return validateFrame(frame);
}

/**
 * Decode ONE complete CTP frame (used for WebSocket, where each WS message is
 * exactly one frame). Accepts a string or bytes.
 */
export function decode(data) {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  if (bytes.length > LIMITS.MAX_FRAME_BYTES + 1024) throw new ProtocolError('frame too large', ERR.TOO_LARGE);
  const sep = indexOfBlankLine(bytes, 0);
  if (sep < 0) throw new ProtocolError('missing blank line after headers');
  const { type, headers, contentLength } = parseHead(dec.decode(bytes.subarray(0, sep)));
  const bodyBytes = bytes.subarray(sep + 4);
  if (bodyBytes.length !== contentLength)
    throw new ProtocolError(`Content-Length ${contentLength} does not match body size ${bodyBytes.length}`);
  return buildFrame(type, headers, dec.decode(bodyBytes));
}

/** Find "\r\n\r\n" in a byte array, return its index or -1. */
function indexOfBlankLine(bytes, from) {
  for (let i = from; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

/**
 * CtpStreamParser — reassembles CTP frames from a raw TCP byte stream.
 *
 * Usage:  const p = new CtpStreamParser();
 *         socket.on('data', chunk => { for (const f of p.push(chunk)) handle(f); });
 *
 * It buffers bytes until a full header block AND the full body (Content-Length
 * bytes) have arrived. Handles both cases TCP can produce:
 *   - fragmentation: one frame split over several chunks
 *   - coalescing:    several frames inside one chunk
 * A malformed frame throws ProtocolError; the caller should then close the
 * connection, because after a framing error the stream position is unknown.
 */
export class CtpStreamParser {
  constructor() {
    this.buf = new Uint8Array(0);
  }

  push(chunk) {
    // Append the new chunk to whatever is left from before.
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    const frames = [];
    for (;;) {
      const sep = indexOfBlankLine(this.buf, 0);
      if (sep < 0) {
        if (this.buf.length > 8 * 1024) throw new ProtocolError('header block too large', ERR.TOO_LARGE);
        break; // need more bytes for the headers
      }
      const { type, headers, contentLength } = parseHead(dec.decode(this.buf.subarray(0, sep)));
      const frameEnd = sep + 4 + contentLength;
      if (this.buf.length < frameEnd) break; // body not complete yet
      const body = dec.decode(this.buf.subarray(sep + 4, frameEnd));
      frames.push(buildFrame(type, headers, body));
      this.buf = this.buf.slice(frameEnd); // keep the rest (may be the start of the next frame)
    }
    return frames;
  }
}
