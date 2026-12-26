const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('subtool', {
  onUpdateData: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('compare:update-data', listener);
    return () => ipcRenderer.removeListener('compare:update-data', listener);
  },
  sendCommand: (command) => ipcRenderer.send('compare:command', command)
});
