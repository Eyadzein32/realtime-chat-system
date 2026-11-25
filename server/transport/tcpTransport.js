/**
 * server/transport/tcpTransport.js — Raw TCP socket transport (CTP only).
 *
 * This is classic socket programming from Lecture 5: the server creates a
 * listening ("welcome") socket; every client connection gets its own new
 * connection socket. Node's event loop handles all sockets concurrently on one
 * thread, so there is no thread-per-client.
 *
 * TCP gives a reliable, in-order BYTE STREAM with no message boundaries, so the
 * CtpStreamParser rebuilds frames using Content-Length.
 * Used by the terminal client (clients/tcp-client.js) and the benchmark.
 */
import net from 'node:net';
import * as ctpCodec from '../../shared/ctpCodec.js';
import { Connection } from '../core/connection.js';

export function startTcpServer({ host, port }, chat, metrics) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true); // disable Nagle's algorithm: send small chat frames immediately
    socket.setKeepAlive(true, 10_000); // OS-level keepalive in addition to our app-level PING

    const parser = new ctpCodec.CtpStreamParser();
    const conn = new Connection({
      transport: 'tcp',
      codec: ctpCodec,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      rawSend: (data) => {
        if (!socket.destroyed && socket.writable) socket.write(data);
      },
      rawTerminate: () => socket.destroy(),
      metrics,
    });
    chat.onOpen(conn);

    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = parser.push(chunk);
      } catch (err) {
        // After a framing error we no longer know where the next frame starts,
        // so report it and close this one connection (others are unaffected).
        chat.onProtocolError(conn, err);
        socket.end();
        return;
      }
      conn.countIn(chunk.length, frames.length);
      for (const frame of frames) chat.onFrame(conn, frame);
    });

    socket.on('error', () => {}); // ECONNRESET etc. -> 'close' follows
    socket.on('close', () => chat.onClose(conn));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
