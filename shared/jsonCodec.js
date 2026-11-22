/**
 * shared/jsonCodec.js — Application-layer protocol #1: "JSON frames".
 *
 * Syntax: every frame is ONE JSON object, carried in ONE WebSocket text message.
 *   {"v":1,"type":"SEND","clientMsgId":"k3j..","to":"bob","sentAt":1732190000000,"body":"hi"}
 *
 * Framing (where does one message end?) is done for us by WebSocket, which
 * already preserves message boundaries on top of TCP's byte stream. That is why
 * JSON is only offered over WebSocket and not over raw TCP in this project.
 *
 * Pros: self-describing, trivial to parse in a browser, easy to extend.
 * Cons: field names are repeated in every frame (bigger than CTP for small messages).
 */
import { PROTOCOL_VERSION, LIMITS, ProtocolError, ERR, validateFrame } from './schema.js';

export const name = 'json';

/** frame object -> string ready to send */
export function encode(frame) {
  const clean = validateFrame(frame);
  return JSON.stringify({ v: PROTOCOL_VERSION, ...clean });
}

/** string received -> validated frame object (throws ProtocolError) */
export function decode(text) {
  if (typeof text !== 'string') text = new TextDecoder().decode(text);
  if (text.length > LIMITS.MAX_FRAME_BYTES) throw new ProtocolError('frame too large', ERR.TOO_LARGE);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new ProtocolError('invalid JSON');
  }
  if (obj?.v !== PROTOCOL_VERSION) throw new ProtocolError(`unsupported protocol version ${obj?.v}`);
  return validateFrame(obj);
}
