// Nothing of Node or Electron is exposed to the page.
const { contextBridge, ipcRenderer } = require('electron');

// The isolated world sees the actual paste (keyboard or menu). A script cannot arm this
// one-shot read by dispatching a ClipboardEvent or by claiming it has user activation.
let pasteTime = null;
function cancelPaste() { pasteTime = null; }
window.addEventListener('paste', event => {
  cancelPaste();
  const data = event.clipboardData;
  if (!event.isTrusted || event.target?.id !== 'hl-input' || event.target.disabled || !data || data.files.length > 1) return;
  const file = data.files[0];
  if (!file || (file.type && !file.type.startsWith('image/'))) {
    if (!data.types.some(type => type.startsWith('image/')) &&
        !Array.from(data.items).some(item => item.kind === 'file' && item.type.startsWith('image/'))) return;
    if (!file && data.getData('text/plain')) return;
  }
  pasteTime = event.timeStamp;
}, true);
for (const type of ['copy', 'cut', 'blur']) window.addEventListener(type, cancelPaste);
navigator.clipboard?.addEventListener?.('clipboardchange', cancelPaste);

contextBridge.exposeInMainWorld('hostletDesktop', {
  browser: {
    getState: () => ipcRenderer.invoke('desktop:browser:get-state'),
    onState: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_event, state) => listener(state);
      ipcRenderer.on('desktop:browser:state', handler);
      return () => ipcRenderer.removeListener('desktop:browser:state', handler);
    },
    onFocusRequest: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on('desktop:browser:focus', handler);
      return () => ipcRenderer.removeListener('desktop:browser:focus', handler);
    },
    open: (opts) => ipcRenderer.invoke('desktop:browser:open', opts),
    navigate: (opts) => ipcRenderer.invoke('desktop:browser:navigate', opts),
    back: (opts) => ipcRenderer.invoke('desktop:browser:back', opts),
    forward: (opts) => ipcRenderer.invoke('desktop:browser:forward', opts),
    reload: (opts) => ipcRenderer.invoke('desktop:browser:reload', opts),
    close: (opts) => ipcRenderer.invoke('desktop:browser:close', opts),
    dock: (opts) => ipcRenderer.invoke('desktop:browser:dock', opts),
    setBounds: (opts) => ipcRenderer.invoke('desktop:browser:set-bounds', opts),
    park: (opts) => ipcRenderer.invoke('desktop:browser:park', opts),
    freeze: (opts) => ipcRenderer.invoke('desktop:browser:freeze', opts),
    popOut: (opts) => ipcRenderer.invoke('desktop:browser:pop-out', opts),
    dockBack: (opts) => ipcRenderer.invoke('desktop:browser:dock-back', opts),
    openInNormalTab: (opts) => ipcRenderer.invoke('desktop:browser:open-normal', opts),
    toggleDevTools: (opts) => ipcRenderer.invoke('desktop:browser:devtools', opts),
    openExternal: (opts) => ipcRenderer.invoke('desktop:browser:external', opts),
    setActiveTopic: (opts) => ipcRenderer.invoke('desktop:browser:active-topic', opts),
  },
  pasteImage: time => {
    if (time == null || time !== pasteTime || performance.now() - time > 1000 || !document.hasFocus()) return null;
    cancelPaste();
    return ipcRenderer.invoke('desktop:paste-image');
  },
});
