'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('subtool', {
  onState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('mixer:state', listener);
    return () => ipcRenderer.removeListener('mixer:state', listener);
  },
  onLevels: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_e, levels) => callback(levels);
    ipcRenderer.on('mixer:levels', listener);
    return () => ipcRenderer.removeListener('mixer:levels', listener);
  },
  sendCommand: (command) => ipcRenderer.send('mixer:command', command),
});
