/**
 * clients/tcpTransport.js — Raw TCP transport adapter for Node clients
 * (terminal client + benchmark). Speaks CTP, using CtpStreamParser to rebuild
 * frames from the TCP byte stream.
 */
import net from 'node:net';
import * as ctp from '../shared/ctpCodec.js';

export function tcpTransport(host, port) {
  return () => {
    const socket = net.connect({ host, port });
    socket.setNoDelay(true);
    const parser = new ctp.CtpStreamParser();
    const t = {
      send: (frame) => socket.write(ctp.encode(frame)),
      close: () => socket.destroy(),
      onopen: null,
      onframe: null,
      onerror: null,
      onclose: null,
    };
    socket.on('connect', () => t.onopen?.());
    socket.on('data', (chunk) => {
      try {
        for (const f of parser.push(chunk)) t.onframe?.(f);
      } catch (e) {
        t.onerror?.(e);
        socket.destroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => t.onclose?.());
    return t;
  };
}
