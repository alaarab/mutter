const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mutterCredentials', {
  read: () => ipcRenderer.invoke('mutter:credentials:read'),
  write: value => ipcRenderer.invoke('mutter:credentials:write', value),
});

if (process.platform === 'darwin') {
  contextBridge.exposeInMainWorld('mutterScreenCapture', {
    takePermissionError: () => ipcRenderer.invoke('mutter:screen:permission-error'),
  });
}
if (process.platform === 'win32') {
  contextBridge.exposeInMainWorld('mutterScreenCapture', { restrictOwnAudio: true });
}
