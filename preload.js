const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => ipcRenderer.on(channel, (_e, payload) => cb(payload));

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  readSound: (id) => ipcRenderer.invoke('sound:read', id),
  updateSound: (id, patch) => ipcRenderer.invoke('sound:update', id, patch),
  deleteSound: (id) => ipcRenderer.invoke('sound:delete', id),
  importSounds: () => ipcRenderer.invoke('sound:import'),
  voicemodInstalled: () => ipcRenderer.invoke('voicemod:installed'),
  voicemodList: () => ipcRenderer.invoke('voicemod:list'),
  voicemodRead: (id) => ipcRenderer.invoke('voicemod:read', id),
  voicemodImport: (picks, pictures) => ipcRenderer.invoke('voicemod:import', picks, pictures),
  onVoicemodProgress: on('voicemod-progress'),
  suspendHotkeys: (on) => ipcRenderer.invoke('hotkeys:suspend', on),
  firstRunCable: () => ipcRenderer.invoke('firstrun:cable'),
  firstRunExtension: () => ipcRenderer.invoke('firstrun:extension'),
  shareLinks: (ids) => ipcRenderer.invoke('share:links', ids),
  parseShare: (text) => ipcRenderer.invoke('share:parse', text),
  runShareImport: (indices) => ipcRenderer.invoke('share:run', indices),
  onShareOpen: on('share-open'),
  onShareProgress: on('share-progress'),
  exportDiscord: (id) => ipcRenderer.invoke('sound:export-discord', id),
  openExtensionStore: () => ipcRenderer.invoke('extension:store'),
  setupExtension: () => ipcRenderer.invoke('extension:setup'),
  installStreamDeck: () => ipcRenderer.invoke('streamdeck:install'),
  readThumb: (id) => ipcRenderer.invoke('sound:thumb', id),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateReady: on('update-ready'),
  installCable: () => ipcRenderer.invoke('cable:install'),
  installTools: () => ipcRenderer.invoke('tools:install'),
  onState: on('state'),
  onTrigger: on('trigger'),
  onStopAll: on('stop-all'),
  onToast: on('toast')
});
