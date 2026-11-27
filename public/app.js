/**
 * public/app.js — Browser UI. All networking is delegated to ChatClient
 * (shared/chatClient.js); this file only renders state and forwards user input.
 *
 * The browser imports the SAME codec modules as the server (/shared/*.js),
 * so both ends agree byte-for-byte on the protocol.
 */
import { ChatClient, webSocketTransport, conversationKey } from '/shared/chatClient.js';
import * as jsonCodec from '/shared/jsonCodec.js';
import * as ctpCodec from '/shared/ctpCodec.js';

const $ = (id) => document.getElementById(id);
const PROTOCOLS = {
  json: { codec: jsonCodec, subprotocol: 'json.v1', label: 'JSON' },
  ctp: { codec: ctpCodec, subprotocol: 'ctp.v1', label: 'CTP' },
};

// localStorage can throw (private mode); fall back to memory.
const storage = (() => {
  try {
    localStorage.setItem('__t', '1');
    localStorage.removeItem('__t');
    return {
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
      remove: (k) => localStorage.removeItem(k),
    };
  } catch {
    const m = new Map();
    return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
  }
})();

// ---------------------------------------------------------------- state
let protoKey = storage.get('proto') ?? 'json';
let client = null;
let active = null; // key of the open conversation: username or groupId
const unread = new Map(); // conversation key -> count
let renderQueued = false;
let historyLoaded = false; // the first SYNC after page load replays old history: do not count it as unread

// ---------------------------------------------------------------- client setup
function createClient() {
  client?.destroy();
  historyLoaded = false;
  const { codec, subprotocol } = PROTOCOLS[protoKey];
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  client = new ChatClient({
    transport: webSocketTransport(`${scheme}://${location.host}/ws`, codec, subprotocol),
    storage,
  });

  client.on('status', (s) => {
    renderStatus(s);
    queueRender(); // the conversation header depends on the connection status too
  });
  client.on('authRequired', (reason) => {
    showLogin();
    if (reason) $('login-error').textContent = reason;
  });
  client.on('auth', () => showApp());
  client.on('message', (msg) => {
    const key = conversationKey(msg, client.username);
    if (historyLoaded && key !== active && msg.from !== client.username) unread.set(key, (unread.get(key) ?? 0) + 1);
    if (key === active && msg.from !== client.username && document.visibilityState === 'visible') unread.delete(key);
    queueRender();
  });
  client.on('synced', () => {
    historyLoaded = true;
    queueRender();
  });
  for (const ev of ['pending', 'presence', 'group']) client.on(ev, queueRender);
  client.on('failed', (msg, reason) => {
    toastInConversation(`Not sent: ${reason}`);
    queueRender();
  });
  client.on('rtt', (ms) => ($('rtt').textContent = `${ms} ms`));
  client.on('error', (e) => console.warn('[chat]', e.message));

  if (client.token) {
    showApp(); // optimistic: RESUME will confirm or bounce us to the login screen
    client.connect();
  } else {
    showLogin();
  }
}

// Reconnect immediately when the phone comes back (Wi-Fi regained / app reopened),
// so missed messages appear without a manual refresh.
window.addEventListener('online', () => client?.reconnectNow({ force: true }));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    client?.reconnectNow();
    if (active) unread.delete(active);
    queueRender();
  }
});
window.addEventListener('pageshow', () => client?.reconnectNow());

// ---------------------------------------------------------------- login screen
function showLogin() {
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  document.querySelector(`input[name=proto][value=${protoKey}]`).checked = true;
  $('server-line').textContent = `Server: ${location.host}`;
}

for (const r of document.querySelectorAll('input[name=proto]')) {
  r.addEventListener('change', () => {
    protoKey = r.value;
    storage.set('proto', protoKey);
    createClient(); // reconnect using the newly selected protocol
  });
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const action = e.submitter?.dataset.action ?? 'login';
  const u = $('username').value.trim();
  const p = $('password').value;
  $('login-error').textContent = '';
  for (const b of e.target.querySelectorAll('button')) b.disabled = true;
  try {
    await (action === 'register' ? client.register(u, p) : client.login(u, p));
    $('password').value = '';
  } catch (err) {
    $('login-error').textContent = err.message;
  } finally {
    for (const b of e.target.querySelectorAll('button')) b.disabled = false;
  }
});

// ---------------------------------------------------------------- main screen
function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('proto-badge').textContent = PROTOCOLS[protoKey].label;
  queueRender();
}

$('logout').addEventListener('click', () => {
  client.logout();
  active = null;
  unread.clear();
  createClient();
});

$('back').addEventListener('click', () => {
  active = null;
  $('app').classList.remove('in-chat');
  queueRender();
});

$('search').addEventListener('input', queueRender);

function openChat(key) {
  active = key;
  unread.delete(key);
  $('app').classList.add('in-chat');
  $('composer').classList.remove('hidden');
  queueRender();
  setTimeout(() => $('text').focus(), 50);
}

// ---------------------------------------------------------------- composer
const textEl = $('text');
textEl.addEventListener('input', () => {
  textEl.style.height = 'auto';
  textEl.style.height = `${textEl.scrollHeight}px`;
});
textEl.addEventListener('keydown', (e) => {
  // Enter sends on a physical keyboard; Shift+Enter makes a new line.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = textEl.value.trim();
  if (!body || !active) return;
  if (client.groups.has(active)) client.send({ groupId: active, body });
  else client.send({ to: active, body });
  textEl.value = '';
  textEl.style.height = 'auto';
  textEl.focus();
});

// ---------------------------------------------------------------- new group dialog
$('new-group').addEventListener('click', () => {
  const list = $('group-members');
  list.replaceChildren();
  for (const u of [...client.users.keys()].sort()) {
    const li = document.createElement('li');
    li.innerHTML = '<label><input type="checkbox" /> <span></span></label>';
    li.querySelector('input').value = u;
    li.querySelector('span').textContent = u;
    list.append(li);
  }
  $('group-name').value = '';
  $('group-dialog').showModal();
});
$('group-dialog').addEventListener('close', () => {
  if ($('group-dialog').returnValue !== 'create') return;
  const name = $('group-name').value.trim();
  const members = [...$('group-members').querySelectorAll('input:checked')].map((i) => i.value);
  if (name) client.createGroup(name, members);
});

// ---------------------------------------------------------------- network test
$('rtt').addEventListener('click', () => $('net-dialog').showModal());
$('net-run').addEventListener('click', async () => {
  const out = $('net-result');
  const btn = $('net-run');
  if (client.status !== 'online') return (out.textContent = 'Not connected.');
  btn.disabled = true;
  out.textContent = 'Running…';
  const r = await client.measureRtt(30);
  btn.disabled = false;
  out.textContent =
    `Protocol: ${PROTOCOLS[protoKey].label} over WebSocket\n` +
    `Samples: ${r.count - r.lost}/${r.count} (lost ${r.lost})\n` +
    `RTT min ${r.min} · avg ${r.avg} · p50 ${r.p50}\n` +
    `    p95 ${r.p95} · max ${r.max}  (ms)\n` +
    `Time: ${new Date().toLocaleTimeString()}`;
});

// ---------------------------------------------------------------- rendering
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function renderStatus(status) {
  const dot = $('me-dot');
  dot.className = `dot ${status === 'online' ? 'online' : status === 'offline' ? '' : 'connecting'}`;
  $('conn-status').textContent = status;
  // The banner is shown in both panels, so a phone inside a conversation also sees it.
  const hide = status === 'online' || !client?.username;
  $('offline-banner').classList.toggle('hidden', hide);
  $('conv-banner').classList.toggle('hidden', hide || !active);
}

const COLORS = ['#2563eb', '#16a34a', '#d97706', '#db2777', '#7c3aed', '#0891b2', '#dc2626', '#4f46e5'];
function colorFor(s) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function lastMessage(key) {
  const conv = client.conversation(key);
  return conv.at(-1);
}

function render() {
  if (!client) return;
  $('me-name').textContent = client.username ?? '';
  renderStatus(client.status);
  renderChatList();
  renderConversation();
  const totalUnread = [...unread.values()].reduce((a, b) => a + b, 0);
  document.title = totalUnread ? `(${totalUnread}) LAN Chat` : 'LAN Chat';
}

function renderChatList() {
  const q = $('search').value.trim().toLowerCase();
  const list = $('chat-list');
  list.replaceChildren();

  const groups = [...client.groups.values()].map((g) => ({ key: g.groupId, title: g.name, group: g }));
  const users = [...client.users.entries()].map(([u, online]) => ({ key: u, title: u, online }));
  const byRecent = (a, b) => (lastMessage(b.key)?.sentAt ?? 0) - (lastMessage(a.key)?.sentAt ?? 0) || a.title.localeCompare(b.title);

  const section = (title, items) => {
    items = items.filter((i) => i.title.toLowerCase().includes(q)).sort(byRecent);
    if (!items.length) return;
    const h = document.createElement('li');
    h.className = 'section-title';
    h.textContent = title;
    list.append(h);
    for (const item of items) list.append(chatRow(item));
  };
  section('Groups', groups);
  section('People', users);
  if (!list.children.length) {
    const li = document.createElement('li');
    li.className = 'section-title';
    li.textContent = q ? 'No matches' : 'No other users yet - ask a teammate to register';
    list.append(li);
  }
}

function chatRow({ key, title, online, group }) {
  const li = document.createElement('li');
  li.className = key === active ? 'active' : '';
  li.onclick = () => openChat(key);

  const av = document.createElement('div');
  av.className = 'avatar';
  av.style.background = colorFor(key);
  av.textContent = group ? '#' : title[0].toUpperCase();
  if (!group) {
    const d = document.createElement('span');
    d.className = `dot ${online ? 'online' : ''}`;
    av.append(d);
  }

  const meta = document.createElement('div');
  meta.className = 'chat-meta';
  const top = document.createElement('div');
  top.className = 'top';
  const name = document.createElement('strong');
  name.textContent = title;
  top.append(name);
  const n = unread.get(key);
  if (n) {
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = n;
    top.append(b);
  }
  const prev = document.createElement('div');
  prev.className = 'preview';
  const last = lastMessage(key);
  prev.textContent = last
    ? `${last.from === client.username ? 'You: ' : group ? `${last.from}: ` : ''}${last.body}`
    : group
      ? `${group.members.length} members`
      : online
        ? 'online'
        : 'offline';
  meta.append(top, prev);
  li.append(av, meta);
  return li;
}

function renderConversation() {
  const box = $('messages');
  if (!active) {
    $('peer-name').textContent = 'Select a chat';
    $('peer-sub').textContent = '';
    $('composer').classList.add('hidden');
    box.innerHTML = '<div class="empty muted">Pick someone to start chatting.</div>';
    return;
  }
  const group = client.groups.get(active);
  $('peer-name').textContent = group ? group.name : active;
  // While WE are disconnected, the peer's presence is unknown, so do not show a stale "online".
  $('peer-sub').textContent = group
    ? group.members.join(', ')
    : client.status !== 'online'
      ? 'waiting for connection…'
      : client.users.get(active)
        ? 'online'
        : 'offline';

  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  const conv = client.conversation(active);
  if (!conv.length) box.innerHTML = '<div class="empty muted">No messages yet. Say hi 👋</div>';
  for (const m of conv) box.append(bubble(m, !!group));
  if (atBottom || conv.at(-1)?.from === client.username) box.scrollTop = box.scrollHeight;
}

function bubble(m, isGroup) {
  const mine = m.from === client.username;
  const div = document.createElement('div');
  div.className = `bubble ${mine ? 'mine' : ''} ${m.status}`;
  if (isGroup && !mine) {
    const s = document.createElement('div');
    s.className = 'sender';
    s.textContent = m.from;
    div.append(s);
  }
  const body = document.createElement('div');
  body.textContent = m.body;
  const meta = document.createElement('div');
  meta.className = 'meta';
  const tick = m.status === 'pending' ? ' ⏱' : m.status === 'failed' ? ' ⚠' : mine ? ' ✓' : '';
  meta.textContent = `${fmtTime(m.ts ?? m.sentAt)}${tick}`;
  // Tap/hover a message to see its seq and how long the server took to ACK it.
  div.title = m.seq ? `seq #${m.seq}${m.ackRttMs != null ? ` · ACK in ${m.ackRttMs.toFixed(1)} ms` : ''}` : 'waiting for ACK';
  div.append(body, meta);
  return div;
}

function toastInConversation(text) {
  const t = document.createElement('div');
  t.className = 'empty muted small';
  t.textContent = text;
  $('messages').append(t);
}

createClient();
