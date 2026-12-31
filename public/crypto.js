// Veil crypto: everything runs in the browser through WebCrypto.
//
//  Rooms   a room *is* its key: 32 random bytes shared in the invite link's #fragment.
//          roomId = SHA-256("veil/room/" + key), which can't be reversed into the key.
//  DMs     every profile owns an ECDH P-256 key pair. Two people derive the same
//          32-byte secret (ECDH + HKDF) and use it exactly like a room key.
//          Nobody else, including the server, can compute it.
//  Inbox   roomId = SHA-256("veil/inbox/" + publicKey). Someone starting a DM drops
//          a "knock" there, encrypted with the shared DM secret and tagged with their
//          public key so the recipient can derive the same secret.

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

const toB64 = bytes => {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 0x8000) s += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
export const toB64Url = bytes => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromB64Url = str => fromB64(str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - str.length % 4) % 4));
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (label, bytes) => new Uint8Array(await subtle.digest('SHA-256', new Uint8Array([...enc.encode(label), ...bytes])));

export const randomId = (n = 12) => toB64Url(crypto.getRandomValues(new Uint8Array(n)));
export const newRoomSecret = () => toB64Url(crypto.getRandomValues(new Uint8Array(32)));

const EMOJI = ['🦊', '🐙', '🌵', '🚀', '🍕', '🎸', '🐳', '🌙', '🔥', '🍄', '🦄', '🎲', '⚡', '🍩', '🐝', '🌈',
  '🎯', '🧊', '🦖', '🍉', '🛸', '🎧', '🐼', '🌻', '🍔', '🦋', '🧩', '🏀', '🐢', '🍒', '🎈', '🦉'];

async function aesFrom(raw) {
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function sealWith(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}
async function openWith(key, blob) {
  try {
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(blob.iv) }, key, fromB64(blob.ct));
    return JSON.parse(dec.decode(pt));
  } catch { return null; } // wrong key or tampered: ignore
}

// ------------------------------------------------------------------ rooms (also used for DMs)
export async function openRoom(secret) {
  const raw = fromB64Url(secret);
  if (raw.length !== 32) throw new Error('Invalid room key');
  const key = await aesFrom(raw);
  const roomId = hex((await sha256('veil/room/', raw)).slice(0, 16));
  // Safety code: friends compare these emoji to confirm they hold the same key.
  const fp = await sha256('veil/fp/', raw);
  const safety = [...fp.slice(0, 5)].map(b => EMOJI[b % EMOJI.length]).join('');

  return {
    roomId, safety,
    encrypt: obj => sealWith(key, obj),
    decrypt: blob => openWith(key, blob),
    // Attachments: raw bytes in, raw ciphertext out (uploaded separately).
    async encryptBytes(buf) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, buf);
      return { iv: toB64(iv), data: new Uint8Array(ct) };
    },
    async decryptBytes(iv, buf) {
      return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, buf));
    },
  };
}

// ------------------------------------------------------------------ identity (DMs)
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

export async function newIdentity() {
  const pair = await subtle.generateKey(ECDH, true, ['deriveBits']);
  return {
    pub: toB64Url(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))),
    priv: await subtle.exportKey('jwk', pair.privateKey),
  };
}

export async function loadIdentity(id) {
  const priv = await subtle.importKey('jwk', id.priv, ECDH, false, ['deriveBits']);
  const pubRaw = fromB64Url(id.pub);
  const inbox = hex((await sha256('veil/inbox/', pubRaw)).slice(0, 16));
  const fp = await sha256('veil/id/', pubRaw);
  const fingerprint = [...fp.slice(0, 5)].map(b => EMOJI[b % EMOJI.length]).join('');

  async function dmSecret(peerPub) {
    if (peerPub === id.pub) throw new Error('That is your own contact link');
    const peer = await subtle.importKey('raw', fromB64Url(peerPub), ECDH, false, []);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
    const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const out = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('veil/dm/v1'), info: new Uint8Array() }, hk, 256);
    return toB64Url(new Uint8Array(out));
  }

  return {
    pub: id.pub, inbox, fingerprint, dmSecret,
    // A knock tells `peerPub` that a DM exists. Encrypted with the DM secret.
    async knock(peerPub, payload) {
      const key = await aesFrom(fromB64Url(await dmSecret(peerPub)));
      const blob = await sealWith(key, payload);
      return { ...blob, pk: id.pub };
    },
    async openKnock(blob) {
      if (!blob.pk) return null;
      try {
        const secret = await dmSecret(blob.pk);
        const data = await openWith(await aesFrom(fromB64Url(secret)), blob);
        return data ? { secret, data, pk: blob.pk } : null;
      } catch { return null; }
    },
  };
}

export async function inboxOf(pub) {
  return hex((await sha256('veil/inbox/', fromB64Url(pub))).slice(0, 16));
}
