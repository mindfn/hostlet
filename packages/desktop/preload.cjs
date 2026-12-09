// The console's only way to the shell: open a link in the built-in browser. Nothing of Node or Electron is exposed.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hostletDesktop', {
  openView: (url) => ipcRenderer.invoke('desktop:open-view', String(url)),
});
