const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const { Client } = require('ssh2');

let win;
let conn = null; // ssh2 Client
let sftp = null; // SFTPWrapper
let transferSeq = 0;

const dataFile = (name) => path.join(app.getPath('userData'), name);
const readJson = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(dataFile(name), 'utf8')); } catch { return fallback; }
};
const writeJson = (name, value) => fs.writeFileSync(dataFile(name), JSON.stringify(value, null, 2));

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 820,
    minHeight: 500,
    title: 'SFTP Drop',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#1e1f22',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { disconnect(); app.quit(); });

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function disconnect() {
  if (conn) { try { conn.end(); } catch {} }
  conn = null; sftp = null;
}

function expandHome(p) {
  return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

// ---------- Connection ----------

ipcMain.handle('ssh:connect', async (_e, opts) => {
  disconnect();
  const { host, port, username, authType, password, keyPath, passphrase } = opts;
  const cfg = {
    host,
    port: Number(port) || 22,
    username,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
  };

  if (authType === 'password') {
    cfg.password = password;
    cfg.tryKeyboard = true; // many servers expose password auth as keyboard-interactive
  } else if (authType === 'key') {
    const kp = expandHome(keyPath);
    try { cfg.privateKey = fs.readFileSync(kp); } catch (err) {
      throw new Error(`Cannot read key file: ${kp} (${err.message})`);
    }
    if (passphrase) cfg.passphrase = passphrase;
  } else if (authType === 'agent') {
    cfg.agent = process.env.SSH_AUTH_SOCK;
    if (!cfg.agent) throw new Error('No SSH agent found (SSH_AUTH_SOCK is not set).');
  }

  // Trust-on-first-use host key verification, stored per host:port.
  // The prompt is shown *between* connection attempts, so the handshake timeout
  // never runs while the user is reading it.
  const hostId = `${host}:${cfg.port}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const knownHosts = readJson('known_hosts.json', {});
    const known = knownHosts[hostId];
    let seenFp = null;
    cfg.hostVerifier = (key) => {
      seenFp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
      return known === seenFp;
    };
    try {
      return await attemptConnect(cfg, password);
    } catch (err) {
      if (!seenFp || seenFp === known) throw await explain(err, host, cfg.port);
      // Host key unknown or changed: ask, then retry once.
      const { response } = await dialog.showMessageBox(win, {
        type: known ? 'warning' : 'question',
        buttons: ['Cancel', known ? 'Replace key & connect' : 'Trust & connect'],
        defaultId: known ? 0 : 1,
        cancelId: 0,
        message: known ? 'Host key mismatch' : 'Unknown host',
        detail: known
          ? `WARNING: the host key for ${hostId} has CHANGED.\n\nStored: ${known}\nNow:    ${seenFp}\n\nThis could mean someone is intercepting the connection. Only continue if you know the server was reinstalled.`
          : `First connection to ${hostId}.\n\nHost key fingerprint:\n${seenFp}\n\nTrust this server and remember it?`,
      });
      if (response !== 1) throw new Error('Host key not trusted — connection cancelled.');
      knownHosts[hostId] = seenFp;
      writeJson('known_hosts.json', knownHosts);
    }
  }
  throw new Error('Could not verify the server host key.');
});

function attemptConnect(cfg, password) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let settled = false;
    const fail = (err) => {
      if (settled) return; settled = true;
      try { c.end(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    c.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      finish(prompts.map(() => password || ''));
    });
    c.on('ready', () => {
      c.sftp((err, s) => {
        if (err) return fail(new Error(`Logged in, but the server refused SFTP: ${err.message}`));
        conn = c; sftp = s;
        s.realpath('.', (err2, home) => {
          settled = true;
          resolve({ home: err2 ? '/' : home });
        });
      });
    });
    c.on('error', fail);
    c.on('close', () => {
      if (conn === c) { conn = null; sftp = null; send('ssh:closed'); }
    });
    try { c.connect(cfg); } catch (err) { fail(err); }
  });
}

// Turn a handshake timeout into something actionable by checking what is on the port.
async function explain(err, host, port) {
  if (!/Timed out while waiting for handshake/i.test(err.message)) return err;
  const banner = await new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let data = '';
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(8000, () => done(data ? { data } : { timeout: true, connected: sock.connecting === false }));
    sock.on('data', (d) => { data += d.toString('latin1'); if (data.includes('\n')) done({ data }); });
    sock.on('error', (e) => done({ error: e.message }));
  });
  let why;
  if (banner.error) why = `Could not reach ${host}:${port} (${banner.error}). Check the host name, that you're on the right network/VPN, and that a firewall isn't blocking it.`;
  else if (banner.timeout && !banner.connected) why = `No response from ${host}:${port} — the connection never opened. Usually a firewall dropping traffic, a wrong IP, or a VPN that isn't connected.`;
  else if (banner.timeout) why = `${host}:${port} accepted the connection but never said anything. That's usually not an SSH server on this port (or a proxy/firewall in between). Check the port number.`;
  else if (!banner.data.startsWith('SSH-')) why = `${host}:${port} is not an SSH server — it answered with:\n${banner.data.slice(0, 120).trim()}\nCheck the port number.`;
  else why = `The SSH server (${banner.data.trim()}) answered but the secure handshake didn't finish in time. The server may be overloaded or using algorithms this app doesn't support.`;
  return new Error(`Connection timed out.\n\n${why}`);
}

ipcMain.handle('ssh:disconnect', () => { disconnect(); });

// ---------- Saved profiles (never stores passwords/passphrases) ----------

ipcMain.handle('profiles:list', () => readJson('profiles.json', []));
ipcMain.handle('profiles:save', (_e, profile) => {
  const list = readJson('profiles.json', []).filter((p) => p.name !== profile.name);
  const { password, passphrase, ...safe } = profile;
  list.push(safe);
  list.sort((a, b) => a.name.localeCompare(b.name));
  writeJson('profiles.json', list);
  return list;
});
ipcMain.handle('profiles:delete', (_e, name) => {
  const list = readJson('profiles.json', []).filter((p) => p.name !== name);
  writeJson('profiles.json', list);
  return list;
});

ipcMain.handle('dialog:pickKey', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose private key',
    defaultPath: path.join(os.homedir(), '.ssh'),
    properties: ['openFile', 'showHiddenFiles'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:pickFolder', async (_e, start) => {
  const r = await dialog.showOpenDialog(win, {
    defaultPath: start || os.homedir(),
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

// ---------- Remote filesystem ----------

function requireSftp() {
  if (!sftp) throw new Error('Not connected');
  return sftp;
}
const p = (fn) => new Promise((res, rej) => fn((err, v) => (err ? rej(err) : res(v))));

ipcMain.handle('remote:list', async (_e, dir) => {
  const s = requireSftp();
  const items = await p((cb) => s.readdir(dir, cb));
  const out = await Promise.all(items.map(async (it) => {
    let isDir = it.attrs.isDirectory();
    const isLink = it.attrs.isSymbolicLink();
    if (isLink) {
      try { isDir = (await p((cb) => s.stat(path.posix.join(dir, it.filename), cb))).isDirectory(); } catch {}
    }
    return {
      name: it.filename,
      isDir,
      isLink,
      size: it.attrs.size,
      mtime: it.attrs.mtime * 1000,
    };
  }));
  return out;
});

ipcMain.handle('remote:mkdir', async (_e, dir) => { await p((cb) => requireSftp().mkdir(dir, cb)); });
ipcMain.handle('remote:rename', async (_e, from, to) => { await p((cb) => requireSftp().rename(from, to, cb)); });
ipcMain.handle('remote:delete', async (_e, target, isDir) => {
  const s = requireSftp();
  const rm = async (t, d) => {
    if (!d) return p((cb) => s.unlink(t, cb));
    const kids = await p((cb) => s.readdir(t, cb));
    for (const k of kids) await rm(path.posix.join(t, k.filename), k.attrs.isDirectory());
    return p((cb) => s.rmdir(t, cb));
  };
  await rm(target, isDir);
});

// ---------- Local filesystem ----------

ipcMain.handle('local:home', () => {
  const dl = path.join(os.homedir(), 'Downloads');
  return fs.existsSync(dl) ? dl : os.homedir();
});

ipcMain.handle('local:list', async (_e, dir) => {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      const st = await fs.promises.stat(full);
      out.push({ name: ent.name, isDir: st.isDirectory(), isLink: ent.isSymbolicLink(), size: st.size, mtime: st.mtimeMs });
    } catch { /* broken link / no permission */ }
  }
  return out;
});
ipcMain.handle('local:mkdir', async (_e, dir) => { await fs.promises.mkdir(dir); });
ipcMain.handle('local:reveal', (_e, target) => shell.showItemInFolder(target));
ipcMain.handle('local:trash', async (_e, target) => { await shell.trashItem(target); });

// ---------- Transfers ----------

async function remoteWalk(s, root) {
  // returns [{rel, isDir, size}] for a remote directory tree
  const out = [];
  const walk = async (dir, rel) => {
    const items = await p((cb) => s.readdir(dir, cb));
    for (const it of items) {
      const r = rel ? `${rel}/${it.filename}` : it.filename;
      if (it.attrs.isDirectory()) { out.push({ rel: r, isDir: true }); await walk(path.posix.join(dir, it.filename), r); }
      else out.push({ rel: r, isDir: false, size: it.attrs.size });
    }
  };
  await walk(root, '');
  return out;
}

async function localWalk(root) {
  const out = [];
  const walk = async (dir, rel) => {
    for (const ent of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const r = rel ? path.join(rel, ent.name) : ent.name;
      const full = path.join(dir, ent.name);
      const st = await fs.promises.stat(full);
      if (st.isDirectory()) { out.push({ rel: r, isDir: true }); await walk(full, r); }
      else out.push({ rel: r, isDir: false, size: st.size });
    }
  };
  await walk(root, '');
  return out;
}

async function uniqueLocalPath(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let i = 1; ; i++) {
    const cand = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
}

function makeProgress(id, name, total) {
  let done = 0;
  let last = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - last < 120) return;
    last = now;
    send('transfer:progress', { id, name, done, total });
  };
  return {
    add(n) { done += n; report(false); },
    finish() { done = total; report(true); },
  };
}

const fastGet = (s, from, to, onStep) => p((cb) => s.fastGet(from, to, { step: onStep }, cb));
const fastPut = (s, from, to, onStep) => p((cb) => s.fastPut(from, to, { step: onStep }, cb));

// Download remote items into a local folder.
ipcMain.handle('transfer:download', async (_e, remotePaths, localDir) => {
  const s = requireSftp();
  for (const rp of remotePaths) {
    const id = ++transferSeq;
    const name = path.posix.basename(rp);
    send('transfer:start', { id, name, direction: 'down' });
    try {
      const st = await p((cb) => s.stat(rp, cb));
      if (st.isDirectory()) {
        const dest = await uniqueLocalPath(path.join(localDir, name));
        const tree = await remoteWalk(s, rp);
        const total = tree.reduce((a, t) => a + (t.size || 0), 0);
        const prog = makeProgress(id, name, total);
        await fs.promises.mkdir(dest, { recursive: true });
        for (const t of tree) {
          const lp = path.join(dest, ...t.rel.split('/'));
          if (t.isDir) { await fs.promises.mkdir(lp, { recursive: true }); continue; }
          let prev = 0;
          await fastGet(s, path.posix.join(rp, t.rel), lp, (x) => { prog.add(x - prev); prev = x; });
        }
        prog.finish();
        send('transfer:done', { id, name, dest });
      } else {
        const dest = await uniqueLocalPath(path.join(localDir, name));
        const prog = makeProgress(id, name, st.size);
        let prev = 0;
        await fastGet(s, rp, dest, (x) => { prog.add(x - prev); prev = x; });
        prog.finish();
        send('transfer:done', { id, name, dest });
      }
    } catch (err) {
      send('transfer:error', { id, name, error: err.message });
    }
  }
});

// Upload local items into a remote folder.
ipcMain.handle('transfer:upload', async (_e, localPaths, remoteDir) => {
  const s = requireSftp();
  const exists = async (rp) => { try { await p((cb) => s.stat(rp, cb)); return true; } catch { return false; } };
  for (const lp of localPaths) {
    const id = ++transferSeq;
    const name = path.basename(lp);
    send('transfer:start', { id, name, direction: 'up' });
    try {
      const st = await fs.promises.stat(lp);
      let dest = path.posix.join(remoteDir, name);
      if (await exists(dest)) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', buttons: ['Skip', 'Overwrite'], defaultId: 0, cancelId: 0,
          message: `"${name}" already exists on the server.`, detail: dest,
        });
        if (response === 0) { send('transfer:error', { id, name, error: 'Skipped' }); continue; }
      }
      if (st.isDirectory()) {
        const tree = await localWalk(lp);
        const total = tree.reduce((a, t) => a + (t.size || 0), 0);
        const prog = makeProgress(id, name, total);
        try { await p((cb) => s.mkdir(dest, cb)); } catch {}
        for (const t of tree) {
          const rp = path.posix.join(dest, ...t.rel.split(path.sep));
          if (t.isDir) { try { await p((cb) => s.mkdir(rp, cb)); } catch {} continue; }
          let prev = 0;
          await fastPut(s, path.join(lp, t.rel), rp, (x) => { prog.add(x - prev); prev = x; });
        }
        prog.finish();
      } else {
        const prog = makeProgress(id, name, st.size);
        let prev = 0;
        await fastPut(s, lp, dest, (x) => { prog.add(x - prev); prev = x; });
        prog.finish();
      }
      send('transfer:done', { id, name, dest });
    } catch (err) {
      send('transfer:error', { id, name, error: err.message });
    }
  }
});
