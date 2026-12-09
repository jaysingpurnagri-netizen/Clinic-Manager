const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clinicAPI', {
  isElectron: true,
  isTvDisplayOnly: true,
  getBootstrapState: () => ipcRenderer.invoke('clinic:getBootstrapState'),
  getConfig: () => ipcRenderer.invoke('clinic:getConfig'),
  getQueueState: (visitDate) => ipcRenderer.invoke('clinic:getQueueState', visitDate),
  getTvPrefs: () => ipcRenderer.invoke('clinic:getTvPrefs'),
  setTvPrefs: (patch) => ipcRenderer.invoke('clinic:setTvPrefs', patch),
  onQueueUpdated: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('clinic:queueUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:queueUpdated', handler);
  },
  onConfigUpdated: (callback) => {
    const handler = (_event, cfg) => callback(cfg);
    ipcRenderer.on('clinic:configUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:configUpdated', handler);
  },
  onTvAnnounce: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('clinic:tvAnnounce', handler);
    return () => ipcRenderer.removeListener('clinic:tvAnnounce', handler);
  },
});
