const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browserBar', {
  command: (name, value) => ipcRenderer.send('browser:command', name, value),
  onState: (fn) => ipcRenderer.on('browser:state', (_event, state) => fn(state)),
});
