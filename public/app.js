import { openRoom, newRoomSecret, randomId, newIdentity, loadIdentity, inboxOf } from './crypto.js';
import {
  $, $$, h, store, esc, timeOf, dayOf, shortTime, fmtDur, fmtSize, TTL_OPTIONS, ttlLabel, ttlShort,
  initials, hueOf, format, isBigEmoji, isEmoji, icon, hydrateIcons, EMOJI_SETS, QUICK_REACTIONS,
  toast, chime, copyText,
} from './util.js';

// ================================================================== constants
const COLORS = ['#8b5cf6', '#6366f1', '#3b82f6', '#06b6d4', '#14b8a6', '#22c55e', '#eab308', '#f97316', '#ef4444', '#ec4899'];
const ACCENTS = { violet: ['#a78bfa', '#2563eb'], ocean: ['#67e8f9', '#2563eb'], emerald: ['#6ee7b7', '#0d9488'], sunset: ['#fdba74', '#e11d48'], rose: ['#f9a8d4', '#9333ea'], mono: ['#e4e4e7', '#3f3f46'] };
const QWEN = { cid: 'qwen', name: 'Qwen', color: '#8b5cf6' };
const FIRST = ['Nova', 'Atlas', 'Echo', 'Indigo', 'Juniper', 'Onyx', 'Sage', 'Wren', 'Orion', 'Lyra', 'Kai', 'Remy'];
const MAX_FILE = 24 * 1024 * 1024;
const GROUP_GAP = 5 * 60e3;
const isMobile = () => matchMedia('(max-width: 820px)').matches;

// ================================================================== state
let profile = store.get('profile', null);       // { cid, name, color, id: { pub, priv } }
let identity = null;                             // loaded ECDH identity
let convs = store.get('rooms', []);              // [{ secret, name, kind, peer?, preview, ts, readSeq, muted, pinned, draft, joined }]
const states = new Map();                        // secret -> conversation state
const byRoom = new Map();                        // roomId -> conversation state
let active = null;
let serverInfo = { ai: false, publicUrl: null, model: '', version: '' };
let filter = 'all';
let es = null, esKey = '', reconnectTimer = null;
let inboxId = null, inboxLast = 0, inboxSeq = store.get('inboxSeq', 0);
let context = null;                              // { type: 'reply' | 'edit', m }
const settings = {
  sound: store.get('sound', true),
  enterSend: store.get('enterSend', true),
  notify: store.get('notify', true),
};
const blobCache = new Map();                     // blob id -> Promise<objectURL>

const saveConvs = () => store.set('rooms', convs.map(({ ...c }) => c));
let saveTimer;
const saveConvsSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveConvs, 400); };
const pubProfile = () => ({ cid: profile.cid, name: profile.name, color: profile.color, pub: profile.id.pub });
const me = () => profile.cid;

// ================================================================== avatars
function avatar(p, cls = '', online = false) {
  if (p?.cid === 'qwen') return h('span', { class: 'avatar ai ' + cls, title: 'Qwen', html: icon('sparkles') });
  const el = h('span', { class: 'avatar ' + cls, title: p?.name || '', style: { '--c': p?.color || '#71717a' } }, initials(p?.name));
  if (online) el.append(h('span', { class: 'presence' }));
  return el;
}
function roomAvatar(name, cls = '') {
  const hue = hueOf(name || '?');
  return h('span', { class: 'avatar room ' + cls, style: { '--h1': `hsl(${hue} 75% 62%)`, '--h2': `hsl(${(hue + 50) % 360} 70% 45%)` } }, initials(name));
}
const onlineCids = () => new Set([...states.values()].flatMap(s => s.online));
function convAvatar(conv, cls = '') {
  if (conv.kind === 'dm') return avatar(conv.peer, cls, conv.peer?.cid && onlineCids().has(conv.peer.cid));
  return roomAvatar(conv.name, cls);
}

// ================================================================== conversation state
async function ensureState(conv) {
  if (states.has(conv.secret)) return states.get(conv.secret);
  const crypto = await openRoom(conv.secret);
  const st = {
    conv, crypto, roomId: crypto.roomId,
    msgs: new Map(), order: [], members: new Map(), online: [], lastSeq: 0,
    typing: new Map(), loaded: false, ttl: 0, seen: new Map(), unread: 0,
    queue: Promise.resolve(), helloAt: 0, search: '', newWhileUp: 0,
  };
  st.members.set(me(), pubProfile());
  if (conv.kind === 'dm' && conv.peer?.cid) st.members.set(conv.peer.cid, conv.peer);
  states.set(conv.secret, st);
  byRoom.set(st.roomId, st);
  return st;
}
function dropState(st) {
  states.delete(st.conv.secret);
  byRoom.delete(st.roomId);
}

// ================================================================== live connection (one SSE stream for everything)
function connect(force = false) {
  const list = [...states.values()];
  const ids = list.map(s => s.roomId);
  const since = list.map(s => s.lastSeq);
  if (inboxId) { ids.push(inboxId); since.push(inboxLast); }
  if (!ids.length) return;
  const key = ids.join(',');
  if (!force && es && key === esKey && es.readyState !== 2) return;
  es?.close();
  esKey = key;
  setConn('warn');
  es = new EventSource(`/api/stream?cid=${encodeURIComponent(me())}&rooms=${ids.join(',')}&since=${since.join(',')}`);
  es.onmessage = e => { try { route(JSON.parse(e.data)); } catch (err) { console.error(err); } };
  es.onerror = () => {
    setConn('warn');
    es?.close(); es = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => connect(true), 2000);
  };
}
let connectTimer;
const connectSoon = () => { clearTimeout(connectTimer); connectTimer = setTimeout(() => connect(), 60); };

function setConn(state) {
  const pill = $('#connPill');
  pill.className = 'pill conn ' + state;
  pill.lastElementChild.textContent = state === 'on' ? 'Live' : 'Connecting';
}

function route(data) {
  if (data.sys === 'ready') {
    setConn('on');
    for (const st of states.values()) sayHello(st);
    return;
  }
  if (data.room === inboxId) {
    const events = data.sys === 'history' ? data.events : data.sys ? [] : [data];
    for (const ev of events) handleKnock(ev, data.sys === 'history');
    return;
  }
  const st = byRoom.get(data.room);
  if (!st) return;
  if (data.sys === 'history') {
    st.queue = st.queue.then(async () => {
      for (const ev of data.events) await handleEvent(st, ev, !st.loaded);
      const first = !st.loaded;
      st.loaded = true;
      if (first) {
        st.unread = [...st.msgs.values()].filter(m => m.kind === 'msg' && m.owner !== me() && !m.deleted && m.seq > (st.conv.readSeq || 0)).length;
        if (st === active) { renderAll(st, true); if (viewing(st)) markRead(st); }
        renderListSoon();
      }
    }).catch(console.error);
    return;
  }
  if (data.sys === 'presence') {
    const before = new Set(st.online);
    st.online = data.cids;
    if (data.cids.some(c => !before.has(c) && c !== me())) sayHello(st);
    renderListSoon();
    if (st === active) { renderHeader(); renderInfoSoon(); }
    return;
  }
  st.queue = st.queue.then(() => handleEvent(st, data, false)).catch(console.error);
}

async function handleEvent(st, ev, hist) {
  if (ev.seq) { if (ev.seq <= st.lastSeq) return; st.lastSeq = ev.seq; }
  if (ev.exp && ev.exp <= Date.now()) return;
  const evt = await st.crypto.decrypt(ev.blob);
  if (!evt || !states.has(st.conv.secret)) return;
  apply(st, evt, { ts: ev.ts, seq: ev.seq, exp: ev.exp, hist, eph: ev.eph });
}

async function handleKnock(ev, hist) {
  if (ev.seq) inboxLast = Math.max(inboxLast, ev.seq);
  if (!ev.seq || ev.seq <= inboxSeq) return;
  inboxSeq = ev.seq; store.set('inboxSeq', inboxSeq);
  const res = await identity.openKnock(ev.blob);
  const from = res?.data?.from;
  if (!res || res.data.t !== 'knock' || !from || from.pub !== res.pk) return;
  const peer = cleanPeer(from);
  let conv = convs.find(c => c.secret === res.secret);
  if (conv) { conv.peer = { ...conv.peer, ...peer }; conv.name = peer.name; saveConvs(); renderList(); return; }
  conv = { secret: res.secret, kind: 'dm', name: peer.name, peer, ts: ev.ts || Date.now(), readSeq: 0, preview: 'Started a private chat' };
  convs.push(conv); saveConvs();
  await ensureState(conv);
  connectSoon();
  renderList();
  if (!hist) {
    if (settings.sound) chime();
    toast(`${peer.name} started a private chat with you`, { action: { label: 'Open', run: () => openConv(conv.secret) }, ms: 6000 });
  }
}
const cleanPeer = p => ({ cid: typeof p.cid === 'string' ? p.cid.slice(0, 40) : undefined, name: String(p.name || 'Someone').slice(0, 24), color: /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#71717a', pub: p.pub });

// ================================================================== applying decrypted events
function cleanFile(f) {
  if (!f || typeof f !== 'object') return null;
  if (!/^[A-Za-z0-9_-]{22,40}$/.test(f.id) || typeof f.iv !== 'string') return null;
  const kind = ['image', 'audio', 'voice', 'file'].includes(f.kind) ? f.kind : 'file';
  return {
    id: f.id, iv: f.iv, kind, name: String(f.name || 'file').slice(0, 200),
    mime: /^[\w.+-]+\/[\w.+-]+$/.test(f.mime) ? f.mime : 'application/octet-stream',
    size: Number(f.size) || 0, w: Number(f.w) || 0, h: Number(f.h) || 0, dur: Number(f.dur) || 0,
    wave: Array.isArray(f.wave) ? f.wave.slice(0, 64).map(n => Math.max(0, Math.min(1, Number(n) || 0))) : null,
  };
}
function cleanPoll(p) {
  if (!p || typeof p.q !== 'string' || !Array.isArray(p.opts)) return null;
  const opts = p.opts.map(o => String(o).slice(0, 120)).filter(Boolean).slice(0, 10);
  return opts.length >= 2 ? { q: p.q.slice(0, 200), opts, multi: !!p.multi } : null;
}

function learnMember(st, from) {
  if (!from?.cid || from.cid === 'qwen' || typeof from.name !== 'string') return;
  const p = cleanPeer(from);
  if (from.cid === me()) return;
  st.members.set(from.cid, p);
  if (st.conv.kind === 'dm' && p.pub && p.pub === st.conv.peer?.pub) {
    if (st.conv.peer.name !== p.name || st.conv.peer.color !== p.color || st.conv.peer.cid !== p.cid) {
      st.conv.peer = p; st.conv.name = p.name; saveConvsSoon(); renderListSoon();
      if (st === active) renderHeader();
    }
  }
}
const nameOf = (st, cid) => cid === me() ? 'You' : cid === 'qwen' ? 'Qwen' : st.members.get(cid)?.name || 'Someone';

function addSys(st, id, ts, ico, html, hist) {
  if (st.msgs.has(id)) return;
  const item = { id, kind: 'sys', ts, ico, html };
  st.msgs.set(id, item); st.order.push(id);
  if (st === active && st.loaded) insertDom(st, item, !hist);
}

function apply(st, evt, meta = {}) {
  const ts = meta.ts || Date.now();
  const from = evt.from || {};
  evt.id ||= randomId(); // local events get their id before emit() encrypts them
  if (['msg', 'hello', 'typing', 'join', 'create'].includes(evt.t)) learnMember(st, from);
  const who = `<b>${esc(from.cid === me() ? 'You' : from.name || 'Someone')}</b>`;

  switch (evt.t) {
    case 'hello':
      if (evt.seen) setSeen(st, from.cid, evt.seen);
      if (st === active) renderInfoSoon();
      break;

    case 'typing':
      if (from.cid === me()) break;
      st.typing.set(from.cid, Date.now());
      renderTyping(st);
      setTimeout(() => renderTyping(st), 4600);
      break;

    case 'seen':
      setSeen(st, from.cid, Number(evt.seq) || 0);
      break;

    case 'create':
      addSys(st, evt.id, ts, 'sparkles', `${who} created ${st.conv.kind === 'dm' ? 'this chat' : '<b>' + esc(String(evt.name || st.conv.name).slice(0, 40)) + '</b>'}`, meta.hist);
      break;
    case 'join':
      addSys(st, evt.id, ts, 'userPlus', `${who} joined`, meta.hist);
      break;
    case 'leave':
      addSys(st, evt.id, ts, 'logout', `${who} left`, meta.hist);
      break;
    case 'rename': {
      const name = String(evt.name || '').trim().slice(0, 40);
      if (!name || st.conv.kind === 'dm') break;
      st.conv.name = name; saveConvsSoon(); renderListSoon();
      if (st === active) { renderHeader(); renderInfoSoon(); }
      addSys(st, evt.id, ts, 'edit', `${who} renamed the room to <b>${esc(name)}</b>`, meta.hist);
      break;
    }
    case 'ttl': {
      const v = TTL_OPTIONS.some(([x]) => x === evt.value) ? evt.value : 0;
      st.ttl = v;
      if (st === active) { renderHeader(); renderInfoSoon(); }
      addSys(st, evt.id, ts, 'timer', v ? `${who} set disappearing messages to <b>${ttlLabel(v)}</b>` : `${who} turned off disappearing messages`, meta.hist);
      break;
    }

    case 'msg': {
      const existing = st.msgs.get(evt.id);
      if (existing) { // echo of my own message
        if (meta.seq && !existing.seq) existing.seq = meta.seq;
        if (meta.exp) existing.exp = meta.exp;
        if (existing.status !== 'sent') { existing.status = 'sent'; if (st === active) updateReceipt(st); }
        break;
      }
      if (!from.cid) break;
      const m = {
        id: evt.id, kind: 'msg', from: from.cid === 'qwen' ? QWEN : cleanPeer(from), owner: evt.owner || from.cid,
        ts, seq: meta.seq || 0, exp: meta.exp || 0,
        text: String(evt.text || '').slice(0, 8000), reply: typeof evt.reply === 'string' ? evt.reply : null, ai: !!evt.ai,
        image: typeof evt.image === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(evt.image) ? evt.image : null,
        file: cleanFile(evt.file), poll: cleanPoll(evt.poll), votes: {},
        streaming: !!evt.streaming, reactions: {}, deleted: false, edited: false,
        private: !!meta.private, status: meta.local ? 'sending' : 'sent', localUrl: meta.localUrl || null, evt: meta.local ? evt : null,
      };
      if (meta.local && evt.file) m.file = evt.file; // keep the live reference while uploading
      st.msgs.set(m.id, m); st.order.push(m.id);
      st.typing.delete(m.from.cid); renderTyping(st);
      const mine = m.owner === me();
      if (!m.private) {
        st.conv.preview = previewOf(st, m); st.conv.ts = Math.max(st.conv.ts || 0, ts); saveConvsSoon();
        if (!mine && m.seq > (st.conv.readSeq || 0) && st.loaded) {
          if (viewing(st)) markReadSoon(st); else st.unread++;
        }
        renderListSoon();
      }
      if (st === active && st.loaded) insertDom(st, m, true);
      if (!meta.hist && !mine && st.loaded) notify(st, m);
      break;
    }

    case 'edit': {
      const m = st.msgs.get(evt.target);
      if (!m || m.kind !== 'msg' || from.cid !== m.owner) break;
      m.text = String(evt.text || '').slice(0, 8000);
      m.streaming = !evt.done;
      if (evt.edited) m.edited = true;
      redraw(st, m);
      if (evt.done && !m.private && st.order[st.order.length - 1] === m.id) { st.conv.preview = previewOf(st, m); saveConvsSoon(); renderListSoon(); }
      break;
    }

    case 'del': {
      const m = st.msgs.get(evt.target);
      if (!m || m.kind !== 'msg' || from.cid !== m.owner) break;
      Object.assign(m, { deleted: true, text: '', image: null, file: null, poll: null, reactions: {} });
      redraw(st, m);
      break;
    }

    case 'react': {
      const m = st.msgs.get(evt.target);
      if (!m || m.kind !== 'msg' || !isEmoji(evt.emoji) || !from.cid) break;
      const set = new Set(m.reactions[evt.emoji] || []);
      evt.on ? set.add(from.cid) : set.delete(from.cid);
      m.reactions[evt.emoji] = [...set];
      redraw(st, m);
      if (!meta.hist && evt.on && m.owner === me() && from.cid !== me() && document.hidden && !st.conv.muted && settings.sound) chime();
      break;
    }

    case 'vote': {
      const m = st.msgs.get(evt.target);
      const opt = Number(evt.opt);
      if (!m?.poll || !(opt >= 0 && opt < m.poll.opts.length) || !from.cid) break;
      if (!m.poll.multi && evt.on) for (const k in m.votes) m.votes[k] = m.votes[k].filter(c => c !== from.cid);
      const set = new Set(m.votes[opt] || []);
      evt.on ? set.add(from.cid) : set.delete(from.cid);
      m.votes[opt] = [...set];
      redraw(st, m);
      break;
    }
  }
}

function previewOf(st, m) {
  const who = m.owner === me() && !m.ai ? 'You: ' : st.conv.kind === 'dm' && !m.ai ? '' : `${m.from.name}: `;
  let body = m.deleted ? 'Unsent a message' : m.poll ? '📊 ' + m.poll.q : m.file ? ({ image: '📷 Photo', voice: '🎤 Voice message', audio: '🎵 ' + m.file.name, file: '📎 ' + m.file.name }[m.file.kind]) : m.image ? '📷 Photo' : m.text;
  if (m.file && m.text) body = m.text;
  body = String(body || '…').replace(/```/g, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/(^|\s)[*_]([^*_]+)[*_]/g, '$1$2').replace(/~~([^~]+)~~/g, '$1').replace(/`([^`]+)`/g, '$1');
  return (who + body).replace(/\s+/g, ' ').slice(0, 90);
}

// ================================================================== sending
async function emit(st, evt, { eph = false, kill, refs } = {}) {
  evt.id ||= randomId();
  const blob = await st.crypto.encrypt(evt);
  const ttl = !eph && st.ttl && evt.t !== 'ttl' ? st.ttl : 0;
  const res = await fetch('/api/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: st.roomId, id: evt.id, blob, eph, kill, ttl, refs }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || 'send failed');
  return out;
}

function sayHello(st, force) {
  if (!force && Date.now() - st.helloAt < 3000) return;
  st.helloAt = Date.now();
  emit(st, { t: 'hello', from: pubProfile(), seen: st.conv.readSeq || 0 }, { eph: true }).catch(() => { });
}

async function sendMessage(st, { text = '', file = null, poll = null, localUrl = null, refs } = {}) {
  text = text.trim();
  if (!text && !file && !poll) return null;
  const evt = { t: 'msg', id: randomId(), from: pubProfile(), text, reply: context?.type === 'reply' ? context.m.id : null };
  if (file) evt.file = file;
  if (poll) evt.poll = poll;
  apply(st, evt, { local: true, localUrl });
  const m = st.msgs.get(evt.id);
  if (context?.type === 'reply') setContext(null);
  scrollToBottom();
  if (settings.sound) chime('send');
  if (file && file.id === 'pending') return m; // caller finishes the upload, then calls deliver()
  await deliver(st, m, refs);
  if (/@qwen\b/i.test(text)) askQwen(st, evt.id);
  if (settings.notify && window.Notification?.permission === 'default') Notification.requestPermission().catch(() => { });
  return m;
}
async function deliver(st, m, refs) {
  m.status = 'sending'; if (st === active) updateReceipt(st);
  try {
    const out = await emit(st, m.evt, { refs: refs || (m.file?.id && m.file.id !== 'pending' ? [m.file.id] : undefined) });
    if (out.seq && !m.seq) m.seq = out.seq;
    m.status = 'sent';
    if (st.ttl) m.exp = (out.ts || Date.now()) + st.ttl;
  } catch (e) {
    m.status = 'failed';
    toast('Message not sent: ' + e.message, { kind: 'error' });
  }
  if (st === active) { updateReceipt(st); redraw(st, m); }
}

let typingAt = 0;
function sendTyping() {
  if (!active || Date.now() - typingAt < 2500) return;
  typingAt = Date.now();
  emit(active, { t: 'typing', from: pubProfile() }, { eph: true }).catch(() => { });
}

function react(st, m, emoji) {
  if (!isEmoji(emoji)) return;
  const evt = { t: 'react', target: m.id, emoji, on: !(m.reactions[emoji] || []).includes(me()), from: { cid: me() } };
  apply(st, evt);
  emit(st, evt).catch(e => toast(e.message, { kind: 'error' }));
  const recent = store.get('recentEmoji', []).filter(e => e !== emoji); recent.unshift(emoji); store.set('recentEmoji', recent.slice(0, 16));
}
function vote(st, m, opt) {
  const on = !(m.votes[opt] || []).includes(me());
  const evt = { t: 'vote', target: m.id, opt, on, from: { cid: me() } };
  apply(st, evt);
  emit(st, evt).catch(e => toast(e.message, { kind: 'error' }));
}
function unsend(st, m) {
  const evt = { t: 'del', target: m.id, from: { cid: me() } };
  apply(st, evt);
  emit(st, evt, { kill: m.id }).catch(e => toast(e.message, { kind: 'error' }));
}
function editMessage(st, m, text) {
  text = text.trim();
  if (!text || text === m.text) return;
  const evt = { t: 'edit', target: m.id, text, done: true, edited: true, from: { cid: me() } };
  apply(st, evt);
  emit(st, evt).catch(e => toast(e.message, { kind: 'error' }));
}

// ================================================================== read receipts
const viewing = st => st === active && !document.hidden && (!isMobile() || $('#app').classList.contains('view-chat'));
function setSeen(st, cid, seq) {
  if (!cid || cid === me() || !seq) return;
  if ((st.seen.get(cid) || 0) >= seq) return;
  st.seen.set(cid, seq);
  if (st === active) updateReceipt(st);
}
let readTimer;
function markReadSoon(st) { clearTimeout(readTimer); readTimer = setTimeout(() => markRead(st), 250); }
let seenSentAt = 0, seenTimer;
function markRead(st) {
  if (!st) return;
  const changed = st.lastSeq > (st.conv.readSeq || 0);
  if (changed) { st.conv.readSeq = st.lastSeq; saveConvsSoon(); }
  if (st.unread) { st.unread = 0; renderListSoon(); }
  if (!changed) return;
  clearTimeout(seenTimer);
  const go = () => { seenSentAt = Date.now(); emit(st, { t: 'seen', seq: st.conv.readSeq, from: { cid: me() } }, { eph: true }).catch(() => { }); };
  Date.now() - seenSentAt > 1200 ? go() : (seenTimer = setTimeout(go, 1200));
}

// ================================================================== Qwen (local Ollama on the host)
async function streamAI(messages, onToken) {
  const res = await fetch('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Assistant unavailable');
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buf = '', full = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) if (line.trim()) { full += JSON.parse(line).token || ''; onToken(full); }
  }
  return full.trim();
}
function chatContext(st, limit) {
  return st.order.slice(-limit).map(id => st.msgs.get(id))
    .filter(m => m.kind === 'msg' && !m.deleted && !m.private && (m.text || m.file || m.image || m.poll))
    .map(m => m.ai
      ? { role: 'assistant', content: m.text }
      : { role: 'user', content: `${m.from.name}: ${m.text || (m.poll ? `[poll] ${m.poll.q} (${m.poll.opts.join(' / ')})` : m.file ? `[sent ${m.file.kind}: ${m.file.name}]` : '[sent a photo]')}` });
}
async function askQwen(st, triggerId) {
  if (!serverInfo.ai) { toast('Qwen is offline. Start Ollama on the host computer.', { kind: 'error' }); return; }
  const id = randomId();
  const base = { t: 'msg', id, from: QWEN, owner: me(), ai: true, text: '', reply: triggerId, streaming: true };
  const edit = (text, done) => ({ t: 'edit', target: id, text, done, from: { cid: me() } });
  apply(st, base);
  emit(st, base).catch(() => { });
  const names = [...new Set([...st.members.values()].map(p => p.name))].join(', ');
  const system = `You are Qwen, a friendly, witty assistant inside the ${st.conv.kind === 'dm' ? 'private chat' : `group chat "${st.conv.name}"`} with ${names}. ` +
    'Messages are formatted "Name: text". Reply like a person texting: concise (1-4 sentences unless asked for more), helpful, occasionally playful. ' +
    'You may use **bold**, *italic*, `code` and ```code blocks```. Answer the most recent message that mentions @qwen. Never prefix your reply with your name.';
  let last = 0;
  try {
    const text = await streamAI([{ role: 'system', content: system }, ...chatContext(st, 30)], partial => {
      if (Date.now() - last > 400) { last = Date.now(); const e = edit(partial, false); apply(st, e); emit(st, e, { eph: true }).catch(() => { }); }
    });
    const e = edit(text.replace(/^Qwen:\s*/i, '') || '…', true);
    apply(st, e); await emit(st, e);
  } catch (err) {
    const e = edit('⚠ ' + err.message, true);
    apply(st, e); emit(st, e).catch(() => { });
  }
}
async function rewriteDraft(tone) {
  const input = $('#input');
  const draft = input.value.trim();
  if (!draft) return toast('Write a draft first, then pick a style.');
  const how = { funnier: 'funnier and more playful', nicer: 'warmer and kinder', shorter: 'much more concise', dramatic: 'theatrical and over-the-top dramatic', fix: 'grammatically correct while keeping the same tone', formal: 'polished and professional' }[tone];
  input.disabled = true; $('#aiTools').classList.add('busy');
  try {
    const out = await streamAI([
      { role: 'system', content: `Rewrite the user's chat message to be ${how}. Reply with ONLY the rewritten message: no quotes, no explanation.` },
      { role: 'user', content: draft },
    ], partial => { input.value = partial; autoGrow(); });
    input.value = out.replace(/^"|"$/g, '');
  } catch (e) { input.value = draft; toast(e.message, { kind: 'error' }); }
  input.disabled = false; $('#aiTools').classList.remove('busy'); autoGrow(); input.focus();
}
async function catchUp(st) {
  if (!serverInfo.ai) return toast('Qwen is offline on the host computer.', { kind: 'error' });
  const ctx = chatContext(st, 80).filter(m => m.role === 'user');
  if (ctx.length < 2) return toast('Not enough conversation to summarise yet.');
  const id = randomId();
  apply(st, { t: 'msg', id, from: QWEN, owner: me(), ai: true, text: '', streaming: true }, { private: true });
  const set = (text, done) => apply(st, { t: 'edit', target: id, text, done, from: { cid: me() } });
  try {
    const text = await streamAI([
      { role: 'system', content: 'Summarise this chat in 3-6 short bullet points starting with "- ". Mention who said what. Be accurate and neutral.' },
      { role: 'user', content: ctx.map(m => m.content).join('\n') },
    ], p => set(p, false));
    set('**Catch-up (only you can see this)**\n' + text, true);
  } catch (e) { set('⚠ ' + e.message, true); }
  scrollToBottom();
}

// ================================================================== attachments
function blobUrl(st, file, localUrl) {
  if (localUrl) return Promise.resolve(localUrl);
  if (!file?.id || file.id === 'pending') return Promise.reject(new Error('pending'));
  if (!blobCache.has(file.id)) {
    blobCache.set(file.id, (async () => {
      const res = await fetch('/api/blob/' + file.id);
      if (!res.ok) throw new Error(res.status === 404 ? 'File expired' : 'Download failed');
      const pt = await st.crypto.decryptBytes(file.iv, await res.arrayBuffer());
      return URL.createObjectURL(new Blob([pt], { type: file.mime }));
    })());
    blobCache.get(file.id).catch(() => blobCache.delete(file.id));
  }
  return blobCache.get(file.id);
}
async function uploadBytes(st, bytes) {
  const { iv, data } = await st.crypto.encryptBytes(bytes);
  const res = await fetch('/api/blob', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error === 'too large' ? 'File is too large' : out.error || 'Upload failed');
  return { id: out.id, iv };
}
function imageInfo(src) {
  return new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src; });
}
async function shrinkImage(file, max = 1920) {
  const url = URL.createObjectURL(file);
  try {
    const img = await imageInfo(url);
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale), hgt = Math.round(img.naturalHeight * scale);
    if (file.type === 'image/gif' || (scale === 1 && file.size < 900e3)) return { blob: file, w: img.naturalWidth, h: img.naturalHeight };
    const c = document.createElement('canvas'); c.width = w; c.height = hgt;
    c.getContext('2d').drawImage(img, 0, 0, w, hgt);
    const blob = await new Promise(r => c.toBlob(r, 'image/webp', 0.86));
    return { blob: blob || file, w, h: hgt };
  } finally { URL.revokeObjectURL(url); }
}
async function sendFiles(st, files, caption = '') {
  for (const f of files) {
    if (f.size > MAX_FILE) { toast(`${f.name} is larger than 24 MB`, { kind: 'error' }); continue; }
    try {
      let blob = f, meta = { kind: 'file', name: f.name || 'file', mime: f.type || 'application/octet-stream', size: f.size };
      if (f.type.startsWith('image/') && f.type !== 'image/svg+xml') {
        const s = await shrinkImage(f);
        blob = s.blob; meta = { ...meta, kind: 'image', mime: blob.type || f.type, size: blob.size, w: s.w, h: s.h };
      } else if (f.type.startsWith('audio/')) meta.kind = 'audio';
      await sendBlob(st, blob, meta, caption);
      caption = '';
    } catch (e) { toast(e.message || 'Could not send file', { kind: 'error' }); }
  }
}
async function sendBlob(st, blob, meta, caption = '') {
  const file = { ...meta, id: 'pending', iv: '' };
  const localUrl = URL.createObjectURL(blob);
  const m = await sendMessage(st, { text: caption, file, localUrl });
  try {
    const up = await uploadBytes(st, await blob.arrayBuffer());
    file.id = up.id; file.iv = up.iv;
    blobCache.set(up.id, Promise.resolve(localUrl));
    await deliver(st, m, [up.id]);
  } catch (e) {
    m.status = 'failed'; m.uploadError = true;
    if (st === active) { updateReceipt(st); redraw(st, m); }
    toast(e.message, { kind: 'error' });
  }
}
async function download(st, file, localUrl) {
  try {
    const url = await blobUrl(st, file, localUrl);
    const a = h('a', { href: url, download: file.name || 'download' });
    document.body.append(a); a.click(); a.remove();
  } catch (e) { toast(e.message, { kind: 'error' }); }
}

// ------------------------------------------------------------------ voice notes
const rec = { media: null, stream: null, chunks: [], levels: [], start: 0, timer: null, ctx: null, cancelled: false };
async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast('Voice notes are not supported in this browser.', { kind: 'error' });
  try { rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { return toast('Microphone permission was denied.', { kind: 'error' }); }
  const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t)) || '';
  rec.media = new MediaRecorder(rec.stream, mime ? { mimeType: mime } : {});
  rec.chunks = []; rec.levels = []; rec.cancelled = false; rec.start = Date.now();
  rec.media.ondataavailable = e => e.data.size && rec.chunks.push(e.data);
  rec.media.onstop = finishRecording;
  rec.media.start(250);
  rec.ctx = new AudioContext();
  const analyser = rec.ctx.createAnalyser(); analyser.fftSize = 256;
  rec.ctx.createMediaStreamSource(rec.stream).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const wave = $('#recWave'); wave.innerHTML = '';
  $('#recorder').classList.remove('hidden');
  rec.timer = setInterval(() => {
    analyser.getByteTimeDomainData(data);
    let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
    const lvl = Math.min(1, peak * 2.2);
    rec.levels.push(lvl);
    wave.append(h('i', { style: { height: Math.max(3, lvl * 28) + 'px' } }));
    while (wave.children.length > 90) wave.firstChild.remove();
    const secs = (Date.now() - rec.start) / 1000;
    $('#recTime').textContent = fmtDur(secs);
    if (secs > 300) stopRecording(true);
  }, 100);
}
function stopRecording(send) {
  if (!rec.media) return;
  rec.cancelled = !send;
  clearInterval(rec.timer);
  if (rec.media.state !== 'inactive') rec.media.stop();
  rec.stream.getTracks().forEach(t => t.stop());
  rec.ctx?.close().catch(() => { });
  $('#recorder').classList.add('hidden');
}
async function finishRecording() {
  const media = rec.media; rec.media = null;
  const dur = (Date.now() - rec.start) / 1000;
  if (rec.cancelled || !active) return;
  if (dur < 0.6) return toast('Hold on a little longer to record.');
  const blob = new Blob(rec.chunks, { type: media.mimeType || 'audio/webm' });
  const n = 40, L = rec.levels, wave = [];
  for (let i = 0; i < n; i++) {
    const slice = L.slice(Math.floor(i * L.length / n), Math.floor((i + 1) * L.length / n));
    wave.push(+(slice.length ? Math.max(...slice) : 0).toFixed(2));
  }
  const peak = Math.max(...wave, 0.05);
  for (let i = 0; i < wave.length; i++) wave[i] = +(0.15 + 0.85 * wave[i] / peak).toFixed(2);
  await sendBlob(active, blob, { kind: 'voice', name: 'Voice message', mime: blob.type, size: blob.size, dur: Math.round(dur * 10) / 10, wave });
}

// ================================================================== rendering: conversation list
let listFrame;
const renderListSoon = () => { cancelAnimationFrame(listFrame); listFrame = requestAnimationFrame(renderList); };
function renderList() {
  const list = $('#convList'); list.innerHTML = '';
  const q = $('#searchInput').value.trim().toLowerCase();
  const online = onlineCids();
  let shown = convs.filter(c => (filter === 'all' || filter === c.kind || (filter === 'unread' && states.get(c.secret)?.unread)) && (!q || c.name.toLowerCase().includes(q)));
  shown.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.ts || 0) - (a.ts || 0));
  const total = [...states.values()].reduce((n, s) => n + (s.conv.muted ? 0 : s.unread), 0);
  document.title = total ? `(${total}) Veil` : 'Veil';
  $('#railUnread').classList.toggle('on', total > 0);

  if (!convs.length) {
    list.append(h('li', { class: 'empty-list', html: `${icon('message')}<div><b>No chats yet</b></div><div>Create a room or share your contact link to start talking.</div>` }));
    return;
  }
  if (!shown.length) { list.append(h('li', { class: 'empty-list', html: `${icon('search')}<div>${q ? 'No chats match your search.' : 'Nothing here yet.'}</div>` })); return; }

  let section = null;
  for (const c of shown) {
    const sec = c.pinned ? 'Pinned' : null;
    if (sec !== section && shown.some(x => x.pinned)) { section = sec; list.append(h('li', { class: 'conv-section' }, sec || 'All chats')); }
    const st = states.get(c.secret);
    const typingNames = st ? [...st.typing].filter(([, t]) => Date.now() - t < 4500).map(([cid]) => nameOf(st, cid)) : [];
    const avatarNode = c.kind === 'dm' ? avatar(c.peer, '', c.peer?.cid && online.has(c.peer.cid)) : roomAvatar(c.name);
    const preview = typingNames.length
      ? h('small', { class: 'typing' }, c.kind === 'dm' ? 'typing…' : `${typingNames[0]} is typing…`)
      : h('small', {}, c.draft ? '✎ Draft: ' + c.draft : c.preview || (c.kind === 'dm' ? 'Say hi 👋' : 'No messages yet'));
    const unread = st?.unread || 0;
    const li = h('li', {
      class: 'conv' + (active?.conv === c ? ' active' : '') + (unread ? ' unread' : ''),
      onclick: () => openConv(c.secret),
      oncontextmenu: e => { e.preventDefault(); convMenu(c, e); },
    },
      avatarNode,
      h('div', { class: 'conv-text' },
        h('div', { class: 'conv-top' }, h('b', {}, c.name), c.kind === 'dm' ? h('span', { html: icon('lock') }) : null, c.muted ? h('span', { html: icon('bellOff') }) : null),
        preview),
      h('div', { class: 'conv-meta' },
        h('time', {}, shortTime(c.ts)),
        unread ? h('span', { class: 'badge' + (c.muted ? ' muted-badge' : '') }, unread > 99 ? '99+' : unread) : c.pinned ? h('span', { class: 'muted', html: icon('pin') }) : null));
    list.append(li);
  }
}
function convMenu(c, e) {
  openMenu(e, [
    { icon: 'pin', label: c.pinned ? 'Unpin' : 'Pin to top', run: () => { c.pinned = !c.pinned; saveConvs(); renderList(); } },
    { icon: c.muted ? 'bell' : 'bellOff', label: c.muted ? 'Unmute' : 'Mute', run: () => toggleMute(c) },
    { icon: 'check', label: 'Mark as read', run: () => { const st = states.get(c.secret); if (st) markRead(st); } },
    '-',
    { icon: 'logout', label: c.kind === 'dm' ? 'Delete chat' : 'Leave room', danger: true, run: () => leaveConv(c) },
  ]);
}
function toggleMute(c) {
  c.muted = !c.muted; saveConvs(); renderList(); renderInfoSoon();
  toast(c.muted ? `Muted ${c.name}` : `Unmuted ${c.name}`);
}

// ================================================================== rendering: chat
async function openConv(secret) {
  const conv = convs.find(c => c.secret === secret);
  if (!conv) return;
  const st = await ensureState(conv);
  if (active && active !== st) active.conv.draft = $('#input').value.trim() ? $('#input').value : '';
  stopRecording(false);
  active = st;
  store.set('active', secret);
  setContext(null); closeMsgSearch();
  $('#welcome').classList.add('hidden');
  $('#chat').classList.remove('hidden');
  $('#app').classList.add('view-chat');
  $('#input').value = conv.draft || ''; conv.draft = ''; autoGrow(); syncComposer();
  $('#inviteBtn').classList.toggle('hidden', conv.kind === 'dm');
  $('#aiTools').classList.add('hidden'); $('#aiToolsBtn').classList.remove('on');
  renderHeader();
  renderAll(st, true);
  renderList();
  renderInfoSoon();
  connectSoon();
  if (st.loaded) markRead(st);
  if (conv.kind === 'room' && !conv.joined) {
    conv.joined = true; saveConvs();
    emit(st, { t: 'join', from: pubProfile() }).catch(() => { });
  }
  if (!isMobile()) $('#input').focus();
}
function closeConv() {
  if (active) active.conv.draft = $('#input').value.trim() ? $('#input').value : '';
  active = null; store.del('active');
  $('#app').classList.remove('view-chat', 'info-open');
  $('#chat').classList.add('hidden');
  $('#welcome').classList.remove('hidden');
  renderList();
}

function renderHeader() {
  const st = active; if (!st) return;
  const c = st.conv;
  $('#chatAvatar').replaceChildren(convAvatar(c));
  $('#chatTitle').textContent = c.name;
  const sub = $('#chatSub'); sub.className = '';
  const typingNames = [...st.typing].filter(([, t]) => Date.now() - t < 4500).map(([cid]) => nameOf(st, cid));
  if (typingNames.length) {
    sub.className = 'live';
    sub.textContent = c.kind === 'dm' ? 'typing…' : `${typingNames.slice(0, 2).join(', ')} ${typingNames.length > 1 ? 'are' : 'is'} typing…`;
  } else if (c.kind === 'dm') {
    const on = c.peer?.cid && st.online.includes(c.peer.cid);
    sub.innerHTML = on ? '<span class="on-dot"></span> Online' : `${icon('lock')} Private · end-to-end encrypted`;
  } else {
    const people = [...st.members.keys()].filter(k => k !== 'qwen').length;
    const on = new Set(st.online).size;
    sub.innerHTML = `${icon('lock')} ${on} online · ${people} member${people === 1 ? '' : 's'}`;
  }
  const badge = $('#ttlBadge');
  badge.classList.toggle('hidden', !st.ttl);
  badge.lastElementChild.textContent = ttlShort(st.ttl);
}

function chatIntro(st) {
  const c = st.conv;
  const box = h('div', { class: 'chat-intro' }, convAvatar(c),
    h('h3', {}, c.name),
    h('p', {}, c.kind === 'dm' ? `This is the start of your private conversation with ${c.name}.` : 'This is the beginning of the room. Invite people with a link to start talking.'),
    h('div', { class: 'e2e-note', html: `${icon('lock')}<span>${c.kind === 'dm'
      ? 'Your key was derived on this device with ECDH. Only you two can read these messages.'
      : 'Messages are end-to-end encrypted. Only people holding the invite link can read them.'} Safety code <b>${st.crypto.safety}</b></span>` }));
  if (c.kind === 'room') {
    box.append(h('div', { class: 'intro-actions' },
      h('button', { class: 'btn sm primary', onclick: () => invite(st), html: `${icon('userPlus')} Invite people` }),
      serverInfo.ai ? h('button', { class: 'btn sm', onclick: () => { $('#input').value = '@qwen '; autoGrow(); syncComposer(); $('#input').focus(); }, html: `${icon('sparkles')} Ask Qwen` }) : null));
  }
  return box;
}

function renderAll(st, toBottom = false) {
  if (st !== active) return;
  const box = $('#messages');
  const keep = !toBottom && box.scrollHeight - box.scrollTop - box.clientHeight;
  const inner = h('div', { class: 'messages-inner' });
  inner.append(chatIntro(st));
  let prev = null;
  for (const id of st.order) {
    const item = st.msgs.get(id);
    if (!item || (item.exp && item.exp <= Date.now())) continue;
    appendItem(inner, st, item, prev, false);
    prev = item;
  }
  inner.append(h('div', { id: 'typingSlot' }));
  box.replaceChildren(inner);
  updateReceipt(st);
  renderTyping(st);
  if (toBottom) { st.newWhileUp = 0; box.scrollTop = box.scrollHeight; requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); }
  else box.scrollTop = box.scrollHeight - box.clientHeight - keep;
  updateJump();
}

function lastRendered(st) {
  for (let i = st.order.length - 2; i >= 0; i--) {
    const item = st.msgs.get(st.order[i]);
    if (item && !(item.exp && item.exp <= Date.now())) return item;
  }
  return null;
}
const groups = (a, b) => a && b && a.kind === 'msg' && b.kind === 'msg' && a.from.cid === b.from.cid && !a.private && !b.private &&
  b.ts - a.ts < GROUP_GAP && dayOf(a.ts) === dayOf(b.ts);

function appendItem(inner, st, item, prev, animate) {
  const slot = inner.querySelector('#typingSlot');
  const put = el => slot ? inner.insertBefore(el, slot) : inner.append(el);
  if (!prev || dayOf(prev.ts) !== dayOf(item.ts)) put(h('div', { class: 'day' }, dayOf(item.ts)));
  if (item.kind === 'sys') { put(h('div', { class: 'sys', html: icon(item.ico) + `<span>${item.html}</span>` })); return; }
  const grouped = groups(prev, item);
  if (grouped) inner.querySelector('#' + CSS.escape('m-' + prev.id))?.classList.remove('last');
  const el = buildMessage(st, item);
  el.classList.add(grouped ? 'cont' : 'first', 'last');
  if (animate) el.classList.add('enter');
  put(el);
}

function insertDom(st, item, animate) {
  const box = $('#messages');
  const inner = box.querySelector('.messages-inner');
  if (!inner) return renderAll(st, true);
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 180;
  appendItem(inner, st, item, lastRendered(st), animate);
  updateReceipt(st);
  const mine = item.kind === 'msg' && item.owner === me() && !item.ai;
  if (nearBottom || mine) scrollToBottom();
  else if (item.kind === 'msg') { st.newWhileUp++; updateJump(); }
}

function redraw(st, m) {
  if (st !== active) return;
  const old = document.getElementById('m-' + m.id);
  if (!old) return;
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 180;
  const el = buildMessage(st, m);
  for (const c of ['first', 'cont', 'last', 'show-actions']) if (old.classList.contains(c)) el.classList.add(c);
  const receipt = old.querySelector('.receipt');
  old.replaceWith(el);
  if (receipt) updateReceipt(st);
  if (nearBottom) scrollToBottom(true);
}

function buildMessage(st, m) {
  const mine = m.owner === me() && !m.ai;
  const el = h('div', { id: 'm-' + m.id, class: 'msg' + (mine ? ' mine' : '') + (m.ai ? ' ai' : '') + (m.private ? ' local' : '') + (m.status === 'failed' ? ' failed' : '') + (m.status === 'sending' ? ' sending' : '') });
  if (st.search && m.text && m.text.toLowerCase().includes(st.search.toLowerCase())) el.classList.add('hit');
  el.append(avatar(m.from));
  const body = h('div', { class: 'msg-body' });
  const who = h('div', { class: 'who', style: { '--c': m.ai ? 'var(--accent-text)' : `color-mix(in srgb, ${m.from.color || '#888'} 70%, var(--text))` } }, h('b', {}, m.from.name));
  if (m.ai) who.append(h('span', { class: 'tag' }, 'AI'));
  if (st.conv.kind === 'room' || m.ai) body.append(who);

  const bubble = h('div', { class: 'bubble' });
  if (m.deleted) {
    bubble.classList.add('deleted'); bubble.textContent = 'This message was unsent';
  } else {
    if (m.reply) {
      const q = st.msgs.get(m.reply);
      if (q?.kind === 'msg') {
        bubble.append(h('div', { class: 'quote', onclick: e => { e.stopPropagation(); jumpTo(q.id); } },
          h('b', {}, q.owner === me() && !q.ai ? 'You' : q.from.name),
          q.deleted ? 'Unsent message' : (q.text || (q.poll ? '📊 ' + q.poll.q : q.file ? q.file.name : 'Photo')).slice(0, 120)));
      }
    }
    if (m.image) bubble.append(mediaEl(st, { kind: 'image', mime: 'image/jpeg' }, m.image));
    if (m.file) bubble.append(fileEl(st, m));
    if (m.poll) bubble.append(pollEl(st, m));
    if (m.text || m.streaming) {
      if (!m.image && !m.file && !m.reply && !m.poll && isBigEmoji(m.text)) bubble.classList.add('big-emoji');
      const span = h('span', { class: 'text', html: m.text ? format(m.text, st.search) : '<span class="thinking"><i></i><i></i><i></i></span>' });
      if (m.streaming && m.text) span.classList.add('cursor');
      bubble.append(span);
      if (m.edited) bubble.append(h('span', { class: 'edited' }, '(edited)'));
    } else if ((m.file?.kind === 'image' || m.image) && !m.reply) bubble.classList.add('media-only');
    const meta = h('span', { class: 'meta' });
    if (m.exp) meta.append(h('span', { class: 'ttl', title: 'Disappears ' + new Date(m.exp).toLocaleString(), html: icon('timer') }));
    meta.append(timeOf(m.ts));
    if (mine) meta.append(h('span', { html: icon(m.status === 'sending' ? 'clock' : m.status === 'failed' ? 'alert' : 'check') }));
    bubble.append(meta);
  }
  body.append(bubble);

  const reacts = Object.entries(m.reactions).filter(([, w]) => w.length);
  if (reacts.length) {
    const row = h('div', { class: 'reactions' });
    for (const [emoji, w] of reacts) {
      row.append(h('button', {
        class: w.includes(me()) ? 'me' : '', title: w.map(c => nameOf(st, c)).join(', '),
        onclick: e => { e.stopPropagation(); react(st, m, emoji); },
      }, emoji, w.length > 1 ? h('span', {}, w.length) : null));
    }
    body.append(row);
  }
  el.append(body);

  if (!m.deleted && !m.private && m.status !== 'sending') {
    const actions = h('div', { class: 'actions' });
    for (const emoji of QUICK_REACTIONS) actions.append(actBtn(emoji, 'React ' + emoji, () => react(st, m, emoji)));
    actions.append(actBtn(icon('smilePlus'), 'More reactions', (e) => openEmoji(e.currentTarget, em => react(st, m, em))));
    actions.append(h('span', { class: 'sep' }));
    actions.append(actBtn(icon('reply'), 'Reply', () => setContext({ type: 'reply', m })));
    if (mine && m.text && !m.file && !m.poll) actions.append(actBtn(icon('edit'), 'Edit', () => setContext({ type: 'edit', m })));
    if (m.text) actions.append(actBtn(icon('copy'), 'Copy', () => copyText(m.text).then(ok => toast(ok ? 'Copied' : 'Copy failed', { kind: ok ? 'ok' : 'error', ms: 1500 }))));
    if (m.owner === me()) actions.append(actBtn(icon('trash'), 'Unsend', () => confirmDialog({ title: 'Unsend message?', sub: 'It will be removed for everyone and wiped from the server.', ok: 'Unsend', danger: true }).then(ok => ok && unsend(st, m)), 'danger'));
    el.append(actions);
    bubble.addEventListener('click', e => {
      if (e.target.closest('a, button, .media, .voice-bars')) return;
      if (matchMedia('(hover: hover)').matches) return;
      $$('.show-actions').forEach(x => x !== el && x.classList.remove('show-actions'));
      el.classList.toggle('show-actions');
    });
    bubble.addEventListener('dblclick', e => { if (!e.target.closest('.poll, .voice')) { window.getSelection()?.removeAllRanges(); react(st, m, '❤️'); } });
  }
  if (m.status === 'failed' && mine) {
    el.addEventListener('click', e => { if (e.target.closest('.receipt')) retry(st, m); });
  }
  return el;
}
function actBtn(html, title, run, cls = '') {
  return h('button', { class: cls, title, html, onclick: e => { e.stopPropagation(); run(e); } });
}
async function retry(st, m) {
  if (m.uploadError) return toast('Upload failed. Please send the file again.', { kind: 'error' });
  await deliver(st, m);
}

function mediaEl(st, file, localUrl, m) {
  const ratio = file.w && file.h ? `${file.w} / ${file.h}` : null;
  const wrap = h('div', { class: 'media loading', style: ratio ? { 'aspect-ratio': ratio, width: Math.min(360, file.w) + 'px' } : null });
  const img = h('img', { alt: file.name || 'Photo', loading: 'lazy' });
  wrap.append(img);
  blobUrl(st, file, localUrl).then(url => {
    img.src = url;
    img.onload = () => wrap.classList.remove('loading');
    wrap.onclick = e => { e.stopPropagation(); openLightbox(url, file.name || 'photo.jpg'); };
  }).catch(err => { if (err.message !== 'pending') { wrap.classList.remove('loading'); wrap.replaceChildren(h('div', { class: 'file-card', style: { padding: '14px' }, html: `<span class="file-ico">${icon('image')}</span><span class="grow"><b>Photo unavailable</b><small>${esc(err.message)}</small></span>` })); } });
  return wrap;
}
function fileEl(st, m) {
  const f = m.file;
  if (f.kind === 'image' && f.mime.startsWith('image/')) return mediaEl(st, f, m.localUrl, m);
  if (f.kind === 'voice' || f.kind === 'audio') return voiceEl(st, m);
  return h('button', { class: 'file-card', onclick: e => { e.stopPropagation(); if (f.id !== 'pending') download(st, f, m.localUrl); } },
    h('span', { class: 'file-ico', html: icon(f.id === 'pending' ? 'upload' : 'file') }),
    h('span', { class: 'grow' }, h('b', {}, f.name), h('small', {}, f.id === 'pending' ? 'Encrypting & uploading…' : `${fmtSize(f.size)} · ${(f.name.split('.').pop() || 'file').toUpperCase().slice(0, 6)}`)),
    h('span', { html: icon('download') }));
}
function voiceEl(st, m) {
  const f = m.file;
  const n = 40;
  let wave = f.wave && f.wave.length ? f.wave : Array.from({ length: n }, (_, i) => 0.25 + 0.5 * Math.abs(Math.sin(hueOf(f.id) + i * 0.7)));
  const bars = h('div', { class: 'voice-bars' }, ...wave.map(v => h('i', { style: { height: Math.max(12, v * 100) + '%' } })));
  const time = h('time', {}, f.dur ? fmtDur(f.dur) : '0:00');
  const play = h('button', { class: 'voice-play', 'aria-label': 'Play', html: icon('play') });
  let audio = null;
  const paint = () => {
    const frac = audio && audio.duration && isFinite(audio.duration) ? audio.currentTime / audio.duration : 0;
    const on = Math.round(frac * wave.length);
    [...bars.children].forEach((b, i) => b.classList.toggle('on', i < on));
    if (audio) time.textContent = fmtDur(audio.paused && !audio.currentTime ? (f.dur || audio.duration || 0) : audio.currentTime);
  };
  const ensure = async () => {
    if (audio) return audio;
    const url = await blobUrl(st, f, m.localUrl);
    audio = new Audio(url);
    audio.ontimeupdate = paint;
    audio.onended = () => { play.innerHTML = icon('play'); audio.currentTime = 0; paint(); };
    audio.onpause = () => { play.innerHTML = icon('play'); };
    audio.onplay = () => { play.innerHTML = icon('pause'); };
    return audio;
  };
  play.onclick = async e => {
    e.stopPropagation();
    try {
      const a = await ensure();
      if (a.paused) { window.__veilAudio?.pause(); window.__veilAudio = a; a.play(); } else a.pause();
    } catch (err) { toast(err.message === 'pending' ? 'Still uploading…' : err.message, { kind: 'error' }); }
  };
  bars.onclick = async e => {
    e.stopPropagation();
    try {
      const a = await ensure();
      const r = bars.getBoundingClientRect();
      const go = () => { a.currentTime = ((e.clientX - r.left) / r.width) * a.duration; paint(); };
      a.duration && isFinite(a.duration) ? go() : a.addEventListener('loadedmetadata', go, { once: true });
    } catch { }
  };
  const wrap = h('div', { class: 'voice' }, play, bars, time);
  if (f.kind === 'audio') wrap.title = f.name;
  return wrap;
}
function pollEl(st, m) {
  const p = m.poll;
  const voters = new Set(Object.values(m.votes).flat());
  const total = voters.size;
  const box = h('div', { class: 'poll' },
    h('h4', {}, p.q),
    h('div', { class: 'poll-sub', html: `${icon('poll')} ${p.multi ? 'Pick any' : 'Pick one'} · ${total} vote${total === 1 ? '' : 's'}` }));
  p.opts.forEach((opt, i) => {
    const who = m.votes[i] || [];
    const pct = total ? Math.round(who.length / total * 100) : 0;
    const btn = h('button', { class: 'poll-opt' + (who.includes(me()) ? ' voted' : ''), title: who.map(c => nameOf(st, c)).join(', '), onclick: e => { e.stopPropagation(); vote(st, m, i); } },
      h('span', { class: 'fill', style: { width: pct + '%' } }),
      h('span', { class: 'radio' }),
      h('span', { class: 't' }, opt),
      who.length ? h('span', { class: 'poll-voters' }, ...who.slice(0, 3).map(c => avatar(st.members.get(c) || { name: nameOf(st, c), color: c === me() ? profile.color : '#71717a' }, 'xs'))) : null,
      h('span', { class: 'n' }, total ? pct + '%' : ''));
    box.append(btn);
  });
  return box;
}

function updateReceipt(st) {
  if (st !== active) return;
  $$('#messages .receipt').forEach(r => r.remove());
  let last = null;
  for (let i = st.order.length - 1; i >= 0; i--) {
    const it = st.msgs.get(st.order[i]);
    if (it?.kind === 'msg' && !it.private && !(it.exp && it.exp <= Date.now())) { last = it; break; }
  }
  if (!last || last.owner !== me() || last.ai || last.deleted) return;
  const body = document.querySelector(`#m-${CSS.escape(last.id)} .msg-body`);
  if (!body) return;
  let r;
  if (last.status === 'sending') r = h('div', { class: 'receipt', html: `${icon('clock')} Sending…` });
  else if (last.status === 'failed') r = h('div', { class: 'receipt failed', html: `${icon('alert')} Not sent · tap to retry` });
  else {
    const seers = [...st.seen].filter(([cid, seq]) => cid !== me() && last.seq && seq >= last.seq).map(([cid]) => cid);
    if (seers.length) {
      r = h('div', { class: 'receipt seen' }, h('span', { html: icon('checks') }), st.conv.kind === 'dm' ? 'Seen' : 'Seen by');
      if (st.conv.kind === 'room') for (const cid of seers.slice(0, 5)) r.append(avatar(st.members.get(cid) || { name: '?' }, 'xs'));
      if (seers.length > 5) r.append(` +${seers.length - 5}`);
    } else r = h('div', { class: 'receipt', html: `${icon('check')} Sent` });
  }
  body.append(r);
}

function renderTyping(st) {
  if (st === active) {
    const slot = $('#typingSlot');
    if (slot) {
      const now = Date.now();
      const people = [...st.typing].filter(([, t]) => now - t < 4500).map(([cid]) => st.members.get(cid) || { name: 'Someone' });
      slot.replaceChildren(...(people.length ? [h('div', { class: 'typing-row' },
        avatar(people[0], 'sm'),
        h('span', { class: 'typing-bubble' }, h('i'), h('i'), h('i')),
        st.conv.kind === 'room' ? h('small', {}, people.map(p => p.name).slice(0, 3).join(', ')) : null)] : []));
      const box = $('#messages');
      if (people.length && box.scrollHeight - box.scrollTop - box.clientHeight < 200) scrollToBottom();
    }
    renderHeader();
  }
  renderListSoon();
}

function scrollToBottom(instant) {
  const box = $('#messages');
  requestAnimationFrame(() => {
    box.scrollTo({ top: box.scrollHeight, behavior: instant ? 'instant' : 'smooth' });
    if (active) { active.newWhileUp = 0; updateJump(); }
  });
}
function updateJump() {
  const box = $('#messages');
  const far = box.scrollHeight - box.scrollTop - box.clientHeight > 320;
  $('#jumpBtn').classList.toggle('hidden', !far);
  $('#jumpCount').textContent = far && active?.newWhileUp ? active.newWhileUp : '';
}
function jumpTo(id) {
  const el = document.getElementById('m-' + id);
  if (!el) return toast('That message is no longer here.');
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}

function notify(st, m) {
  const mentioned = new RegExp(`@${profile.name.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(m.text);
  if (st.conv.muted && !mentioned) return;
  if (viewing(st)) return;
  if (settings.sound) chime();
  if (settings.notify && document.hidden && window.Notification?.permission === 'granted' && !m.streaming) {
    try {
      const n = new Notification(st.conv.kind === 'dm' ? m.from.name : `${m.from.name} · ${st.conv.name}`, { body: previewOf(st, m).replace(/^[^:]+: /, ''), icon: 'logo.svg', tag: st.conv.secret });
      n.onclick = () => { window.focus(); openConv(st.conv.secret); n.close(); };
    } catch { }
  }
}

// ================================================================== info panel
let infoFrame;
const renderInfoSoon = () => { cancelAnimationFrame(infoFrame); infoFrame = requestAnimationFrame(renderInfo); };
function toggleInfo(force) {
  const open = force ?? !$('#app').classList.contains('info-open');
  $('#app').classList.toggle('info-open', open);
  $('#infoBtn').classList.toggle('on', open);
  store.set('infoOpen', open);
  if (open) renderInfo();
}
function renderInfo() {
  const panel = $('#info');
  if (!active || !$('#app').classList.contains('info-open')) return;
  const st = active, c = st.conv;
  const online = new Set(st.online);
  const inner = h('div', { class: 'info-inner' });
  inner.append(h('div', { class: 'info-top' }, h('h3', {}, c.kind === 'dm' ? 'Contact' : 'Room details'),
    h('button', { class: 'icon-btn sm', title: 'Close', onclick: () => toggleInfo(false), html: icon('x') })));

  const peerOnline = c.kind === 'dm' && c.peer?.cid && online.has(c.peer.cid);
  inner.append(h('div', { class: 'info-hero' }, convAvatar(c),
    h('h4', {}, c.name),
    h('p', {}, c.kind === 'dm' ? (peerOnline ? 'Online now' : 'Private chat') : `Room · ${[...st.members.keys()].filter(k => k !== 'qwen').length} members · ${online.size} online`)));

  const qa = h('div', { class: 'quick-actions' });
  const qbtn = (ico, label, run, on) => h('button', { class: on ? 'on' : '', onclick: run, html: `${icon(ico)}<span>${label}</span>` });
  if (c.kind === 'room') qa.append(qbtn('userPlus', 'Invite', () => invite(st)));
  qa.append(qbtn(c.muted ? 'bellOff' : 'bell', c.muted ? 'Muted' : 'Mute', () => toggleMute(c), c.muted));
  qa.append(qbtn('search', 'Search', () => openMsgSearch()));
  qa.append(qbtn('pin', c.pinned ? 'Pinned' : 'Pin', () => { c.pinned = !c.pinned; saveConvs(); renderList(); renderInfo(); }, c.pinned));
  if (c.kind === 'dm') qa.append(qbtn('sparkles', 'Catch up', () => catchUp(st)));
  inner.append(qa);

  inner.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('span', {}, 'Safety code'), h('span', { html: icon('shield') })),
    h('div', { class: 'safety-code' }, st.crypto.safety),
    h('p', {}, c.kind === 'dm'
      ? `Compare these emoji with ${c.name} in person or on a call. If they match, nobody is in the middle.`
      : 'Everyone in the room sees the same code. If yours matches your friends\', you all hold the same key.')));

  const seg = h('div', { class: 'seg' });
  for (const [v, label] of TTL_OPTIONS) {
    seg.append(h('button', { class: st.ttl === v ? 'on' : '', onclick: () => setTtl(st, v) }, label));
  }
  inner.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('span', {}, 'Disappearing messages'), h('span', { html: icon('timer') })),
    seg, h('p', { style: { 'margin-top': '10px' } }, 'New messages are wiped from the server and from screens after this time.')));

  if (c.kind === 'room') {
    const people = [...st.members.values()].filter(p => p.cid !== 'qwen');
    people.sort((a, b) => (b.cid === me()) - (a.cid === me()) || online.has(b.cid) - online.has(a.cid) || a.name.localeCompare(b.name));
    const card = h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('span', {}, 'Members'), h('span', { class: 'count' }, `${people.length}`)));
    for (const p of people) {
      const isMe = p.cid === me();
      const on = online.has(p.cid);
      card.append(h('div', { class: 'member' }, avatar(p, '', on),
        h('div', { class: 'grow' }, h('b', {}, p.name + (isMe ? ' (you)' : '')), h('small', { class: on ? 'on' : '' }, on ? 'Online' : 'Offline')),
        !isMe && p.pub ? h('button', { class: 'icon-btn sm', title: `Message ${p.name} privately`, onclick: () => startDM(p), html: icon('message') }) : null));
    }
    if (serverInfo.ai) card.append(h('div', { class: 'member' }, avatar(QWEN), h('div', { class: 'grow' }, h('b', {}, 'Qwen'), h('small', {}, `AI · ${serverInfo.model}`))));
    inner.append(card);
  }

  const images = st.order.map(id => st.msgs.get(id)).filter(m => m?.kind === 'msg' && !m.deleted && m.file?.kind === 'image' && m.file.id !== 'pending').slice(-9).reverse();
  if (images.length) {
    const grid = h('div', { class: 'media-grid' });
    for (const m of images) {
      const img = h('img', { alt: '' });
      const b = h('button', { onclick: () => blobUrl(st, m.file).then(u => openLightbox(u, m.file.name)) }, img);
      blobUrl(st, m.file, m.localUrl).then(u => { img.src = u; }).catch(() => b.remove());
      grid.append(b);
    }
    inner.append(h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('span', {}, 'Shared media'), h('span', { class: 'count' }, images.length)), grid));
  }

  const actions = h('div', { class: 'card' });
  if (c.kind === 'room') {
    actions.append(h('button', { class: 'row-btn', onclick: () => renameRoom(st), html: `${icon('edit')}<span>Rename room<small>Everyone sees the new name</small></span>` }));
    actions.append(h('button', { class: 'row-btn', onclick: () => catchUp(st), html: `${icon('sparkles')}<span>Catch me up<small>Private AI summary of recent messages</small></span>` }));
  }
  actions.append(h('button', { class: 'row-btn danger', onclick: () => leaveConv(c), html: `${icon('logout')}<span>${c.kind === 'dm' ? 'Delete chat' : 'Leave room'}<small>Forget the key on this device</small></span>` }));
  inner.append(actions);
  panel.replaceChildren(inner);
}

function setTtl(st, v) {
  if (st.ttl === v) return;
  const evt = { t: 'ttl', value: v, from: pubProfile() };
  apply(st, evt);
  emit(st, evt).catch(e => toast(e.message, { kind: 'error' }));
}
async function renameRoom(st) {
  const name = await promptDialog({ icon: 'edit', title: 'Rename room', sub: 'The new name is shared with everyone in the room (encrypted).', value: st.conv.name, ok: 'Rename', max: 40 });
  if (!name || name === st.conv.name) return;
  const evt = { t: 'rename', name, from: pubProfile() };
  apply(st, evt);
  emit(st, evt).catch(e => toast(e.message, { kind: 'error' }));
}
async function leaveConv(c) {
  const dm = c.kind === 'dm';
  const ok = await confirmDialog({
    title: dm ? `Delete chat with ${c.name}?` : `Leave ${c.name}?`,
    sub: dm ? 'The chat is removed from this device. If they message you again it comes back.' : 'You will need the invite link to rejoin. Others will see that you left.',
    ok: dm ? 'Delete' : 'Leave', danger: true,
  });
  if (!ok) return;
  const st = states.get(c.secret);
  if (st && !dm) await emit(st, { t: 'leave', from: pubProfile() }).catch(() => { });
  convs = convs.filter(x => x.secret !== c.secret); saveConvs();
  if (st) dropState(st);
  if (active?.conv === c) closeConv();
  renderList();
  connect(true);
}

// ================================================================== composer
const input = $('#input');
function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 200) + 'px'; }
function syncComposer() { $('#composer').classList.toggle('empty', !input.value.trim() && context?.type !== 'edit'); }

function setContext(ctx) {
  const wasEdit = context?.type === 'edit';
  context = ctx;
  const bar = $('#contextBar');
  bar.classList.toggle('hidden', !ctx);
  if (!ctx) { if (wasEdit) { input.value = ''; autoGrow(); } syncComposer(); return; }
  const m = ctx.m;
  $('#contextIco').innerHTML = icon(ctx.type === 'edit' ? 'edit' : 'reply');
  $('#contextLabel').innerHTML = ctx.type === 'edit' ? 'Editing message' : `Replying to <b>${esc(m.owner === me() && !m.ai ? 'yourself' : m.from.name)}</b>`;
  $('#contextText').textContent = m.text || (m.poll ? m.poll.q : m.file ? m.file.name : 'Photo');
  if (ctx.type === 'edit') { input.value = m.text; autoGrow(); }
  syncComposer();
  input.focus();
  if (ctx.type === 'edit') input.setSelectionRange(input.value.length, input.value.length);
}

function submit() {
  if (!active) return;
  const text = input.value;
  if (context?.type === 'edit') {
    editMessage(active, context.m, text);
    setContext(null); input.value = ''; autoGrow(); syncComposer();
    return;
  }
  if (!text.trim()) { startRecording(); return; }
  input.value = ''; autoGrow(); syncComposer(); hideMentions();
  sendMessage(active, { text });
}

input.addEventListener('input', () => { autoGrow(); syncComposer(); if (input.value.trim()) sendTyping(); updateMentions(); });
input.addEventListener('keydown', e => {
  if (mentionState.open && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) { mentionKey(e); return; }
  if (e.key === 'Enter' && !e.isComposing && (settings.enterSend ? !e.shiftKey : (e.ctrlKey || e.metaKey))) {
    e.preventDefault();
    if (input.value.trim() || context?.type === 'edit') submit();
  }
  if (e.key === 'Escape') { if (context) setContext(null); }
  if (e.key === 'ArrowUp' && !input.value && active) {
    const mine = [...active.order].reverse().map(id => active.msgs.get(id)).find(m => m?.kind === 'msg' && m.owner === me() && !m.ai && !m.deleted && m.text && !m.file && !m.poll);
    if (mine) { e.preventDefault(); setContext({ type: 'edit', m: mine }); }
  }
});
input.addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length && active) { e.preventDefault(); sendFiles(active, files); }
});
$('#composer').addEventListener('submit', e => { e.preventDefault(); submit(); });
$('#contextCancel').onclick = () => setContext(null);
$('#recCancel').onclick = () => stopRecording(false);
$('#recSend').onclick = () => stopRecording(true);

$('#attachBtn').onclick = e => openMenu(e.currentTarget, [
  { icon: 'image', label: 'Photos', sub: 'Encrypted, resized to 1920px', run: () => $('#photoInput').click() },
  { icon: 'file', label: 'File', sub: 'Up to 24 MB, encrypted', run: () => $('#fileInput').click() },
  { icon: 'mic', label: 'Voice message', sub: 'Record up to 5 minutes', run: startRecording },
  { icon: 'poll', label: 'Poll', sub: 'Let everyone vote', run: pollDialog },
  serverInfo.ai ? { icon: 'sparkles', label: 'Ask Qwen', sub: 'Local AI assistant', run: () => { input.value = '@qwen ' + input.value; autoGrow(); syncComposer(); input.focus(); } } : null,
].filter(Boolean), 'up');
$('#photoInput').onchange = e => { if (active) sendFiles(active, [...e.target.files]); e.target.value = ''; };
$('#fileInput').onchange = e => { if (active) sendFiles(active, [...e.target.files]); e.target.value = ''; };
$('#emojiBtn').onclick = e => openEmoji(e.currentTarget, em => {
  const s = input.selectionStart ?? input.value.length, en = input.selectionEnd ?? s;
  input.value = input.value.slice(0, s) + em + input.value.slice(en);
  input.setSelectionRange(s + em.length, s + em.length);
  autoGrow(); syncComposer(); input.focus();
}, true);
$('#aiToolsBtn').onclick = () => {
  if (!serverInfo.ai) return toast('Qwen is offline. Start Ollama on the host computer.', { kind: 'error' });
  const open = $('#aiTools').classList.toggle('hidden') === false;
  $('#aiToolsBtn').classList.toggle('on', open);
};
$('#aiTools').addEventListener('click', e => { const tone = e.target.closest('button')?.dataset.tone; if (tone) rewriteDraft(tone); });

// drag & drop
let dragDepth = 0;
$('#chat').addEventListener('dragenter', e => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('#dropZone').classList.remove('hidden'); } });
$('#chat').addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropZone').classList.add('hidden'); } });
$('#chat').addEventListener('dragover', e => e.preventDefault());
$('#chat').addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('#dropZone').classList.add('hidden');
  if (active && e.dataTransfer.files.length) sendFiles(active, [...e.dataTransfer.files], input.value.trim() ? (() => { const t = input.value; input.value = ''; autoGrow(); syncComposer(); return t; })() : '');
});

// ------------------------------------------------------------------ @mentions
const mentionState = { open: false, items: [], index: 0, start: 0 };
function updateMentions() {
  if (!active) return hideMentions();
  const caret = input.selectionStart;
  const m = input.value.slice(0, caret).match(/(^|\s)@([\p{L}\p{N}_]*)$/u);
  if (!m) return hideMentions();
  const q = m[2].toLowerCase();
  const people = [...active.members.values()].filter(p => p.cid !== me());
  if (serverInfo.ai) people.unshift(QWEN);
  const items = people.filter(p => p.name.toLowerCase().replace(/\s+/g, '').startsWith(q)).slice(0, 6);
  if (!items.length) return hideMentions();
  Object.assign(mentionState, { open: true, items, index: 0, start: caret - m[2].length - 1 });
  drawMentions();
}
function drawMentions() {
  const pop = $('#mentionPop');
  pop.replaceChildren(...mentionState.items.map((p, i) => h('button', {
    type: 'button', class: i === mentionState.index ? 'sel' : '',
    onmousedown: e => { e.preventDefault(); pickMention(i); },
  }, avatar(p, 'sm'), h('span', {}, p.name), h('small', {}, p.cid === 'qwen' ? 'AI assistant' : '@' + p.name.replace(/\s+/g, '')))));
  pop.classList.remove('hidden');
}
function hideMentions() { mentionState.open = false; $('#mentionPop').classList.add('hidden'); }
function pickMention(i) {
  const p = mentionState.items[i];
  const tag = '@' + (p.cid === 'qwen' ? 'qwen' : p.name.replace(/\s+/g, '')) + ' ';
  const caret = input.selectionStart;
  input.value = input.value.slice(0, mentionState.start) + tag + input.value.slice(caret);
  const pos = mentionState.start + tag.length;
  input.setSelectionRange(pos, pos);
  hideMentions(); autoGrow(); syncComposer(); input.focus();
}
function mentionKey(e) {
  e.preventDefault();
  const n = mentionState.items.length;
  if (e.key === 'ArrowDown') mentionState.index = (mentionState.index + 1) % n;
  else if (e.key === 'ArrowUp') mentionState.index = (mentionState.index - 1 + n) % n;
  else if (e.key === 'Escape') return hideMentions();
  else return pickMention(mentionState.index);
  drawMentions();
}

// ================================================================== popovers
function place(pop, anchor, dir = 'down') {
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.clientX, right: anchor.clientX, top: anchor.clientY, bottom: anchor.clientY, width: 0, height: 0 };
  pop.classList.remove('hidden');
  const pw = pop.offsetWidth, ph = pop.offsetHeight, vw = innerWidth, vh = innerHeight;
  let left = Math.min(Math.max(8, r.left), vw - pw - 8);
  let top = dir === 'up' ? r.top - ph - 8 : r.bottom + 6;
  if (top < 8) top = r.bottom + 6;
  if (top + ph > vh - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = left + 'px'; pop.style.top = top + 'px';
  pop.style.setProperty('--origin', `${r.left - left + (r.width || 0) / 2}px ${top < r.top ? 'bottom' : 'top'}`);
}
function closePops() { $('#menuPop').classList.add('hidden'); $('#emojiPop').classList.add('hidden'); }
function openMenu(anchor, items, dir = 'down') {
  closePops();
  const pop = $('#menuPop');
  pop.replaceChildren(...items.map(it => it === '-' ? h('hr') : h('button', {
    class: it.danger ? 'danger' : '', role: 'menuitem',
    style: it.danger ? { color: 'var(--danger)' } : null,
    onclick: e => { e.stopPropagation(); closePops(); it.run(); },
  }, h('span', { class: 'm-ico', html: icon(it.icon), style: it.danger ? { background: 'rgba(244,63,94,.12)', color: 'var(--danger)' } : null }), h('span', {}, it.label, it.sub ? h('small', {}, it.sub) : null))));
  place(pop, anchor, dir);
}
function openEmoji(anchor, onPick, keepOpen = false) {
  closePops();
  const pop = $('#emojiPop');
  const recent = store.get('recentEmoji', []);
  const sets = recent.length ? [['Recent', recent], ...EMOJI_SETS] : EMOJI_SETS;
  const grid = h('div', { class: 'emoji-grid' });
  const tabs = h('div', { class: 'emoji-tabs' });
  const search = h('input', { class: 'emoji-search', placeholder: 'Filter by category…' });
  const pick = em => {
    const r = store.get('recentEmoji', []).filter(x => x !== em); r.unshift(em); store.set('recentEmoji', r.slice(0, 16));
    onPick(em);
    if (!keepOpen) closePops();
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    grid.replaceChildren();
    for (const [name, list] of sets) {
      if (q && !name.toLowerCase().includes(q)) continue;
      grid.append(h('h5', { id: 'emo-' + name }, name));
      for (const em of list) grid.append(h('button', { type: 'button', onclick: e => { e.stopPropagation(); pick(em); } }, em));
    }
  };
  for (const [name, list] of sets) {
    tabs.append(h('button', { type: 'button', title: name, onclick: e => { e.stopPropagation(); $$('.emoji-tabs button').forEach(b => b.classList.remove('on')); e.currentTarget.classList.add('on'); grid.querySelector('#emo-' + name)?.scrollIntoView({ block: 'start' }); } }, list[0]));
  }
  tabs.firstChild?.classList.add('on');
  search.oninput = draw;
  draw();
  pop.replaceChildren(tabs, search, grid);
  pop.onclick = e => e.stopPropagation();
  place(pop, anchor, 'up');
}
document.addEventListener('pointerdown', e => { if (!e.target.closest('#menuPop, #emojiPop')) closePops(); });

// ================================================================== dialogs
const dlg = $('#dlg');
function modal({ icon: ico, danger, title, sub, body = [], actions = [], wide, closable = true, onAction }) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; dlg.close(); resolve(v); };
    const card = h('div', { class: 'dlg-card' + (wide ? ' wide' : '') });
    if (closable) card.append(h('button', { class: 'icon-btn sm dlg-close', type: 'button', onclick: () => finish(null), html: icon('x') }));
    if (ico) card.append(h('div', { class: 'dlg-ico' + (danger ? ' danger' : ''), html: icon(ico) }));
    card.append(h('h3', {}, title));
    if (sub) card.append(h('p', { class: 'sub' }, sub));
    card.append(...[body].flat().filter(Boolean));
    if (actions.length) {
      card.append(h('div', { class: 'dlg-actions' }, ...actions.map(a => h('button', {
        type: 'button', class: `btn ${a.primary ? 'primary' : ''} ${a.danger ? 'danger solid' : ''}`,
        onclick: async () => { const keep = onAction && (await onAction(a.value)) === false; if (!keep) finish(a.value); },
      }, a.label))));
    }
    card.addEventListener('keydown', async e => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing) {
        e.preventDefault();
        const primary = actions.find(a => a.primary);
        if (primary) { const keep = onAction && (await onAction(primary.value)) === false; if (!keep) finish(primary.value); }
      }
    });
    dlg.replaceChildren(card);
    dlg.oncancel = e => { e.preventDefault(); if (closable) finish(null); };
    dlg.onclick = e => { if (e.target === dlg && closable) finish(null); };
    dlg.showModal();
    card.tabIndex = -1;
    requestAnimationFrame(() => (card.querySelector('input:not([type=file]), textarea') || card).focus({ preventScroll: true }));
  });
}
const confirmDialog = ({ title, sub, ok = 'OK', danger }) =>
  modal({ icon: danger ? 'alert' : 'info', danger, title, sub, actions: [{ label: 'Cancel', value: false }, { label: ok, value: true, primary: !danger, danger }] }).then(v => !!v);

async function promptDialog({ icon: ico, title, sub, value = '', placeholder = '', ok = 'Save', max = 60 }) {
  const field = h('input', { class: 'field', maxlength: max, placeholder });
  field.value = value;
  const v = await modal({ icon: ico, title, sub, body: [h('div', { style: { 'margin-top': '18px' } }, field)], actions: [{ label: 'Cancel', value: null }, { label: ok, value: 'ok', primary: true }] });
  return v === 'ok' ? field.value.trim().slice(0, max) : null;
}

async function profileDialog(first = false) {
  const draft = { ...(profile || { cid: randomId(), name: FIRST[Math.random() * FIRST.length | 0], color: COLORS[Math.random() * COLORS.length | 0] }) };
  const preview = h('span', { class: 'avatar xl' });
  const name = h('input', { class: 'field', maxlength: 24, placeholder: 'Your name' });
  name.value = draft.name;
  const paint = () => { preview.style.setProperty('--c', draft.color); preview.textContent = initials(name.value || draft.name); };
  name.oninput = paint;
  const sw = h('div', { class: 'swatches' });
  for (const c of COLORS) {
    sw.append(h('button', { type: 'button', class: c === draft.color ? 'sel' : '', style: { '--sw': c }, title: c, onclick: e => { draft.color = c; $$('button', sw).forEach(b => b.classList.remove('sel')); e.currentTarget.classList.add('sel'); paint(); } }));
  }
  paint();
  const body = [
    h('div', { class: 'profile-row' }, preview, h('div', { class: 'grow' }, h('label', { class: 'field-label' }, 'Display name'), name)),
    h('label', { class: 'field-label' }, 'Colour'), sw,
  ];
  if (first) body.push(h('div', { class: 'notice info', html: `${icon('key')}<span>A private key pair is generated on this device. It never leaves it, and it lets friends message you privately.</span>` }));
  const v = await modal({
    icon: first ? 'sparkles' : 'user', title: first ? 'Welcome to Veil' : 'Your profile',
    sub: first ? 'Pick a name your friends will recognise. No account, no email, no phone number.' : 'Your name is only ever sent inside encrypted messages.',
    body, closable: !first,
    actions: first ? [{ label: 'Get started', value: 'ok', primary: true }] : [{ label: 'Cancel', value: null }, { label: 'Save', value: 'ok', primary: true }],
    onAction: val => (val === 'ok' && !name.value.trim() ? (name.focus(), false) : true),
  });
  if (v !== 'ok') return false;
  draft.name = name.value.trim().slice(0, 24);
  profile = { ...profile, ...draft };
  store.set('profile', profile);
  if (identity) {
    renderMe();
    for (const st of states.values()) { st.members.set(me(), pubProfile()); sayHello(st, true); }
    if (active) renderAll(active);
  }
  return true;
}

async function newRoomDialog() {
  const v = await promptDialog({ icon: 'hash', title: 'Create a room', sub: 'A fresh 256-bit key is generated on this device. Share the invite link to let people in.', placeholder: 'e.g. Weekend plans', ok: 'Create room', max: 40 });
  if (!v) return;
  const secret = newRoomSecret();
  const conv = { secret, name: v, kind: 'room', ts: Date.now(), readSeq: 0, joined: true };
  convs.push(conv); saveConvs();
  const st = await ensureState(conv);
  connect();
  await openConv(secret);
  emit(st, { t: 'create', name: v, from: pubProfile() }).catch(() => { });
  invite(st);
}

function parseLink(text) {
  text = (text || '').trim();
  const hash = text.includes('#') ? text.slice(text.indexOf('#') + 1) : text;
  const p = new URLSearchParams(hash);
  if (p.get('k')) return { type: 'room', secret: p.get('k'), name: (p.get('n') || 'Private room').slice(0, 40) };
  if (p.get('c')) return { type: 'contact', peer: cleanPeer({ pub: p.get('c'), name: p.get('n') || 'Friend', color: '#' + (p.get('h') || ''), cid: p.get('i') || undefined }) };
  return null;
}
async function useLink(link) {
  if (!link) return toast('That link was not recognised. Paste the full link including the part after #.', { kind: 'error' });
  if (link.type === 'room') {
    try { await openRoom(link.secret); } catch { return toast('That invite link is not valid.', { kind: 'error' }); }
    let conv = convs.find(c => c.secret === link.secret);
    if (!conv) { conv = { secret: link.secret, name: link.name, kind: 'room', ts: Date.now(), readSeq: 0 }; convs.push(conv); saveConvs(); }
    await ensureState(conv); connect();
    openConv(link.secret);
  } else {
    if (link.peer.pub === identity.pub) return toast('That is your own contact link.');
    startDM(link.peer);
  }
}
async function joinDialog() {
  const field = h('input', { class: 'field', placeholder: 'https://…/#k=…  or  #c=…', spellcheck: 'false' });
  const v = await modal({ icon: 'link', title: 'Join with a link', sub: 'Paste a room invite or a friend\'s contact link.', body: [h('div', { style: { 'margin-top': '18px' } }, field)], actions: [{ label: 'Cancel', value: null }, { label: 'Join', value: 'ok', primary: true }] });
  if (v === 'ok') useLink(parseLink(field.value));
}

async function startDM(peer) {
  if (!peer?.pub) return toast('This person needs to open Veil 2 before you can message them privately.');
  let secret;
  try { secret = await identity.dmSecret(peer.pub); } catch (e) { return toast(e.message, { kind: 'error' }); }
  let conv = convs.find(c => c.secret === secret);
  if (!conv) {
    conv = { secret, kind: 'dm', name: peer.name, peer: cleanPeer(peer), ts: Date.now(), readSeq: 0, preview: 'Say hi 👋' };
    convs.push(conv); saveConvs();
    await ensureState(conv);
    connect();
    try {
      const blob = await identity.knock(peer.pub, { t: 'knock', from: pubProfile() });
      await fetch('/api/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: await inboxOf(peer.pub), id: randomId(), blob }) });
    } catch { toast('Could not reach their inbox. They will see the chat when you message them.', { kind: 'error' }); }
  }
  toggleInfo(false);
  openConv(secret);
}

const baseUrl = () => serverInfo.publicUrl || location.origin;
const isLocal = url => /\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(url);
function linkBox(link) {
  const btn = h('button', { class: 'btn sm primary', type: 'button', html: `${icon('copy')} Copy` });
  btn.onclick = async () => { const ok = await copyText(link); btn.innerHTML = `${icon(ok ? 'check' : 'alert')} ${ok ? 'Copied' : 'Failed'}`; setTimeout(() => { btn.innerHTML = `${icon('copy')} Copy`; }, 1600); };
  return h('div', { class: 'link-box' }, h('code', {}, link), btn);
}
function localNotice(base) {
  return isLocal(base)
    ? h('div', { class: 'notice', html: `${icon('globe')}<span>This link only works on <b>this computer</b>. To chat with friends anywhere, start Veil with <b>files/START ONLINE.command</b> and copy the link again.</span>` })
    : h('div', { class: 'notice info', html: `${icon('shield')}<span>The link <b>is</b> the key. Anyone holding it can read along, so send it privately.</span>` });
}
async function invite(st) {
  const link = `${baseUrl()}/#k=${st.conv.secret}&n=${encodeURIComponent(st.conv.name)}`;
  const share = navigator.share && isMobile() ? h('button', { class: 'btn', type: 'button', onclick: () => navigator.share({ title: 'Join me on Veil', text: `Join "${st.conv.name}" on Veil`, url: link }).catch(() => { }), html: `${icon('upload')} Share` }) : null;
  await modal({ icon: 'userPlus', title: `Invite to ${st.conv.name}`, sub: 'Send this link to the people you want in the room.', body: [linkBox(link), localNotice(baseUrl()), share ? h('div', { class: 'dlg-actions' }, share) : null] });
}
async function contactDialog() {
  const link = `${baseUrl()}/#c=${identity.pub}&n=${encodeURIComponent(profile.name)}&h=${profile.color.slice(1)}&i=${profile.cid}`;
  await modal({
    icon: 'userPlus', title: 'Your contact link', sub: 'Anyone who opens this link can start a private, end-to-end encrypted chat with you. It contains only your public key.',
    body: [linkBox(link),
      h('div', { class: 'card', style: { 'margin-top': '14px', 'text-align': 'center' } },
        h('div', { class: 'card-head' }, h('span', {}, 'Your identity fingerprint'), h('span', { html: icon('key') })),
        h('div', { class: 'fingerprint' }, identity.fingerprint)),
      isLocal(baseUrl()) ? localNotice(baseUrl()) : null],
  });
}
async function pollDialog() {
  if (!active) return;
  const q = h('input', { class: 'field', maxlength: 200, placeholder: 'Ask a question' });
  const list = h('div', { class: 'poll-builder' });
  const add = (val = '') => {
    if (list.children.length >= 10) return;
    const f = h('input', { class: 'field', maxlength: 120, placeholder: `Option ${list.children.length + 1}` }); f.value = val;
    const row = h('div', { class: 'opt' }, f, h('button', { class: 'icon-btn', type: 'button', title: 'Remove', onclick: () => { if (list.children.length > 2) row.remove(); }, html: icon('x') }));
    list.append(row);
    return f;
  };
  add(); add();
  let multi = false;
  const sw = h('button', { class: 'switch', type: 'button', onclick: () => { multi = !multi; sw.classList.toggle('on', multi); } });
  const v = await modal({
    icon: 'poll', title: 'Create a poll', wide: false,
    body: [h('label', { class: 'field-label' }, 'Question'), q, h('label', { class: 'field-label' }, 'Options'), list,
      h('button', { class: 'btn sm ghost', type: 'button', style: { 'margin-top': '8px' }, onclick: () => add()?.focus(), html: `${icon('plus')} Add option` }),
      h('div', { class: 'toggle-row', style: { 'margin-top': '10px' } }, h('div', { class: 'grow' }, h('b', {}, 'Allow multiple answers')), sw)],
    actions: [{ label: 'Cancel', value: null }, { label: 'Send poll', value: 'ok', primary: true }],
    onAction: val => {
      if (val !== 'ok') return true;
      const opts = $$('input', list).map(i => i.value.trim()).filter(Boolean);
      if (!q.value.trim()) { q.focus(); return false; }
      if (opts.length < 2) { toast('Add at least two options.'); return false; }
      return true;
    },
  });
  if (v !== 'ok') return;
  sendMessage(active, { poll: { q: q.value.trim(), opts: $$('input', list).map(i => i.value.trim()).filter(Boolean), multi } });
}

async function settingsDialog() {
  const theme = store.get('theme', 'system'), accent = store.get('accent', 'violet');
  const seg = h('div', { class: 'seg' });
  for (const [v, label] of [['system', 'System'], ['dark', 'Dark'], ['light', 'Light']]) {
    seg.append(h('button', { type: 'button', class: theme === v ? 'on' : '', onclick: e => { setTheme(v); $$('button', seg).forEach(b => b.classList.remove('on')); e.currentTarget.classList.add('on'); } }, label));
  }
  const sw = h('div', { class: 'swatches accent' });
  for (const [name, [c1, c2]] of Object.entries(ACCENTS)) {
    sw.append(h('button', { type: 'button', title: name, class: name === accent ? 'sel' : '', style: { '--sw': c1, '--sw2': c2 }, onclick: e => { setAccent(name); $$('button', sw).forEach(b => b.classList.remove('sel')); e.currentTarget.classList.add('sel'); } }));
  }
  const toggle = (key, label, hint, onChange) => {
    const s = h('button', { type: 'button', class: 'switch' + (settings[key] ? ' on' : ''), onclick: () => { settings[key] = !settings[key]; store.set(key, settings[key]); s.classList.toggle('on', settings[key]); onChange?.(settings[key]); } });
    return h('div', { class: 'toggle-row' }, h('div', { class: 'grow' }, h('b', {}, label), h('small', {}, hint)), s);
  };
  const importInput = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: e => importBackup(e.target.files[0]) });
  await modal({
    icon: 'settings', title: 'Settings', wide: true,
    body: [
      h('div', { class: 'settings-sec' }, h('h5', {}, 'Appearance'), seg, h('div', { style: { height: '14px' } }), sw),
      h('div', { class: 'settings-sec' }, h('h5', {}, 'Notifications & input'),
        toggle('sound', 'Sounds', 'Soft chime for new messages'),
        toggle('notify', 'Desktop notifications', 'When Veil is in the background', on => { if (on && window.Notification?.permission === 'default') Notification.requestPermission(); }),
        toggle('enterSend', 'Enter to send', 'Off: Ctrl + Enter sends, Enter adds a line')),
      h('div', { class: 'settings-sec' }, h('h5', {}, 'Identity & backup'),
        h('div', { class: 'toggle-row' }, avatar(profile, 'md'), h('div', { class: 'grow' }, h('b', {}, profile.name), h('small', {}, 'Your display name and colour')),
          h('button', { class: 'btn sm', type: 'button', onclick: () => { dlg.close(); setTimeout(() => profileDialog(false), 50); }, html: `${icon('edit')} Edit` })),
        h('div', { class: 'toggle-row' }, h('div', { class: 'grow' }, h('b', {}, 'Fingerprint'), h('small', {}, 'Your public identity')), h('span', { class: 'fingerprint', style: { 'font-size': '18px' } }, identity.fingerprint)),
        h('div', { class: 'toggle-row' }, h('div', { class: 'grow' }, h('b', {}, 'Backup'), h('small', {}, 'Move your rooms, DMs and keys to another browser')),
          h('button', { class: 'btn sm', type: 'button', onclick: exportBackup, html: `${icon('download')} Export` }),
          h('button', { class: 'btn sm', type: 'button', onclick: () => importInput.click(), html: `${icon('upload')} Import` }), importInput)),
      h('p', { class: 'muted', style: { 'font-size': '12px', 'margin-top': '18px' } }, `Veil ${serverInfo.version || ''} · ${serverInfo.ai ? 'Qwen online (' + serverInfo.model + ')' : 'Qwen offline'} · ${serverInfo.publicUrl ? 'Public link active' : 'Local only'}`),
    ],
  });
}
function exportBackup() {
  const data = JSON.stringify({ veil: 2, exported: new Date().toISOString(), profile, rooms: convs, inboxSeq: 0 }, null, 2);
  const a = h('a', { href: URL.createObjectURL(new Blob([data], { type: 'application/json' })), download: `veil-backup-${profile.name.replace(/\W+/g, '-')}.json` });
  document.body.append(a); a.click(); a.remove();
  toast('Backup saved. It contains your keys, so keep it private.', { ms: 4500 });
}
async function importBackup(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data.profile?.id?.priv || !Array.isArray(data.rooms)) throw new Error('Not a Veil backup');
    const ok = await confirmDialog({ title: 'Replace this device\'s identity?', sub: 'Your current profile and chat list here will be replaced by the backup.', ok: 'Import', danger: true });
    if (!ok) return;
    store.set('profile', data.profile); store.set('rooms', data.rooms); store.set('inboxSeq', 0); store.del('active');
    location.reload();
  } catch (e) { toast('Import failed: ' + e.message, { kind: 'error' }); }
}

function setTheme(v) {
  store.set('theme', v);
  if (v === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v;
  syncThemeIcon();
}
function setAccent(v) { store.set('accent', v); document.documentElement.dataset.accent = v; }
function currentTheme() {
  const t = document.documentElement.dataset.theme;
  return t || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
}
function syncThemeIcon() { $('#themeBtn').innerHTML = icon(currentTheme() === 'dark' ? 'sun' : 'moon'); }

// ================================================================== lightbox, search, misc UI
let lbUrl = '', lbName = '';
function openLightbox(url, name) {
  lbUrl = url; lbName = name;
  $('#lightbox img').src = url;
  $('#lightbox').classList.remove('hidden');
}
$('#lightbox').onclick = e => { if (!e.target.closest('.lb-bar')) $('#lightbox').classList.add('hidden'); };
$('#lbClose').onclick = () => $('#lightbox').classList.add('hidden');
$('#lbDownload').onclick = () => { const a = h('a', { href: lbUrl, download: lbName || 'photo' }); document.body.append(a); a.click(); a.remove(); };

let hits = [], hitIndex = 0;
function openMsgSearch() {
  if (!active) return;
  $('#msgSearch').classList.remove('hidden');
  $('#msgSearchInput').focus(); $('#msgSearchInput').select();
}
function closeMsgSearch() {
  $('#msgSearch').classList.add('hidden');
  $('#msgSearchInput').value = '';
  $('#msgSearchCount').textContent = '';
  if (active?.search) { active.search = ''; renderAll(active); }
}
function runMsgSearch() {
  const q = $('#msgSearchInput').value.trim();
  active.search = q.length > 1 ? q : '';
  hits = active.search ? active.order.map(id => active.msgs.get(id)).filter(m => m?.kind === 'msg' && !m.deleted && m.text.toLowerCase().includes(q.toLowerCase())).map(m => m.id) : [];
  hitIndex = hits.length - 1;
  renderAll(active);
  $('#msgSearchCount').textContent = active.search ? (hits.length ? `${hitIndex + 1} of ${hits.length}` : 'No results') : '';
  if (hits.length) jumpTo(hits[hitIndex]);
}
function stepHit(d) {
  if (!hits.length) return;
  hitIndex = (hitIndex + d + hits.length) % hits.length;
  $('#msgSearchCount').textContent = `${hitIndex + 1} of ${hits.length}`;
  jumpTo(hits[hitIndex]);
}
let searchTimer;
$('#msgSearchInput').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runMsgSearch, 180); };
$('#msgSearchInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); stepHit(e.shiftKey ? 1 : -1); } if (e.key === 'Escape') closeMsgSearch(); };
$('#msgSearchPrev').onclick = () => stepHit(-1);
$('#msgSearchNext').onclick = () => stepHit(1);
$('#msgSearchClose').onclick = closeMsgSearch;
$('#searchMsgBtn').onclick = () => $('#msgSearch').classList.contains('hidden') ? openMsgSearch() : closeMsgSearch();

$('#messages').addEventListener('scroll', () => updateJump(), { passive: true });
$('#jumpBtn').onclick = () => scrollToBottom();

function renderMe() {
  const av = avatar(profile); av.id = 'meAvatar';
  $('#meAvatar').replaceWith(av);
}

function setFilter(f) {
  filter = f;
  $$('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === f));
  renderList();
}
$$('[data-filter]').forEach(b => b.onclick = () => setFilter(b.dataset.filter));
$('#searchInput').oninput = renderList;
$('#searchInput').onkeydown = e => {
  if (e.key === 'Enter') { const first = $('#convList .conv'); first?.click(); e.target.blur(); }
  if (e.key === 'Escape') { e.target.value = ''; renderList(); e.target.blur(); }
};
$('#newBtn').onclick = e => openMenu(e.currentTarget, [
  { icon: 'hash', label: 'New room', sub: 'Group chat with an invite link', run: newRoomDialog },
  { icon: 'link', label: 'Join with a link', sub: 'Room invite or contact link', run: joinDialog },
  { icon: 'userPlus', label: 'Share my contact', sub: 'Let someone DM you privately', run: contactDialog },
]);
$('#homeBtn').onclick = closeConv;
$('#backBtn').onclick = closeConv;
$('#wNewRoom').onclick = newRoomDialog;
$('#wJoin').onclick = joinDialog;
$('#wContact').onclick = contactDialog;
$('#contactBtn').onclick = contactDialog;
$('#settingsBtn').onclick = settingsDialog;
$('#mSettingsBtn').onclick = settingsDialog;
$('#meBtn').onclick = () => profileDialog(false);
$('#themeBtn').onclick = () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
$('#inviteBtn').onclick = () => active && invite(active);
$('#infoBtn').onclick = () => toggleInfo();
$('#chatIdBtn').onclick = () => toggleInfo();
$('#aiPill').onclick = () => toast(serverInfo.ai ? `Qwen is online (${serverInfo.model}). Mention @qwen in any chat.` : 'Qwen is offline. Start Ollama on the host computer to enable the assistant.');
$('#connPill').onclick = () => connect(true);
matchMedia('(prefers-color-scheme: light)').addEventListener('change', syncThemeIcon);

document.addEventListener('click', e => {
  if (!e.target.closest('.msg')) $$('.show-actions').forEach(x => x.classList.remove('show-actions'));
  if (!e.target.closest('#mentionPop, #input')) hideMentions();
});
document.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); if (isMobile() && active) closeConv(); $('#searchInput').focus(); $('#searchInput').select(); }
  else if (mod && e.key.toLowerCase() === 'f' && active && !dlg.open) { e.preventDefault(); openMsgSearch(); }
  else if (e.key === 'Escape') {
    if (!$('#lightbox').classList.contains('hidden')) $('#lightbox').classList.add('hidden');
    else if (!$('#menuPop').classList.contains('hidden') || !$('#emojiPop').classList.contains('hidden')) closePops();
    else if (rec.media) stopRecording(false);
  } else if (mod && e.altKey && /^Arrow(Up|Down)$/.test(e.key)) {
    const items = $$('#convList .conv'); const i = items.findIndex(x => x.classList.contains('active'));
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.click();
  }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && active) markRead(active); });
window.addEventListener('hashchange', () => { const link = parseLink(location.hash); if (link) { history.replaceState(null, '', location.pathname); useLink(link); } });

// disappearing messages: hide expired items, refresh typing indicators
setInterval(() => {
  const now = Date.now();
  for (const st of states.values()) {
    let gone = false;
    for (const [id, m] of st.msgs) if (m.exp && m.exp <= now) { st.msgs.delete(id); gone = true; }
    if (gone) { st.order = st.order.filter(id => st.msgs.has(id)); if (st === active) renderAll(st); }
  }
}, 10e3);

async function refreshInfo() {
  try { serverInfo = await (await fetch('/api/info')).json(); } catch { }
  const pill = $('#aiPill');
  pill.classList.toggle('on', !!serverInfo.ai);
  pill.title = serverInfo.ai ? `Qwen online · ${serverInfo.model}` : 'Qwen offline';
  const foot = $('#welcomeFoot');
  foot.innerHTML = serverInfo.publicUrl
    ? `${icon('globe')} Public link active <code>${esc(serverInfo.publicUrl)}</code>`
    : isLocal(location.origin)
      ? `${icon('globe')} Running locally. Use <code>files/START ONLINE.command</code> to chat with friends anywhere.`
      : `${icon('shield')} Connected securely to <code>${esc(location.host)}</code>`;
}

// ================================================================== boot
async function boot() {
  hydrateIcons();
  syncThemeIcon();
  if (!window.isSecureContext || !crypto.subtle) {
    document.body.append(h('div', { class: 'insecure', html: `<div><h2>Secure connection required</h2><p class="muted">Encryption only works over <b>https</b> or on <b>localhost</b>.<br>Use the public link from files/START ONLINE.command, or open http://localhost:7650.</p></div>` }));
    return;
  }
  refreshInfo(); setInterval(refreshInfo, 30000);
  const link = location.hash ? parseLink(location.hash) : null;
  if (location.hash) history.replaceState(null, '', location.pathname); // keep keys out of the address bar

  if (!profile) await profileDialog(true);
  if (!profile.id?.priv) { profile.id = await newIdentity(); store.set('profile', profile); } // v1 → v2 migration
  identity = await loadIdentity(profile.id);
  inboxId = identity.inbox;

  convs = convs.filter(c => typeof c.secret === 'string').map(c => ({ kind: 'room', readSeq: 0, ...c, joined: c.joined ?? true }));
  saveConvs();
  for (const c of convs) { try { await ensureState(c); } catch { console.warn('bad room', c.name); } }
  renderMe();
  renderList();
  connect(true);
  if (store.get('infoOpen', false) && !isMobile()) $('#app').classList.add('info-open');

  if (link) useLink(link);
  else if (!isMobile()) { const last = store.get('active', null); if (last && convs.some(c => c.secret === last)) openConv(last); }
}
boot();
