/**
 * server/network/lan.js — Find this laptop's IP addresses on the local network.
 *
 * The router's DHCP server (Lecture 7) gives the laptop and every phone an IPv4
 * address in the same subnet, e.g. 192.168.1.0/24. Phones must use the laptop's
 * address on THAT interface (not 127.0.0.1, which is loopback = "this device").
 */
import os from 'node:os';

export function lanAddresses() {
  const out = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface, address: a.address, netmask: a.netmask, cidr: a.cidr });
    }
  }
  return out;
}
