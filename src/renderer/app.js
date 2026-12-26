/* global api */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const MIME_REMOTE = 'application/x-sftpdrop-remote';
const MIME_LOCAL = 'application/x-sftpdrop-local';

let authType = 'password';
let currentProfile = null;

// ---------- helpers ----------
const fmtSize = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '');
const posixJoin = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);
const posixDirname = (p) => {
  if (p === '/' || !p.includes('/')) return '/';
  const d = p.replace(/\/+$/, '').split('/').slice(0, -1).join('/');
  return d || '/';
};
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function prompt(title, value = '') {
  return new Promise((resolve) => {
    const modal = $('#modal');
    $('#modalTitle').textContent = title;
    const input = $('#modalInput');
    input.value = value;
    modal.classList.remove('hidden');
    input.focus(); input.select();
    const done = (v) => { modal.classList.add('hidden'); $('#modalForm').onsubmit = null; $('#modalCancel').onclick = null; resolve(v); };
    $('#modalForm').onsubmit = (e) => { e.preventDefault(); done(input.value.trim() || null); };
    $('#modalCancel').onclick = () => done(null);
  });
}

// ---------- connect screen ----------
function setAuth(type) {
  authType = type;
  $$('.seg button').forEach((b) => b.classList.toggle('active', b.dataset.auth === type));
  $$('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== type));
}
$$('.seg button').forEach((b) => b.addEventListener('click', () => setAuth(b.dataset.auth)));

$('#btnPickKey').addEventListener('click', async () => {
  const f = await api.pickKey();
  if (f) $('#keyPath').value = f;
});

async function renderProfiles(list) {
  list = list || (await api.profiles());
  const ul = $('#profileList');
  ul.innerHTML = list.length ? '' : '<li class="hint">No saved servers yet.</li>';
  for (const p of list) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="meta"><div>${escapeHtml(p.name)}</div><div>${escapeHtml(p.username)}@${escapeHtml(p.host)}:${p.port}</div></div><button class="del" title="Delete">✕</button>`;
    li.addEventListener('click', () => fillProfile(p));
    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      renderProfiles(await api.deleteProfile(p.name));
    });
    ul.appendChild(li);
  }
}

function fillProfile(p) {
  $('#host').value = p.host; $('#port').value = p.port; $('#username').value = p.username;
  $('#keyPath').value = p.keyPath || '';
  $('#password').value = ''; $('#passphrase').value = '';
  $('#profileName').value = p.name; $('#saveProfile').checked = false;
  setAuth(p.authType || 'password');
  (p.authType === 'key' ? $('#passphrase') : p.authType === 'password' ? $('#password') : $('#btnConnect')).focus();
}

$('#connectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const opts = {
    host: $('#host').value.trim(),
    port: Number($('#port').value) || 22,
    username: $('#username').value.trim(),
    authType,
    password: $('#password').value,
    keyPath: $('#keyPath').value.trim(),
    passphrase: $('#passphrase').value,
  };
  const errBox = $('#connectError');
  errBox.classList.add('hidden');
  const btn = $('#btnConnect');
  btn.disabled = true; btn.textContent = 'Connecting…';
  try {
    const { home } = await api.connect(opts);
    if ($('#saveProfile').checked) {
      const name = $('#profileName').value.trim() || `${opts.username}@${opts.host}`;
      renderProfiles(await api.saveProfile({ ...opts, name }));
    }
    $('#password').value = ''; $('#passphrase').value = '';
    currentProfile = opts;
    await enterBrowser(home);
  } catch (err) {
    errBox.textContent = cleanErr(err);
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false; btn.textContent = 'Connect';
  }
});

function cleanErr(err) {
  const m = String(err && err.message ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  if (/All configured authentication methods failed/i.test(m)) return 'Authentication failed — check the username, password or key.';
  if (/ENOTFOUND/.test(m)) return 'Host not found.';
  if (/Connection lost before handshake/i.test(m)) return 'The server closed the connection before SSH started — this port probably isn\'t an SSH server. Check the port number.';
  if (/ECONNREFUSED/.test(m)) return 'Connection refused — is SSH running on that port?';
  if (/passphrase/i.test(m)) return 'The key is encrypted — enter its passphrase (or the passphrase is wrong).';
  return m;
}

$('#btnDisconnect').addEventListener('click', async () => { await api.disconnect(); leaveBrowser(); });
api.on('ssh:closed', () => { leaveBrowser('Connection closed by server.'); });

function leaveBrowser(msg) {
  $('#browserView').classList.add('hidden');
  $('#connectView').classList.remove('hidden');
  $('#btnDisconnect').classList.add('hidden');
  const s = $('#status'); s.textContent = 'Not connected'; s.classList.remove('on');
  if (msg) { const e = $('#connectError'); e.textContent = msg; e.classList.remove('hidden'); }
}

// ---------- file panes ----------
class Pane {
  constructor(root, kind) {
    this.root = root;
    this.kind = kind; // 'local' | 'remote'
    this.list = $('.list', root);
    this.pathInput = $('.path', root);
    this.cwd = null;
    this.items = [];
    this.selected = new Set();
    this.anchor = null;

    this.pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.open(this.pathInput.value.trim()); });
    $$('.tools button', root).forEach((b) => b.addEventListener('click', () => this.action(b.dataset.act)));
    this.list.addEventListener('click', (e) => { if (e.target === this.list) this.select(null); });
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.setupDrop();
  }

  join(name) { return this.kind === 'remote' ? posixJoin(this.cwd, name) : api.path.join(this.cwd, name); }
  parent() { return this.kind === 'remote' ? posixDirname(this.cwd) : api.path.dirname(this.cwd); }

  async open(dir) {
    try {
      const items = this.kind === 'remote' ? await api.remoteList(dir) : await api.localList(dir);
      items.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      this.cwd = dir;
      this.items = items.filter((i) => i.name !== '.' && i.name !== '..');
      this.selected.clear();
      this.anchor = null;
      this.pathInput.value = dir;
      this.render();
    } catch (err) {
      this.pathInput.value = this.cwd || '';
      alert(`Cannot open ${dir}\n\n${cleanErr(err)}`);
    }
  }
  refresh() { return this.open(this.cwd); }

  render() {
    this.list.innerHTML = '';
    if (!this.items.length) {
      this.list.innerHTML = `<div class="empty">${this.kind === 'remote' ? 'Empty folder — drop files here to upload' : 'Empty folder — drop server files here to download'}</div>`;
      return;
    }
    const frag = document.createDocumentFragment();
    this.items.forEach((it, idx) => {
      const row = document.createElement('div');
      row.className = 'item' + (this.selected.has(it.name) ? ' sel' : '');
      row.draggable = true;
      row.dataset.idx = idx;
      const icon = it.isDir ? '📁' : '📄';
      row.innerHTML = `<span class="name">${icon} ${escapeHtml(it.name)}${it.isLink ? ' ↪' : ''}</span><span class="size">${it.isDir ? '—' : fmtSize(it.size)}</span><span class="date">${fmtDate(it.mtime)}</span>`;
      row.addEventListener('click', (e) => this.clickRow(e, idx));
      row.addEventListener('dblclick', () => { if (it.isDir) this.open(this.join(it.name)); else if (this.kind === 'remote') this.downloadSelection([it.name]); });
      row.addEventListener('dragstart', (e) => this.dragStart(e, idx));
      if (it.isDir) this.setupFolderDrop(row, it);
      frag.appendChild(row);
    });
    this.list.appendChild(frag);
  }

  clickRow(e, idx) {
    const name = this.items[idx].name;
    if (e.shiftKey && this.anchor != null) {
      const [a, b] = [this.anchor, idx].sort((x, y) => x - y);
      if (!e.metaKey) this.selected.clear();
      for (let i = a; i <= b; i++) this.selected.add(this.items[i].name);
    } else if (e.metaKey) {
      this.selected.has(name) ? this.selected.delete(name) : this.selected.add(name);
      this.anchor = idx;
    } else {
      this.selected = new Set([name]);
      this.anchor = idx;
    }
    this.paintSelection();
    this.list.focus();
  }
  select(name) { this.selected = new Set(name ? [name] : []); this.paintSelection(); }
  paintSelection() { $$('.item', this.list).forEach((r) => r.classList.toggle('sel', this.selected.has(this.items[r.dataset.idx].name))); }

  dragStart(e, idx) {
    const name = this.items[idx].name;
    if (!this.selected.has(name)) { this.selected = new Set([name]); this.paintSelection(); }
    const paths = [...this.selected].map((n) => this.join(n));
    e.dataTransfer.setData(this.kind === 'remote' ? MIME_REMOTE : MIME_LOCAL, JSON.stringify(paths));
    e.dataTransfer.effectAllowed = 'copy';
  }

  // Which drops this pane accepts.
  accepts(dt) {
    const t = [...dt.types];
    if (this.kind === 'local') return t.includes(MIME_REMOTE);
    return t.includes(MIME_LOCAL) || t.includes('Files');
  }

  async handleDrop(dt, targetDir) {
    if (this.kind === 'local') {
      const paths = JSON.parse(dt.getData(MIME_REMOTE) || '[]');
      if (paths.length) await api.download(paths, targetDir);
    } else {
      let paths = [];
      const internal = dt.getData(MIME_LOCAL);
      if (internal) paths = JSON.parse(internal);
      else paths = [...dt.files].map((f) => api.pathForFile(f)).filter(Boolean);
      if (paths.length) await api.upload(paths, targetDir);
    }
    // Refresh this pane if we wrote into the folder it's showing.
    if (targetDir === this.cwd) this.refresh();
  }

  setupDrop() {
    let depth = 0;
    this.root.addEventListener('dragenter', (e) => { if (!this.accepts(e.dataTransfer)) return; depth++; this.root.classList.add('drop-target'); });
    this.root.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; this.root.classList.remove('drop-target'); } });
    this.root.addEventListener('dragover', (e) => { if (this.accepts(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    this.root.addEventListener('drop', (e) => {
      depth = 0; this.root.classList.remove('drop-target');
      if (!this.accepts(e.dataTransfer)) return;
      e.preventDefault();
      this.handleDrop(e.dataTransfer, this.cwd);
    });
  }

  setupFolderDrop(row, it) {
    row.addEventListener('dragover', (e) => { if (this.accepts(e.dataTransfer)) row.classList.add('drop-into'); });
    row.addEventListener('dragleave', () => row.classList.remove('drop-into'));
    row.addEventListener('drop', (e) => {
      row.classList.remove('drop-into');
      if (!this.accepts(e.dataTransfer)) return;
      e.preventDefault(); e.stopPropagation();
      this.root.classList.remove('drop-target');
      this.handleDrop(e.dataTransfer, this.join(it.name));
    });
  }

  async action(act) {
    if (act === 'up') return this.open(this.parent());
    if (act === 'refresh') return this.refresh();
    if (act === 'mkdir') {
      const name = await prompt('New folder name');
      if (!name) return;
      try {
        await (this.kind === 'remote' ? api.remoteMkdir(this.join(name)) : api.localMkdir(this.join(name)));
        this.refresh();
      } catch (err) { alert(cleanErr(err)); }
    }
    if (act === 'choose') {
      const d = await api.pickFolder(this.cwd);
      if (d) this.open(d);
    }
    if (act === 'download') {
      if (!this.selected.size) return alert('Select one or more files on the server first.');
      this.downloadSelection([...this.selected]);
    }
  }

  async downloadSelection(names) {
    await api.download(names.map((n) => this.join(n)), localPane.cwd);
    localPane.refresh();
  }

  async onKey(e) {
    if (e.key === 'Enter' && this.selected.size === 1) {
      const it = this.items.find((i) => this.selected.has(i.name));
      if (it && it.isDir) this.open(this.join(it.name));
    } else if (e.key === 'Backspace' && e.metaKey && this.selected.size) {
      const names = [...this.selected];
      const where = this.kind === 'remote' ? 'permanently from the server' : 'to the Trash';
      if (!confirm(`Delete ${names.length} item(s) ${where}?\n\n${names.join('\n')}`)) return;
      for (const n of names) {
        const it = this.items.find((i) => i.name === n);
        try {
          if (this.kind === 'remote') await api.remoteDelete(this.join(n), it.isDir);
          else await api.localTrash(this.join(n));
        } catch (err) { alert(`${n}: ${cleanErr(err)}`); }
      }
      this.refresh();
    } else if (e.key === 'a' && e.metaKey) {
      e.preventDefault();
      this.selected = new Set(this.items.map((i) => i.name)); this.paintSelection();
    } else if (e.key === 'ArrowUp' && e.metaKey) {
      this.open(this.parent());
    }
  }
}

const localPane = new Pane($('#localPane'), 'local');
const remotePane = new Pane($('#remotePane'), 'remote');

async function enterBrowser(home) {
  $('#connectView').classList.add('hidden');
  $('#browserView').classList.remove('hidden');
  $('#btnDisconnect').classList.remove('hidden');
  const label = `${currentProfile.username}@${currentProfile.host}`;
  const s = $('#status'); s.textContent = label; s.classList.add('on');
  $('#remoteTitle').textContent = currentProfile.host;
  if (!localPane.cwd) await localPane.open(await api.localHome());
  await remotePane.open(home);
}

// Stop the window from navigating when a file is dropped outside a pane.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// ---------- transfers ----------
const rows = new Map();
api.on('transfer:start', ({ id, name, direction }) => {
  const li = document.createElement('li');
  li.innerHTML = `<span>${direction === 'down' ? '⬇︎' : '⬆︎'}</span><span class="tname">${escapeHtml(name)}</span><div class="bar"><div></div></div><span class="tstate">Starting…</span>`;
  li.dataset.dir = direction;
  $('#transferList').prepend(li);
  rows.set(id, li);
});
api.on('transfer:progress', ({ id, done, total }) => {
  const li = rows.get(id); if (!li) return;
  const pct = total ? Math.min(100, (done / total) * 100) : 100;
  $('.bar div', li).style.width = `${pct}%`;
  $('.tstate', li).textContent = `${fmtSize(done)} / ${fmtSize(total)}`;
});
api.on('transfer:done', ({ id, dest }) => {
  const li = rows.get(id); if (!li) return;
  li.classList.add('done');
  $('.bar div', li).style.width = '100%';
  $('.tstate', li).textContent = 'Done';
  if (li.dataset.dir === 'down') {
    const n = $('.tname', li); n.classList.add('link'); n.title = 'Show in Finder';
    n.addEventListener('click', () => api.localReveal(dest));
    localPane.refresh();
  } else {
    remotePane.refresh();
  }
});
api.on('transfer:error', ({ id, error }) => {
  const li = rows.get(id); if (!li) return;
  li.classList.add('err');
  $('.tstate', li).textContent = error === 'Skipped' ? 'Skipped' : 'Failed';
  li.title = error;
});
$('#btnClearTransfers').addEventListener('click', () => {
  for (const [id, li] of rows) if (li.classList.contains('done') || li.classList.contains('err')) { li.remove(); rows.delete(id); }
});

renderProfiles();
$('#host').focus();
