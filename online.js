'use strict';
// Starts Veil AND a free Cloudflare quick tunnel so friends anywhere can join.
// The tunnel only carries encrypted blobs — keys stay in the invite link's #fragment.
const { spawn, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PORT } = require('./server');

function findCloudflared() {
  if (process.env.CLOUDFLARED) return process.env.CLOUDFLARED;
  const candidates = [
    path.join(__dirname, 'cloudflared.exe'),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
  ];
  return candidates.find(c => fs.existsSync(c)) || 'cloudflared';
}

function openBrowser() {
  if (process.env.NO_OPEN) return;
  const url = `http://localhost:${PORT}`;
  const cmd = process.platform === 'win32' ? `start "" ${url}` : process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`;
  exec(cmd);
}

let tries = 0, opened = false;
function startTunnel() {
  tries++;
  console.log('  Opening a public link for your friends (≈10 seconds)...');
  const cf = spawn(findCloudflared(), ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { windowsHide: true });
  let found = false;
  const onData = buf => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (!m || found) return;
    found = true;
    global.PUBLIC_URL = m[0];
    console.log('\n  ============================================================');
    console.log('   ONLINE!  Public address:  ' + m[0]);
    console.log('   In the app, open a room and hit "Invite" to copy the link.');
    console.log('   Keep this window open while you chat.');
    console.log('  ============================================================\n');
    if (!opened) { opened = true; openBrowser(); }
  };
  cf.stdout.on('data', onData);
  cf.stderr.on('data', onData);
  cf.on('error', e => fail(e.code === 'ENOENT' ? 'cloudflared is not installed' : e.message));
  cf.on('exit', code => {
    global.PUBLIC_URL = null;
    if (tries < 5) { console.log(`  Tunnel dropped (code ${code}), reconnecting...`); setTimeout(startTunnel, 3000); }
    else fail('the tunnel keeps dropping');
  });
  process.on('exit', () => { try { cf.kill(); } catch { } });
}

function fail(msg) {
  console.log(`\n  !! Could not open a public link: ${msg}.`);
  console.log('  !! Veil still works at http://localhost:' + PORT);
  console.log('  !! Install cloudflared:  winget install --id Cloudflare.cloudflared -e\n');
  if (!opened) { opened = true; openBrowser(); }
}

setTimeout(startTunnel, 300);
