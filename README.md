<div align="center">
  <img src="public/logo.svg" width="64" alt="Veil logo">
  <h1>Veil</h1>
  <p><b>End-to-end encrypted rooms and private DMs, with a local AI in the chat.</b><br>
  No accounts. No database. No dependencies. Just Node.js and a browser.</p>
</div>

<p align="center">
  <img src="docs/screenshot-desktop.png" width="74%" alt="Veil room view (dark)">
  <img src="docs/screenshot-mobile.png" width="21%" alt="Veil on mobile">
</p>

## Features

| | |
|---|---|
| **Encrypted rooms** | Group chats encrypted in the browser with AES-256-GCM. The room key is carried in the invite link's `#fragment`, which browsers never send to a server. |
| **Private DMs** | Every profile owns an ECDH P-256 key pair. Two people derive the same DM key on their own devices. Start one from a room's member list or by sharing your contact link. |
| **Safety codes** | Rooms and DMs show a short emoji code derived from the key. Compare it with your friends to confirm nobody is in the middle. |
| **Rich messaging** | Replies, any-emoji reactions, editing (press ↑), unsend, polls, @mentions with autocomplete, markdown, and read receipts ("Seen by"). |
| **Photos, files, voice notes** | Attachments are encrypted before upload (up to 24 MB). Voice notes have a live waveform while you record. |
| **Disappearing messages** | Per-chat timer (5 minutes to 7 days). The server deletes expired ciphertext and attachments. |
| **Local AI assistant** | Mention `@qwen` and a model running in your own [Ollama](https://ollama.com) replies, streaming live for everyone. Also: Rewrite (fix, shorter, warmer, formal…) and a private Catch me up summary. |
| **Live everywhere** | One multiplexed stream keeps every chat live, with unread badges, typing indicators, presence, notifications and a jump-to-latest button. |
| **Make it yours** | Dark, light or system theme, six accent colours, message search (Ctrl F), quick switcher (Ctrl K), and encrypted backup export/import. |
| **Chat from anywhere** | A free Cloudflare quick tunnel gives you a public HTTPS link with one command. |

<p align="center">
  <img src="docs/screenshot-dm.png" width="49%" alt="Private DM with details panel">
  <img src="docs/screenshot-light.png" width="49%" alt="Light theme">
</p>

## Quick start

```bash
# Optional: the AI assistant
ollama pull qwen3.5:4b

git clone https://github.com/jkernel2711/veil.git && cd veil
npm start          # http://localhost:7650
npm run online     # also opens a public https link via Cloudflare Tunnel
npm test           # end-to-end test: relay, rooms, DMs, attachments, AI
```

On a Mac, double-click **`OPEN.command`** (this computer only) or **`START ONLINE.command`** (anyone with the link). The online launcher installs `cloudflared` the first time if it is missing.

1. Pick a name. A key pair is generated on your device.
2. **Create a room**, then send the invite link to friends privately, **or**
3. Click **Share my contact** so a friend can start a private DM with you.

## How the encryption works

```
 ROOMS
 key = 32 random bytes  ── invite link #fragment (never sent to the server) ──▶ friend has key
 roomId = SHA-256(key)  ───────▶ server sees only roomId
 AES-GCM(key, event)    ───────▶ server stores {iv, ct}  ───────▶ friend decrypts

 DIRECT MESSAGES
 you: ECDH(your private key, their public key) ─┐
                                                ├─ HKDF ─▶ same 32-byte key, used like a room key
 them: ECDH(their private key, your public key) ┘
 "knock" → their inbox (SHA-256 of their public key), encrypted with that key, so their
 browser learns a DM exists. Nobody else can open it.
```

- The server knows only room IDs, random client IDs, timestamps and ciphertext sizes. Names, messages, reactions, polls, file names and file contents all travel encrypted.
- Attachments are encrypted with the chat's key and stored as opaque blobs in `data/blobs/`. Unsending or expiry deletes them.
- Rooms keep the last 400 events in `data/`. Reloading or joining later replays the encrypted history.

### Limitations

Veil is a personal project, not a replacement for Signal.

- **Anyone with a room invite link can read that room.** Share it over a channel you trust.
- **The AI assistant is the exception to end-to-end encryption.** When you use `@qwen`, Rewrite or Catch me up, *your* browser decrypts recent messages and sends them in plaintext to the host's Ollama. That text stays on the machine running Veil and never goes to a cloud API.
- There is no forward secrecy and no message signing. Inside a room, a member could pretend to be another member. In DMs, compare safety codes to rule out a man in the middle.
- Your private key lives in this browser's storage. Use **Settings → Backup** to move it, and keep that file private.
- The host serves the client code, so you need to trust whoever runs the server.
- The quick-tunnel URL changes on every restart. Chats keep working; just copy invite or contact links again.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `7650` | HTTP port |
| `QWEN_MODEL` | `qwen3.5:4b` | Any Ollama chat model |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama endpoint |
| `AI_PARALLEL` | `2` | Concurrent assistant requests |
| `VEIL_DATA` | `./data` | Where encrypted history and blobs are stored |

## Project structure

```
server.js          relay: multiplexed SSE, encrypted event + blob store, expiry, Ollama proxy, CSP
online.js          server + Cloudflare quick tunnel
test.js            end-to-end test (rooms, DMs, attachments, expiry, validation, AI)
public/
  index.html       markup
  style.css        design tokens, themes, accents, layout, animations
  crypto.js        WebCrypto: room keys, ECDH identities, DM knocks, attachments
  util.js          icons, markdown, emoji, toasts, helpers
  app.js           chat client
  theme.js         applies saved theme before first paint
```

## License

[MIT](LICENSE)
