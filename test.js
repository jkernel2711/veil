'use strict';
// End-to-end smoke test for the relay + crypto.   Run: npm test
//  - two clients share a room over ONE multiplexed SSE stream
//  - private DMs: ECDH secret derivation + encrypted "knock" in the inbox
//  - encrypted attachments, disappearing messages, unsend, validation
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.PORT = process.env.PORT || '7651';
const { PORT, server } = require('./server');
const BASE = `http://localhost:${PORT}`;
const DATA = path.join(__dirname, 'data');
const created = [];

const post = (url, body) => fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// Minimal SSE client that collects events into an array.
function listen(cid, rooms, since = []) {
  const events = [];
  const ctrl = new AbortController();
  const ready = new Promise((resolve, reject) => {
    fetch(`${BASE}/api/stream?cid=${cid}&rooms=${rooms.join(',')}&since=${since.join(',')}`, { signal: ctrl.signal }).then(async res => {
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          const data = JSON.parse(line.slice(6));
          events.push(data);
          if (data.sys === 'ready') resolve();
        }
      }
    }).catch(e => { if (e.name !== 'AbortError') reject(e); });
  });
  const waitFor = async (pred, ms = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for event');
      await new Promise(r => setTimeout(r, 25));
    }
  };
  return { events, ready, waitFor, close: () => ctrl.abort() };
}

(async () => {
  const { openRoom, newRoomSecret, randomId, newIdentity, loadIdentity, inboxOf } = await import('./public/crypto.js');

  // ---------------------------------------------------------------- rooms
  const secret = newRoomSecret();
  const alice = await openRoom(secret), bob = await openRoom(secret), eve = await openRoom(newRoomSecret());
  const other = await openRoom(newRoomSecret());
  created.push(alice.roomId, other.roomId);
  assert.strictEqual(alice.roomId, bob.roomId, 'same key -> same room');
  assert.strictEqual(alice.safety, bob.safety, 'same safety code');
  assert.notStrictEqual(alice.roomId, eve.roomId);

  const bobStream = listen('bob_client_1', [bob.roomId, other.roomId]);
  await bobStream.ready;
  assert.strictEqual(bobStream.events.filter(e => e.sys === 'history').length, 2, 'history for each room on one stream');
  console.log('ok  one SSE stream carries several rooms');

  const text = 'meet at the rooftop at 9 🍕';
  const id = randomId();
  const blob = await alice.encrypt({ t: 'msg', id, text, from: { cid: 'alice', name: 'Alice' } });
  const sent = await (await post('/api/send', { room: alice.roomId, id, blob })).json();
  assert(sent.ok && sent.seq === 1);
  const ev = await bobStream.waitFor(e => e.id === id);
  assert.strictEqual(ev.room, alice.roomId, 'event is tagged with its room');
  assert.strictEqual((await bob.decrypt(ev.blob)).text, text, 'bob decrypts alice');
  assert.strictEqual(await eve.decrypt(ev.blob), null, 'wrong key cannot decrypt');
  console.log('ok  encrypted message delivered and decrypted');

  // ephemeral events don't take a sequence number and aren't stored
  const typing = await alice.encrypt({ t: 'typing' });
  const eph = await (await post('/api/send', { room: alice.roomId, id: randomId(), blob: typing, eph: true })).json();
  assert.strictEqual(eph.seq, null);
  await bobStream.waitFor(e => e.eph && e.room === alice.roomId);
  console.log('ok  ephemeral events relay without being stored');

  // ---------------------------------------------------------------- disappearing + unsend
  const ttlId = randomId();
  await post('/api/send', { room: alice.roomId, id: ttlId, blob: await alice.encrypt({ t: 'msg', text: 'poof' }), ttl: 60000 });
  const ttlEv = await bobStream.waitFor(e => e.id === ttlId);
  assert(ttlEv.exp && ttlEv.exp - ttlEv.ts === 60000, 'expiry stamped by the server');
  const delId = randomId();
  await post('/api/send', { room: alice.roomId, id: delId, blob: await alice.encrypt({ t: 'del', target: ttlId }), kill: ttlId });
  await bobStream.waitFor(e => e.id === delId);
  console.log('ok  disappearing messages carry an expiry; unsend works');

  // ---------------------------------------------------------------- attachments
  const bytes = new TextEncoder().encode('a secret photo, honestly '.repeat(200));
  const enc = await alice.encryptBytes(bytes);
  const up = await (await fetch(BASE + '/api/blob', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: enc.data })).json();
  assert(up.id, 'blob stored');
  const down = new Uint8Array(await (await fetch(BASE + '/api/blob/' + up.id)).arrayBuffer());
  assert.deepStrictEqual(await bob.decryptBytes(enc.iv, down), bytes, 'bob decrypts the attachment');
  const stored = fs.readFileSync(path.join(DATA, 'blobs', up.id + '.bin'));
  assert(!stored.toString().includes('secret photo'), 'attachment stored encrypted');
  const fileMsg = randomId();
  await post('/api/send', { room: alice.roomId, id: fileMsg, blob: await alice.encrypt({ t: 'msg', file: { id: up.id, iv: enc.iv } }), refs: [up.id] });
  await bobStream.waitFor(e => e.id === fileMsg);
  await post('/api/send', { room: alice.roomId, id: randomId(), blob: await alice.encrypt({ t: 'del', target: fileMsg }), kill: fileMsg });
  await new Promise(r => setTimeout(r, 200));
  assert(!fs.existsSync(path.join(DATA, 'blobs', up.id + '.bin')), 'unsending deletes the attachment');
  console.log('ok  attachments are encrypted, downloadable and wiped on unsend');

  // ---------------------------------------------------------------- private DMs
  const ana = await loadIdentity(await newIdentity());
  const ben = await loadIdentity(await newIdentity());
  const s1 = await ana.dmSecret(ben.pub), s2 = await ben.dmSecret(ana.pub);
  assert.strictEqual(s1, s2, 'both sides derive the same DM secret');
  const mallory = await loadIdentity(await newIdentity());
  assert.notStrictEqual(await mallory.dmSecret(ana.pub), s1, 'a third party derives something else');
  assert.strictEqual(await inboxOf(ben.pub), ben.inbox);
  created.push(ben.inbox, (await openRoom(s1)).roomId);

  const benStream = listen('ben_client_1', [ben.inbox]);
  await benStream.ready;
  const knock = await ana.knock(ben.pub, { t: 'knock', from: { cid: 'ana', name: 'Ana', pub: ana.pub } });
  assert((await post('/api/send', { room: ben.inbox, id: randomId(), blob: knock })).ok);
  const kev = await benStream.waitFor(e => e.blob?.pk);
  const opened = await ben.openKnock(kev.blob);
  assert(opened && opened.secret === s1 && opened.data.from.name === 'Ana', 'ben opens the knock and learns the DM secret');
  assert.strictEqual(await mallory.openKnock(kev.blob), null, 'nobody else can open it');
  console.log('ok  private DMs: ECDH secrets + encrypted inbox knock');

  // ---------------------------------------------------------------- storage + validation
  await new Promise(r => setTimeout(r, 1100)); // let the server flush to disk
  const onDisk = fs.readFileSync(path.join(DATA, alice.roomId + '.json'), 'utf8');
  assert(!onDisk.includes('rooftop') && !onDisk.includes('Alice') && !onDisk.includes(secret), 'server stores no plaintext or keys');
  assert(!onDisk.includes(ttlId), 'unsent message removed from history');
  console.log('ok  server stored only ciphertext');

  assert.strictEqual((await post('/api/send', { room: 'nope', id, blob })).status, 400);
  assert.strictEqual((await post('/api/send', { room: alice.roomId, id, blob: { iv: '<x>', ct: 'y' } })).status, 400);
  assert.strictEqual((await fetch(`${BASE}/api/stream?cid=x&rooms=zz`)).status, 400);
  assert.strictEqual((await fetch(`${BASE}/api/blob/..%2F..%2Fserver.js`)).status, 400);
  assert.strictEqual((await fetch(`${BASE}/..%2Fserver.js`)).status, 403);
  console.log('ok  rejects malformed events and path tricks');

  const page = await fetch(BASE + '/');
  assert(page.headers.get('content-security-policy')?.includes("script-src 'self'"), 'CSP header set');

  const info = await (await fetch(`${BASE}/api/info`)).json();
  if (info.ai) {
    const res = await post('/api/ai', { messages: [{ role: 'user', content: 'Say just: hi' }] });
    const reply = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l).token).join('');
    assert(reply.length > 0, 'qwen replied');
    console.log(`ok  Qwen replied: ${JSON.stringify(reply.trim().slice(0, 60))}`);
  } else console.log('--  Qwen offline, skipped AI test');

  bobStream.close(); benStream.close();
  console.log('\nAll checks passed.');
  cleanup(); process.exit(0);
})().catch(e => { console.error('FAIL', e); cleanup(); process.exit(1); });

function cleanup() {
  setTimeout(() => { }, 0);
  for (const id of created) { try { fs.unlinkSync(path.join(DATA, id + '.json')); } catch { } }
  server.close();
}
