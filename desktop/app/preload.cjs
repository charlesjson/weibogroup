const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('server', {
  state: () => ipcRenderer.invoke('server:command', 'state'),
  connect: (address) => ipcRenderer.invoke('server:command', 'connect', address),
  settings: () => ipcRenderer.invoke('server:command', 'settings'),
  reload: () => ipcRenderer.invoke('server:command', 'reload'),
  onState: (callback) => ipcRenderer.on('server:state', (_event, state) => callback(state)),
});
