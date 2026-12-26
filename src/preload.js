const { contextBridge, ipcRenderer, webUtils } = require('electron');
const path = require('path');

const invoke = (ch, ...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('api', {
  connect: (opts) => invoke('ssh:connect', opts),
  disconnect: () => invoke('ssh:disconnect'),

  profiles: () => invoke('profiles:list'),
  saveProfile: (p) => invoke('profiles:save', p),
  deleteProfile: (name) => invoke('profiles:delete', name),
  pickKey: () => invoke('dialog:pickKey'),
  pickFolder: (start) => invoke('dialog:pickFolder', start),

  remoteList: (dir) => invoke('remote:list', dir),
  remoteMkdir: (dir) => invoke('remote:mkdir', dir),
  remoteRename: (a, b) => invoke('remote:rename', a, b),
  remoteDelete: (t, isDir) => invoke('remote:delete', t, isDir),

  localHome: () => invoke('local:home'),
  localList: (dir) => invoke('local:list', dir),
  localMkdir: (dir) => invoke('local:mkdir', dir),
  localReveal: (t) => invoke('local:reveal', t),
  localTrash: (t) => invoke('local:trash', t),

  download: (remotePaths, localDir) => invoke('transfer:download', remotePaths, localDir),
  upload: (localPaths, remoteDir) => invoke('transfer:upload', localPaths, remoteDir),

  // Path of a file dropped from Finder (File.path was removed in recent Electron).
  pathForFile: (file) => webUtils.getPathForFile(file),

  path: { join: (...a) => path.join(...a), dirname: (a) => path.dirname(a), sep: path.sep },

  on: (ch, fn) => {
    const allowed = ['transfer:start', 'transfer:progress', 'transfer:done', 'transfer:error', 'ssh:closed'];
    if (!allowed.includes(ch)) return;
    ipcRenderer.on(ch, (_e, payload) => fn(payload));
  },
});
