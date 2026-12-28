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
  openView: (url) => ipcRenderer.invoke('desktop:open-view', String(url)),
  pasteImage: time => {
    if (time == null || time !== pasteTime || performance.now() - time > 1000 || !document.hasFocus()) return null;
    cancelPaste();
    return ipcRenderer.invoke('desktop:paste-image');
  },
});
