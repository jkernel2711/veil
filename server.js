'use strict';
// Veil server: a relay that only ever handles ciphertext.
// Room keys live in invite-link #fragments (never sent to servers) or are derived
// on-device with ECDH for direct messages. The server sees room IDs, sizes and timing.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 7650;
const OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const MODEL = process.env.QWEN_MODEL || 'qwen3.5:4b';
const PUBLIC = path.join(__dirname, 'public');
const DATA = process.env.VEIL_DATA ? path.resolve(process.env.VEIL_DATA) : path.join(__dirname, 'data');
const BLOBS = path.join(DATA, 'blobs');
const HISTORY_LIMIT = 400;            // persisted events per room
const MAX_EVENT = 256 * 1024;         // one encrypted event (text, polls, metadata)
const MAX_BLOB = 25 * 1024 * 1024;    // one encrypted attachment
const MAX_ROOMS_PER_STREAM = 80;
const VERSION = '2.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)',
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' blob: data:",
    "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; '),
};

fs.mkdirSync(BLOBS, { recursive: true });

const validRoom = r => typeof r === 'string' && /^[a-f0-9]{32}$/.test(r);
const validId = s => typeof s === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(s);
const validBlobId = s => typeof s === 'string' && /^[A-Za-z0-9_-]{22,40}$/.test(s);
const validB64 = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=_-]+$/.test(s);

// ------------------------------------------------------------------ rooms
// id -> { seq, events: [{seq, ts, id, blob, exp?, refs?}], clients: Map<res, cid> }
const rooms = new Map();

function getRoom(id) {
  let room = rooms.get(id);
  if (!room) {
    room = { seq: 0, events: [], clients: new Map() };
    const file = path.join(DATA, id + '.json');
    if (fs.existsSync(file)) {
      try { Object.assign(room, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* corrupt: start fresh */ }
    }
    rooms.set(id, room);
    prune(id, room);
  }
  return room;
}

const saveTimers = new Map();
function saveRoom(id) {
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => {
    const room = rooms.get(id);
    if (!room) return;
    const file = path.join(DATA, id + '.json');
    if (!room.events.length && !room.seq) return;
    fs.writeFile(file + '.tmp', JSON.stringify({ seq: room.seq, events: room.events }), err => {
      if (!err) fs.rename(file + '.tmp', file, () => { });
    });
  }, 800));
}

function dropBlobs(events) {
  for (const e of events) for (const ref of e.refs || []) {
    if (validBlobId(ref)) fs.unlink(path.join(BLOBS, ref + '.bin'), () => { });
  }
}

// Remove expired (disappearing) events.
function prune(id, room) {
  const now = Date.now();
  const gone = room.events.filter(e => e.exp && e.exp <= now);
  if (!gone.length) return;
  room.events = room.events.filter(e => !(e.exp && e.exp <= now));
  dropBlobs(gone);
  saveRoom(id);
}
setInterval(() => { for (const [id, room] of rooms) prune(id, room); }, 60e3).unref();

// ------------------------------------------------------------------ helpers
function send(res, payload) { res.write(`data: ${JSON.stringify(payload)}\n\n`); }
function broadcast(room, payload) { for (const res of room.clients.keys()) send(res, payload); }
function presence(id) {
  const room = rooms.get(id);
  if (room) broadcast(room, { sys: 'presence', room: id, cids: [...new Set(room.clients.values())] });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit = MAX_EVENT * 2) {
  const buf = await readRaw(req, limit);
  try { return JSON.parse(buf.toString() || '{}'); } catch { throw Object.assign(new Error('bad json'), { code: 400 }); }
}

// Tiny per-IP token bucket so one tab can't flood the relay.
const buckets = new Map();
function allow(req, cost = 1) {
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  const b = buckets.get(ip) || { tokens: 60, at: now };
  b.tokens = Math.min(60, b.tokens + (now - b.at) / 1000 * 10); // 10/s refill, burst 60
  b.at = now;
  buckets.set(ip, b);
  if (b.tokens < cost) return false;
  b.tokens -= cost;
  return true;
}
setInterval(() => { const cut = Date.now() - 120e3; for (const [k, b] of buckets) if (b.at < cut) buckets.delete(k); }, 60e3).unref();

// ------------------------------------------------------------------ GET /api/stream
// One SSE connection carries every conversation the client is in.
// ?cid=<client>&rooms=<id>,<id>&since=<seq>,<seq>
function stream(req, res, url) {
  const cid = url.searchParams.get('cid');
  const ids = (url.searchParams.get('rooms') || url.searchParams.get('room') || '').split(',').filter(Boolean);
  const since = (url.searchParams.get('since') || '').split(',').map(Number);
  if (!validId(cid) || !ids.length || ids.length > MAX_ROOMS_PER_STREAM || !ids.every(validRoom)) {
    return json(res, 400, { error: 'bad rooms or client id' });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const unique = [...new Set(ids)];
  unique.forEach((id) => {
    const room = getRoom(id);
    const from = since[ids.indexOf(id)] || 0;
    send(res, { sys: 'history', room: id, seq: room.seq, events: room.events.filter(e => e.seq > from) });
    room.clients.set(res, cid);
  });
  send(res, { sys: 'ready' });
  unique.forEach(presence);

  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    for (const id of unique) { rooms.get(id)?.clients.delete(res); presence(id); }
  });
}

// ------------------------------------------------------------------ POST /api/send
// { room, id, blob:{iv,ct,pk?}, eph?, kill?, ttl?, refs? }
async function sendEvent(req, res) {
  if (!allow(req)) return json(res, 429, { error: 'slow down' });
  const { room: roomId, id, blob, eph, kill, ttl, refs } = await readJson(req);
  if (!validRoom(roomId) || !validId(id) || !blob || !validB64(blob.iv, 64) || !validB64(blob.ct, MAX_EVENT * 1.4)) {
    return json(res, 400, { error: 'bad event' });
  }
  if (blob.pk !== undefined && !validB64(blob.pk, 200)) return json(res, 400, { error: 'bad key' });
  const room = getRoom(roomId);
  const event = { seq: ++room.seq, ts: Date.now(), id, blob: blob.pk ? { iv: blob.iv, ct: blob.ct, pk: blob.pk } : { iv: blob.iv, ct: blob.ct } };
  if (!eph) {
    const life = Number(ttl);
    if (life > 0) event.exp = event.ts + Math.min(life, 30 * 864e5);
    if (Array.isArray(refs)) event.refs = refs.filter(validBlobId).slice(0, 10);
    if (validId(kill)) {
      const dead = room.events.filter(e => e.id === kill);
      room.events = room.events.filter(e => e.id !== kill);
      dropBlobs(dead);
    }
    room.events.push(event);
    if (room.events.length > HISTORY_LIMIT) dropBlobs(room.events.splice(0, room.events.length - HISTORY_LIMIT));
    saveRoom(roomId);
  } else room.seq--; // ephemeral events don't consume history sequence numbers
  const { refs: _r, ...wire } = event;
  if (eph) delete wire.seq;
  broadcast(room, { ...wire, room: roomId, eph: !!eph });
  json(res, 200, { ok: true, seq: eph ? null : event.seq, ts: event.ts });
}

// ------------------------------------------------------------------ encrypted attachments
async function putBlob(req, res) {
  if (!allow(req, 5)) return json(res, 429, { error: 'slow down' });
  const buf = await readRaw(req, MAX_BLOB);
  if (buf.length < 16) return json(res, 400, { error: 'empty' });
  const id = crypto.randomBytes(18).toString('base64url');
  await fs.promises.writeFile(path.join(BLOBS, id + '.bin'), buf);
  json(res, 200, { id, size: buf.length });
}
function getBlob(req, res, id) {
  if (!validBlobId(id)) return json(res, 400, { error: 'bad id' });
  const file = path.join(BLOBS, id + '.bin');
  fs.stat(file, (err, st) => {
    if (err) return json(res, 404, { error: 'gone' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'private, max-age=31536000, immutable' });
    fs.createReadStream(file).pipe(res);
  });
}

// ------------------------------------------------------------------ Qwen via local Ollama
let aiBusy = 0;
const AI_PARALLEL = Number(process.env.AI_PARALLEL) || 2;
async function ai(req, res) {
  const { messages } = await readJson(req, 512 * 1024);
  if (!Array.isArray(messages) || !messages.length) return json(res, 400, { error: 'no messages' });
  if (aiBusy >= AI_PARALLEL) return json(res, 429, { error: 'Qwen is busy answering someone else. Try again in a moment.' });
  aiBusy++;
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  try {
    const clean = messages.slice(-40).map(m => ({ role: ['system', 'user', 'assistant'].includes(m.role) ? m.role : 'user', content: String(m.content || '').slice(0, 8000) }));
    const upstream = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: clean, stream: true, think: false, options: { temperature: 0.8 } }),
    });
    if (!upstream.ok) throw new Error(`Ollama said ${upstream.status}`);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
    const decoder = new TextDecoder(); let buf = '';
    for await (const chunk of upstream.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const part = JSON.parse(line);
        if (part.message?.content) res.write(JSON.stringify({ token: part.message.content }) + '\n');
      }
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) json(res, 502, { error: 'Qwen is offline. Is Ollama running? (' + e.message + ')' });
    else res.end();
  } finally { aiBusy--; }
}

let aiCache = { at: 0, ok: false };
async function info(res) {
  if (Date.now() - aiCache.at > 10e3) {
    let ok = false;
    try { ok = (await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(1500) })).ok; } catch { }
    aiCache = { at: Date.now(), ok };
  }
  json(res, 200, { version: VERSION, publicUrl: global.PUBLIC_URL || null, ai: aiCache.ok, model: MODEL });
}

// ------------------------------------------------------------------ static files
function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return json(res, 400, { error: 'bad path' }); }
  const file = path.normalize(path.join(PUBLIC, rel === '/' ? 'index.html' : rel));
  if (!file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) return json(res, 403, { error: 'nope' });
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/stream') return stream(req, res, url);
    if (req.method === 'POST' && p === '/api/send') return await sendEvent(req, res);
    if (req.method === 'POST' && p === '/api/blob') return await putBlob(req, res);
    if (req.method === 'GET' && p.startsWith('/api/blob/')) return getBlob(req, res, p.slice(10));
    if (req.method === 'POST' && p === '/api/ai') return await ai(req, res);
    if (req.method === 'GET' && p === '/api/info') return await info(res);
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, url);
    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) json(res, e.code === 413 ? 413 : 400, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`\n  Veil ${VERSION} is running  ->  http://localhost:${PORT}`);
  console.log(`  Qwen model: ${MODEL} via ${OLLAMA}\n`);
});

module.exports = { PORT, server };
