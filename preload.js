const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ctfToastAPI', {
  getInitialState: () => ipcRenderer.invoke('state:get'),
  setToastApiEnabled: (enabled) => ipcRenderer.invoke('api:set-enabled', enabled),
  setToastApiPort: (port) => ipcRenderer.invoke('api:set-port', port),
  previewToastApiExample: (address) => ipcRenderer.invoke('api:preview-example', address),
  copyToastApiExample: (address) => ipcRenderer.invoke('api:copy-example', address),
  sendToast: (payload) => ipcRenderer.send('toast:send', payload),
  clearAllToasts: () => ipcRenderer.send('toast:clear'),
  updateSettings: (partial) => ipcRenderer.send('settings:update', partial),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  copyFlag: (historyId, flag) => ipcRenderer.invoke('flag:copy', { historyId, flag }),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  deleteHistoryItem: (historyId) => ipcRenderer.send('history:delete-item', historyId),
  resizeToastRegion: (height) => ipcRenderer.send('toast:resize-region', height),
  reportActiveCount: (count) => ipcRenderer.send('toast:count-report', count),
  collapseMenu: () => ipcRenderer.send('menu:collapse'),
  expandMenu: (tabName) => ipcRenderer.send('menu:expand', tabName),
  hideToTray: () => ipcRenderer.send('menu:hide-to-tray'),
  resetPositions: () => ipcRenderer.send('menu:reset-pos'),
  dragStart: () => ipcRenderer.send('menu:drag-start'),
  dragMove: () => ipcRenderer.send('menu:drag-move'),
  dragEnd: () => ipcRenderer.send('menu:drag-end'),
  requestQuit: () => ipcRenderer.send('app:request-quit'),

  onToastShow: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('toast:show', handler);
    return () => ipcRenderer.removeListener('toast:show', handler);
  },
  onToastClearAll: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('toast:clear-all', handler);
    return () => ipcRenderer.removeListener('toast:clear-all', handler);
  },
  onCopiedSync: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('toast:copied-sync', handler);
    return () => ipcRenderer.removeListener('toast:copied-sync', handler);
  },
  onSettingsSync: (callback) => {
    const handler = (_event, settings) => callback(settings);
    ipcRenderer.on('settings:sync', handler);
    return () => ipcRenderer.removeListener('settings:sync', handler);
  },
  onHistorySync: (callback) => {
    const handler = (_event, items) => callback(items);
    ipcRenderer.on('history:sync', handler);
    return () => ipcRenderer.removeListener('history:sync', handler);
  },
  onCountUpdate: (callback) => {
    const handler = (_event, count) => callback(count);
    ipcRenderer.on('toast:count', handler);
    return () => ipcRenderer.removeListener('toast:count', handler);
  },
  onMorph: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('menu:morph', handler);
    return () => ipcRenderer.removeListener('menu:morph', handler);
  },
  onDock: (callback) => {
    const handler = (_event, edge) => callback(edge);
    ipcRenderer.on('menu:dock', handler);
    return () => ipcRenderer.removeListener('menu:dock', handler);
  },
  onBadges: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('menu:badges', handler);
    return () => ipcRenderer.removeListener('menu:badges', handler);
  },
  onPulse: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('menu:pulse', handler);
    return () => ipcRenderer.removeListener('menu:pulse', handler);
  },
  onSwitchTab: (callback) => {
    const handler = (_event, tabName) => callback(tabName);
    ipcRenderer.on('control:switch-tab', handler);
    return () => ipcRenderer.removeListener('control:switch-tab', handler);
  }
});
