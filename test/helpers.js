/** Shared helpers for tests: start a throw-away server and make clients. */
import { startServer } from '../server/index.js';
import { ChatClient, webSocketTransport } from '../shared/chatClient.js';
import { tcpTransport } from '../clients/tcpTransport.js';
import * as json from '../shared/jsonCodec.js';
import * as ctp from '../shared/ctpCodec.js';

export async function testServer(extra = {}) {
  return startServer({ httpPort: 0, tcpPort: 0, discoveryPort: 0, dbPath: ':memory:', quiet: true, ...extra });
}

/** kind: 'ws/json' | 'ws/ctp' | 'tcp/ctp' */
export function makeClient(server, kind = 'ws/json', opts = {}) {
  const transport =
    kind === 'tcp/ctp'
      ? tcpTransport('127.0.0.1', server.tcpPort)
      : kind === 'ws/ctp'
        ? webSocketTransport(`ws://127.0.0.1:${server.httpPort}/ws`, ctp, 'ctp.v1')
        : webSocketTransport(`ws://127.0.0.1:${server.httpPort}/ws`, json, 'json.v1');
  return new ChatClient({ transport, ...opts });
}

/** Resolve when `predicate()` becomes true (polls), or reject after `ms`. */
export function waitFor(predicate, ms = 3000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (predicate()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - start > ms) {
        clearInterval(iv);
        reject(new Error(`timeout waiting for ${label}`));
      }
    }, 5);
  });
}

export const onceEvent = (emitter, ev) => new Promise((r) => emitter.on(ev, r));
