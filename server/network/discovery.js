/**
 * server/network/discovery.js — Automatic server discovery over UDP broadcast.
 *
 * Problem: a client on the Wi-Fi does not know the server's IP address.
 * Solution (same idea as the DHCP DISCOVER/OFFER exchange in Lecture 7):
 *   client  --UDP broadcast to 255.255.255.255:41234-->  "CTP-DISCOVER"
 *   server  --UDP unicast back to the client--------->  "CTP-HERE http=3000 tcp=4000 host=..."
 *
 * Broadcast frames reach every host on the subnet (link-layer broadcast address
 * FF:FF:FF:FF:FF:FF), but routers do not forward them, so this only works inside
 * the local network - exactly our deployment.
 * UDP is a good fit: one tiny request, one tiny reply, no connection needed.
 */
import dgram from 'node:dgram';
import os from 'node:os';

export const DISCOVER_MSG = 'CTP-DISCOVER';

export function startDiscoveryResponder({ discoveryPort, httpPort, tcpPort }, log = () => {}) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (msg, rinfo) => {
    if (msg.toString().trim() !== DISCOVER_MSG) return;
    const reply = `CTP-HERE http=${httpPort} tcp=${tcpPort} host=${os.hostname()}`;
    sock.send(reply, rinfo.port, rinfo.address);
    log(`  discovery request from ${rinfo.address}:${rinfo.port}`);
  });
  return new Promise((resolve) => {
    // Discovery is optional: if the port is busy we log it and carry on without it.
    sock.once('error', (e) => {
      log(`! UDP discovery disabled: ${e.message}`);
      sock.close();
      resolve(null);
    });
    sock.bind(discoveryPort, () => resolve(sock));
  });
}
