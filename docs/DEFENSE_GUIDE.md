# Oral defense & demo guide (internal, for the team)

The TA can ask **any** member about **any** part, and each person gets about 1 minute. Everyone reads the whole file; each person owns one area below and commits it from their own GitHub account.

## Suggested ownership (also the commit split)

| Member | Owns | Files |
|---|---|---|
| **Sarah**: UI, HTTP & evaluation | web app, page server, benchmark, report | `public/index.html`, `public/app.js`, `public/style.css`, `server/http/*`, `bench/*`, `README.md` |
| **Jana**: network & transport | sockets, WebSocket/TCP servers, discovery, heartbeat, startup, dashboard, CLI | `server/transport/*`, `server/network/*`, `server/core/connection.js`, `server/core/sessionManager.js`, `server/index.js`, `server/config.js`, `public/dashboard.html`, `clients/*` |
| **Eyad**: application protocols & client engine, **repo owner** | repo setup, frame schema, JSON codec, CTP codec + stream parser, ChatClient | `package.json`, `.gitignore`, `shared/*`, `test/protocols.test.js` |
| **Roqaia**: reliability, persistence & groups | chat rules (ACK/dedup/sync), DB, auth, groups, metrics counters | `server/core/chatService.js`, `server/storage/*`, `server/auth/*`, `server/metrics/*`, `test/integration.test.js`, `test/helpers.js` |

Each person's folder (`eyad/`, `sarah/`, `jana/`, `roqaia/`) has a `DELIVERABLES.md` with their commit plan and questions. The build order is in `PROJECT_GUIDE.md`.

Commit in small steps over several days, each member pushing their own files and edits. One person pushing everything shows up in the git history and gets the others zeroed.

---

## Demo plan (must finish in 5 minutes)

**Before the slot:** laptop charged, `npm install` done, server already running, all 4 phones logged in, a group already created.

1. Network: use a **phone hotspot or your own router** (campus Wi-Fi may block device-to-device traffic). On macOS, allow incoming connections for `node` when the firewall asks.
2. Show the server terminal (LAN URL) and the **dashboard**: 4 connections, their IPs, RTT, protocol per phone.
3. **Real-time DM:** phone A → phone B appears instantly. Reply. *(bi-directional)*
4. **Two protocols:** two phones on JSON, two on CTP (chosen at login), and they chat with each other. Dashboard shows `ws/json` and `ws/ctp`.
5. **Offline sync:** turn Wi-Fi OFF on phone B, send it 3 messages from A, turn Wi-Fi ON → they appear without refreshing, once each, in order. Point at the dashboard's "Replayed by SYNC" and "Duplicates suppressed" counters.
6. **Graceful close:** kill phone C's browser tab → its dot goes grey for everyone, others keep chatting.
7. **Group chat** message to all four. **Persistence:** log in on the laptop browser and the full history is there; restart the server and history is still there.
8. (Optional, 20 s) `npm run cli` → UDP discovery finds the server, chat over raw TCP.

---

## Likely questions, with short answers

### Network / link layer
- **How do phones find the laptop?** All devices are on one subnet; the router's DHCP gave them IPs. The server prints its LAN IP (`server/network/lan.js`). The CLI also finds it by UDP broadcast to `255.255.255.255:41234` (`discovery.js`), the same idea as DHCP DISCOVER/OFFER.
- **Why not `localhost`?** 127.0.0.1 is loopback: on a phone it means the phone itself.
- **Why does the server listen on `0.0.0.0`?** To accept connections on every interface (Wi-Fi, Ethernet, loopback).
- **Does traffic go through NAT?** No. Phone and laptop are on the same LAN, so packets go host → AP → host. ARP maps the laptop's IP to its MAC. NAT only applies when leaving to the Internet, and it would block *incoming* connections, which is why everyone must be on the same LAN.
- **Why might it fail on university Wi-Fi?** Client/AP isolation blocks station-to-station frames. That's why we use a hotspot.

### Transport layer
- **TCP or UDP for messages? Why?** TCP: we need reliable, in-order delivery and connection state. UDP is only used for one-shot discovery, where loss just means "retry".
- **Why WebSocket and not plain HTTP?** HTTP is request/response, so the server can't push and the client would have to poll. WebSocket upgrades one HTTP request (`Upgrade: websocket` → `101 Switching Protocols`) into a full-duplex TCP channel, so the server pushes instantly.
- **Where is the socket code?** `server/transport/tcpTransport.js`: `net.createServer` is the welcome socket, and the callback receives a new connection socket per client. `wsTransport.js` does the same for WebSockets.
- **How do you serve many clients at once?** Node's event loop: non-blocking sockets plus callbacks on one thread, no thread per client. `SessionManager` keeps a `Set` of connections and a `username → Set<Connection>` map (one user can have several devices).
- **TCP is reliable. Why do you need ACKs and retransmission?** TCP only guarantees delivery *while the connection lives*. If the phone's Wi-Fi drops, bytes in flight or in the send buffer are lost with the connection, and TCP can't tell the app which messages made it. Our application-level ACK says "stored in the DB as #seq".
- **How do you guarantee no loss?** Outbox plus ACK plus retransmit on timeout (4 s) and on reconnect (`chatClient.js`); store-then-forward on the server; SYNC on reconnect.
- **How do you guarantee no duplicates?** The sender picks `clientMsgId`. The DB has `UNIQUE(sender, client_msg_id)`, so a retransmission is re-ACKed with the old seq and not forwarded. Receivers also ignore a `seq` they already have. This is like rdt 2.1/3.0 handling duplicate packets with sequence numbers.
- **What's `lastSeq`?** The highest sequence number received, like a cumulative ACK. `SYNC{lastSeq}` means "send me everything after this".
- **Can a message slip between SYNC and live delivery?** No. The connection is registered as online *before* the SYNC query runs, and Node is single-threaded, so any message stored later is pushed live. At worst a message arrives both ways, and the duplicate is dropped by seq.
- **What if a phone disappears without closing?** That's a half-open connection: no FIN is ever sent. Our heartbeat sends `PING` every 5 s, and no `PONG` for 15 s closes the socket (`sessionManager.js`). The client also reconnects if it hears nothing for 12 s.
- **Why `setNoDelay(true)`?** It disables Nagle's algorithm, which would hold back small writes waiting for more data or an ACK. Chat frames are small and latency-sensitive.
- **TCP is a byte stream. How do you know where a CTP frame ends?** `Content-Length`. `CtpStreamParser` buffers until it has the full header block (ending in `\r\n\r\n`) plus the body bytes. It handles fragmentation and coalescing, and the tests feed it 1-byte chunks.
- **Why does the client reconnect on the `online` event even if the socket looks open?** After a Wi-Fi drop, DHCP may assign a new IP. A TCP connection is identified by (src IP, src port, dst IP, dst port), so the old one is dead. A fresh connection plus SYNC is always safe.

### Application layer
- **What exactly are your two protocols?** They share the same *frames* (semantics, `schema.js`) with different *syntax*. JSON: one JSON object per WebSocket message. CTP (ours): HTTP-like text, i.e. start line `CTP/1 SEND`, headers like `To: bob`, a blank line, then the body sized by `Content-Length`.
- **How does the server know which protocol a phone uses?** WebSocket subprotocol negotiation: the client sends `Sec-WebSocket-Protocol: ctp.v1` or `json.v1`, and `handleProtocols` picks the codec. Raw TCP is always CTP.
- **How can a JSON phone talk to a CTP phone?** The server decodes to a frame object and re-encodes with each recipient connection's codec (`Connection.send`).
- **Why is CTP not smaller than JSON?** It saves quotes and braces but adds `Content-Length` and longer header names (132 B vs 134 B). Its real advantages are that it's streamable over raw TCP, readable, and the body needs no escaping.
- **Why can't JSON run over raw TCP in your design?** JSON has no length prefix or delimiter of its own. We'd need newline-delimited JSON or a length prefix; WebSocket already provides message boundaries.
- **What's "correct encapsulation"?** Every frame is validated against the schema: types, required fields, no CR/LF in headers, size limits. Bad input gets `ERROR{code}` (codes like HTTP 400/401/403/404/409/413), and the server never crashes.
- **What metrics does the server expose?** `metrics.js` counters, sampled every second into rates and kept as a 60 s history; `GET /api/metrics`; the `/dashboard` page polls it.

### Additional features
- **How are passwords stored?** As salted scrypt hashes (`auth.js`), compared with `timingSafeEqual`.
- **What's the token for?** After login the server returns a random 256-bit token, saved in `localStorage`. On reconnect the client sends `RESUME{token}` instead of the password.
- **Why SQLite?** It's built into Node 22 (no server to install), it's a single file, and it's durable. Indexes on `(recipient,id)`, `(group_id,id)` and `(sender,id)` make SYNC fast.
- **How does a group message work?** Stored once with `group_id`, then pushed to every member's online devices. Offline members get it via SYNC because the query includes groups they belong to.

### Performance
- **How did you measure latency?** `bench/benchmark.js` runs sender and receiver in one process, so a single clock gives exact one-way time. On phones we measure RTT with the Network test (30 PINGs).
- **Why does latency grow with clients in M3?** All messages are sent in one burst, so they queue in the single-threaded event loop. Throughput stays around 4,000 msg/s.
- **Why is the CTP p95 lower than its average?** One 70 ms outlier (a GC pause) pulls the mean up; percentiles ignore it.
- **What does durability cost?** About 0.6 ms per message for the SQLite file write versus in-memory.
