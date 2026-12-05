const { contextBridge, ipcRenderer } = require('electron');

const request = (command, args) => ipcRenderer.invoke('feinchat-rooms:request', command, args);

contextBridge.exposeInMainWorld('feinchatRooms', {
  read: () => request('read'),
  setTheme: (theme) => request('appearance:theme', { theme }),
  readRoom: (roomId) => request('room:read', { roomId }),
  createRoom: (room) => request('room:create', { room }),
  updateRoom: (roomId, room) => request('room:update', { roomId, room }),
  branchRoom: (roomId, messageId) => request('room:branch', { roomId, messageId }),
  selectRoom: (roomId) => request('room:select', { roomId }),
  renameRoom: (roomId, title) => request('room:rename', { roomId, title }),
  pinRoom: (roomId, pinned) => request('room:pin', { roomId, pinned }),
  deleteRoom: (roomId, confirmed) => request('room:delete', { roomId, confirmed }),
  saveProvider: (provider) => request('provider:save', { provider }),
  setDefaultProvider: (providerId) => request('provider:default', { providerId }),
  addMessage: (args) => request('message:add', args),
  editLastMessage: (roomId, messageId, content) => request('message:edit-last', { roomId, messageId, content }),
  deleteLastMessage: (roomId, messageId, confirmed) => request('message:delete-last', { roomId, messageId, confirmed }),
  copy: (content) => request('message:copy', { content }),
  openLink: (url) => request('link:open', { url }),
  start: (args) => request('generation:start', args),
  retry: (roomId, messageId, confirmed) => request('generation:retry', { roomId, messageId, confirmed }),
  stop: (roomId, cycleId) => request('generation:stop', { roomId, cycleId }),
  onGeneration: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('feinchat-rooms:generation', listener);
    return () => ipcRenderer.removeListener('feinchat-rooms:generation', listener);
  },
});
