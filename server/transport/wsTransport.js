/**
 * server/transport/wsTransport.js — WebSocket transport (used by the phone browsers).
 *
 * A browser cannot open a raw TCP socket, but it can open a WebSocket:
 *   1. The browser sends an ordinary HTTP GET with "Upgrade: websocket".
 *   2. The server answers "101 Switching Protocols".
 *   3. From then on the SAME TCP connection carries WebSocket messages in both
 *      directions, so the server can PUSH messages instantly (no polling).
 *
 * Protocol negotiation uses the standard Sec-WebSocket-Protocol header:
 * the client asks for "ctp.v1" or "json.v1", and we pick the matching codec.
 * This is how one server port speaks both of our application-layer protocols.
 */
import { WebSocketServer, WebSocket } from 'ws';
import * as jsonCodec from '../../shared/jsonCodec.js';
import * as ctpCodec from '../../shared/ctpCodec.js';
import { LIMITS } from '../../shared/schema.js';
import { Connection } from '../core/connection.js';

const CODECS = { 'json.v1': jsonCodec, 'ctp.v1': ctpCodec };

export function attachWebSocket(httpServer, chat, metrics) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: LIMITS.MAX_FRAME_BYTES + 1024,
    // Choose the application protocol requested by the client (default JSON).
    handleProtocols: (protocols) => {
      for (const p of protocols) if (CODECS[p]) return p;
      return false;
    },
  });

  wss.on('connection', (ws, req) => {
    const codec = CODECS[ws.protocol] ?? jsonCodec;
    const conn = new Connection({
      transport: 'ws',
      codec,
      remoteAddress: req.socket.remoteAddress,
      remotePort: req.socket.remotePort,
      rawSend: (data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
      rawTerminate: () => ws.terminate(),
      metrics,
    });
    chat.onOpen(conn);

    ws.on('message', (data) => {
      conn.countIn(data.length);
      let frame;
      try {
        frame = codec.decode(data.toString('utf8')); // one WS message = exactly one frame
      } catch (err) {
        return chat.onProtocolError(conn, err);
      }
      chat.onFrame(conn, frame);
    });

    // 'error' is always followed by 'close'; we only need to avoid an unhandled exception.
    ws.on('error', () => {});
    ws.on('close', () => chat.onClose(conn));
  });

  return wss;
}
