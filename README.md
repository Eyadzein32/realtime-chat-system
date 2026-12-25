# LAN Chat

Real-time messaging for phones and laptops on the same Wi-Fi, with no internet needed. One laptop runs the server, and everyone else joins from a browser or a terminal.

![Live server dashboard with connections, traffic and reliability counters](docs/dashboard.jpg)

| Direct messages | Groups | Network test |
| --- | --- | --- |
| ![A direct chat on a phone](docs/phone-conversation.jpg) | ![A group chat in dark mode](docs/phone-dark-group.jpg) | ![Round-trip time test on a phone](docs/phone-network-test.jpg) |

- **No lost messages:** anything sent while offline is delivered after reconnecting, and duplicates are dropped.
- **Two protocols that talk to each other:** JSON, and CTP, a text protocol we designed.
- **Two transports:** WebSocket for browsers and raw TCP for the terminal client.
- **Groups, accounts and saved history,** stored in SQLite.
- **A live dashboard** for connections, traffic and latency.

## Run it

You need [Node.js](https://nodejs.org) 22.13 or later. The only dependency is `ws`.

```bash
npm install
npm start          # prints the address to open on your phones
npm run cli        # terminal client over raw TCP; finds the server by itself
npm test           # 15 tests: codecs, delivery, duplicates, reconnecting, groups
npm run bench      # performance tests; add -- --host <ip> to test over Wi-Fi
```

The dashboard is at `http://localhost:3000/dashboard`. If phones can't connect, the Wi-Fi may be blocking device-to-device traffic, which is common on campus networks. A phone hotspot works.

The rest of this page explains how it works.

## 1. Architecture

```
Phone browser ─ WebSocket :3000 ─► wsTransport ──┐
CLI / bench   ─ raw TCP   :4000 ─► tcpTransport ─┼─► chatService ─► database (SQLite)
CLI           ─ UDP bcast :41234 ► discovery     │   sessionManager (online users, heartbeat)
shared/: schema + JSON codec + CTP codec + ChatClient    metrics ─► GET /api/metrics ─► /dashboard
```

- **Layered like the Internet stack:** transports move bytes; codecs turn bytes ↔ frames; `chatService` sees only frame objects.
- **One source of truth:** `shared/schema.js` defines every frame type and field; both protocols validate against it.

## 2. Network & link layer

- Laptop and phones get IPv4 addresses in the same subnet from the router's **DHCP** server; the server binds `0.0.0.0` (all interfaces) and prints its LAN address(es) (`network/lan.js`). Phones must use the LAN IP, not `127.0.0.1` (loopback).
- **Discovery:** the CLI broadcasts `CTP-DISCOVER` over **UDP** to `255.255.255.255:41234`. The server replies by unicast with `CTP-HERE http=3000 tcp=4000`, like DHCP DISCOVER/OFFER. Broadcasts stay inside the subnet (routers don't forward them).
- All devices share one LAN, so traffic goes host → AP/switch → host, with **ARP** resolving IP → MAC. No **NAT** is crossed, so phones can open connections to the laptop directly.

## 3. Transport layer

- **TCP everywhere:** chat needs reliable, in-order delivery, so we use TCP, not UDP. UDP is used only for one-shot discovery.
- **Two socket types:** (1) **WebSocket** for browsers (they cannot open raw TCP); it starts as HTTP `GET` + `Upgrade: websocket` → `101`, then the same TCP connection carries messages both ways, so the **server can push**. (2) **Raw TCP sockets** (`net`) for the CLI and the benchmark: a listening socket plus one connection socket per client.
- **Concurrency:** Node's event loop serves all sockets on one thread. DB calls are synchronous, so requests never interleave.
- **Framing over a byte stream:** TCP does not keep message boundaries. CTP carries `Content-Length`, and `CtpStreamParser` rebuilds frames from fragmented or coalesced chunks (unit-tested with 1-byte chunks).
- `setNoDelay(true)` disables Nagle's algorithm so small chat frames are not delayed.
- **Reliability**, implemented in `chatService.js` and `shared/chatClient.js`:
  - **Sequence numbers:** each stored message gets a global, increasing `seq` (SQLite row id).
  - **ACK + retransmit (no loss):** the sender keeps the message in an *outbox* (persisted in `localStorage`) until `ACK{clientMsgId,seq}` arrives. It resends after a 4 s timeout and after every reconnect.
  - **Duplicate suppression (no duplication):** `UNIQUE(sender, clientMsgId)`. A retransmission is re-ACKed with the original `seq` and **not** forwarded again. Receivers also drop any `seq` they have already seen.
  - **Store-then-forward:** a message is written to the DB before it is pushed, so offline users never miss it.
  - **Instant sync on reconnect:** the client sends `SYNC{lastSeq}` (a cumulative ACK) and the server replays everything newer. The connection is registered *before* the replay query, so no gap is possible. The browser reconnects immediately on the `online` / `visibilitychange` events. A Wi-Fi change may bring a new DHCP IP, so the client always opens a fresh TCP connection.
- **Graceful failure:** every socket has its own `error`/`close` handlers. A dead phone only removes its own session and sends `PRESENCE offline` to the others. Half-open connections (phone left the Wi-Fi without a FIN) are caught by an app-level **heartbeat**: the server sends `PING` every 5 s and closes the socket if no `PONG` arrives within 15 s. Malformed frames get an `ERROR`, not a crash.

## 4. Application layer: two protocols, same frames

| | **Protocol 1: JSON frames** (`shared/jsonCodec.js`) | **Protocol 2: CTP, custom** (`shared/ctpCodec.js`) |
|---|---|---|
| Syntax | one JSON object per WebSocket message: `{"v":1,"type":"SEND","to":"bob",...}` | HTTP/SMTP-style text: start line, `Header: value` lines, CRLF, blank line, body |
| Framing | provided by WebSocket | own `Content-Length` (in UTF-8 bytes), so it works over raw TCP too |
| Runs over | WebSocket | WebSocket **and** raw TCP |
| Strengths | native `JSON.parse`, self-describing | human-readable, streamable, no escaping in the body |

```
CTP/1 SEND\r\n  Client-Msg-Id: lq3k-1a2b\r\n  To: bob\r\n  Sent-At: 1763730000000\r\n  Content-Length: 5\r\n  \r\n  hello
```

- **Negotiation:** the client asks for `Sec-WebSocket-Protocol: json.v1` or `ctp.v1` (picked on the login screen), and the server picks the codec per connection. Clients on different protocols chat together because the server re-encodes each frame per recipient.
- **Frame types:** `REGISTER/LOGIN/RESUME → AUTH_OK`, `SYNC → MSG* + SYNC_DONE`, `SEND → ACK` (+ `MSG` to recipients), `CREATE_GROUP → GROUP`, `PRESENCE`, `PING/PONG`, `ERROR{code,reason,ref}`.
- **Validation and encapsulation:** typed fields (str/int/bool/list/body), no CR/LF in headers, size limits (64 KB frame, 4000-char body). Error codes mirror HTTP: 400, 401, 403, 404, 409, 413.
- **Metrics** (`/dashboard`, refreshed every second): active connections per protocol, online users, messages/s, bytes/s in and out (60 s graphs), per-connection RTT and traffic, server processing time, and counters for duplicates suppressed, SYNC replays, malformed frames and heartbeat timeouts.

## 5. Additional features

1. **User registration and persistent storage:** SQLite tables `users`, `sessions`, `messages`, `groups_`, `group_members`. Passwords are stored as a salted **scrypt** hash. Login returns a random 256-bit token, so a phone reconnects silently with `RESUME`. Full history is loaded on any device (`SYNC{lastSeq:0}`) and survives server restarts.
2. **Group chat:** create a group with members. A message is stored once with `group_id` and fanned out to every member's online devices (and SYNCed to offline ones). Only members can post (403 otherwise).

## 6. Performance evaluation

**Method:** `bench/benchmark.js` drives real `ChatClient`s; sender and receiver share one clock, so one-way latency is exact. E2E latency = `send()` on A → message event on B. The numbers below are loopback (laptop only) and isolate software cost. Wi-Fi numbers come from the phone **Network test** (tap the RTT in the header: 30 PINGs) and from `npm run bench -- --host <ip>` run on a second laptop.

**Protocol comparison** (500 sequential msgs, then 2000 pipelined; 25-char body)

| Protocol | E2E avg (ms) | p95 | Throughput (msg/s) | SEND / MSG frame size |
|---|---|---|---|---|
| JSON / WebSocket | 0.81 | 1.37 | 3754 | 132 B / 179 B |
| CTP / WebSocket | 0.77* | 0.72 | 4398 | 134 B / 179 B |
| CTP / raw TCP | 0.54 | 0.82 | 3576 | 134 B / 179 B |

- \*One 70 ms outlier (a GC pause) lifts the CTP average above its p95. Both syntaxes produce about the same number of bytes: CTP saves the JSON quotes but pays for `Content-Length` and header names. Raw TCP has the lowest latency because it skips WebSocket framing and masking.

**Scalability** (N clients in a ring, each sends 20 msgs in one burst; 0 lost, 0 duplicated at every N)

| Clients | 2 | 10 | 25 | 50 | 100 |
|---|---|---|---|---|---|
| Messages | 40 | 200 | 500 | 1000 | 2000 |
| Avg E2E latency (ms) | 12.4 | 34.4 | 117.3 | 226.3 | 823.3 |
| Throughput (msg/s) | 2863 | 5402 | 4002 | 4249 | 2365 |

- Throughput stays around 4,000 msg/s. Latency grows with burst size because messages queue in the single-threaded event loop. At 100 clients, the benchmark's own 100 clients share the same CPU.

**Additional-feature comparisons**

| Group size (msg to all) | 2 | 5 | 10 | 25 | 50 |
|---|---|---|---|---|---|
| Time until last member has it (avg ms) | 0.64 | 0.91 | 0.89 | 1.39 | 1.73 |

| Storage | E2E avg (ms) | p95 | Server processing (ms) |
|---|---|---|---|
| SQLite file (durable) | 0.78 | 1.41 | 0.635 |
| In-memory (lost on restart) | 0.17 | 0.27 | 0.078 |

- Fan-out cost is roughly linear but small (about 0.02 ms per extra member). Durability costs about 0.6 ms per message (a disk write per message), which is acceptable for chat.

## 7. Repository

- `server/` (network, transport, core, storage, auth, metrics, http) · `shared/` (schema, codecs, client engine) · `public/` (web UI, dashboard) · `clients/` (TCP CLI) · `bench/` · `test/`. Every file starts with a comment explaining its role.

## Team

Built for CSEN 503 at the German University in Cairo, Winter 2026.

- **Eyad:** application protocols and client engine
- **Sarah:** web interface, HTTP server and performance evaluation
- **Jana:** network and transport, dashboard and terminal client
- **Roqaia:** reliability, database, groups and metrics
