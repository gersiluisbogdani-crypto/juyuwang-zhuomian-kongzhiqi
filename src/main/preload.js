const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('remoteDesktop', {
  hostStart: (options) => ipcRenderer.invoke('host:start', options),
  hostStop: () => ipcRenderer.invoke('host:stop'),
  connect: (options) => ipcRenderer.invoke('client:connect', options),
  disconnect: () => ipcRenderer.invoke('client:disconnect'),
  loadHostPreferences: () => ipcRenderer.invoke('host:preferences-load'),
  saveHostPreferences: (preferences) => ipcRenderer.invoke('host:preferences-save', preferences),
  kickClient: () => ipcRenderer.invoke('host:kick-client'),
  sendFile: (side) => ipcRenderer.invoke('file:send', side),
  sendDroppedFile: (side, filePath) => ipcRenderer.invoke('file:send-path', side, filePath),
  cancelFileTransfer: (side) => ipcRenderer.invoke('file:cancel', side),
  getDroppedFilePath: (file) => webUtils.getPathForFile(file),
  diagnoseConnection: (options) => ipcRenderer.invoke('client:diagnose', options),
  scanLan: (options) => ipcRenderer.invoke('lan:scan', options),
  listCaptureSources: () => ipcRenderer.invoke('host:capture-sources'),
  getCaptureSettings: () => ipcRenderer.invoke('host:capture-settings'),
  sendHostSignal: (signal) => ipcRenderer.send('host:signal', signal),
  sendClientSignal: (signal) => ipcRenderer.send('client:signal', signal),
  sendMouse: (event) => ipcRenderer.send('client:mouse', event),
  sendKeyboard: (event) => ipcRenderer.send('client:keyboard', event),
  sendShortcut: (event) => ipcRenderer.send('client:shortcut', event),
  onFrame: (handler) => {
    const listener = (_event, frame) => handler(frame);
    ipcRenderer.on('client:frame', listener);
    return () => ipcRenderer.removeListener('client:frame', listener);
  },
  onClientStatus: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on('client:status', listener);
    return () => ipcRenderer.removeListener('client:status', listener);
  },
  onHostStatus: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on('host:status', listener);
    return () => ipcRenderer.removeListener('host:status', listener);
  },
  onHostSignal: (handler) => {
    const listener = (_event, signal) => handler(signal);
    ipcRenderer.on('host:signal', listener);
    return () => ipcRenderer.removeListener('host:signal', listener);
  },
  onClientSignal: (handler) => {
    const listener = (_event, signal) => handler(signal);
    ipcRenderer.on('client:signal', listener);
    return () => ipcRenderer.removeListener('client:signal', listener);
  },
  onFileStatus: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on('file:status', listener);
    return () => ipcRenderer.removeListener('file:status', listener);
  },
  onLanHosts: (handler) => {
    const listener = (_event, hosts) => handler(hosts);
    ipcRenderer.on('lan:hosts', listener);
    return () => ipcRenderer.removeListener('lan:hosts', listener);
  }
});
