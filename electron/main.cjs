const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, session, shell } = require('electron');
const { existsSync, mkdirSync, mkdtempSync, rmdirSync } = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { openStore } = require('./store.cjs');
const { createRoomGeneration } = require('./room-generation.cjs');
const { MAX_TEXT, UserError, requireInput, id, text, providerInput, roomInput } = require('./input.cjs');

const projectDir = path.join(__dirname, '..');
const dataDir = path.join(app.isPackaged ? path.dirname(process.execPath) : projectDir, 'data');
const rendererDir = path.join(projectDir, 'renderer');
const page = path.join(rendererDir, 'index.html');
const pageUrl = pathToFileURL(page).href;
const appName = 'FeinChat Rooms';
const appId = 'personal.feinchat.rooms';
const canvasColors = { light: '#edeae3', dark: '#202628' };

let window;
let store;
let generation;
let quitting = false;

app.setName(appName);
app.setAppUserModelId(appId);
app.commandLine.appendSwitch('lang', 'en-US');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');

function setLocalPaths() {
  mkdirSync(dataDir, { recursive: true });
  // Try creating an entry even when all subdirectories already exist.
  rmdirSync(mkdtempSync(path.join(dataDir, '.write-')));
  for (const [name, relative] of Object.entries({
    appData: '', userData: 'chromium', sessionData: 'session', crashDumps: 'crashes', temp: 'tmp',
  })) {
    const directory = path.join(dataDir, relative);
    mkdirSync(directory, { recursive: true });
    app.setPath(name, directory);
  }
  const logs = path.join(dataDir, 'logs');
  mkdirSync(logs, { recursive: true });
  app.setAppLogsPath(logs);
  process.env.TEMP = app.getPath('temp');
  process.env.TMP = app.getPath('temp');
  app.commandLine.appendSwitch('log-file', path.join(logs, 'chromium.log'));
  app.commandLine.appendSwitch('disk-cache-dir', path.join(app.getPath('sessionData'), 'Cache'));
}

function showFatal(message) {
  dialog.showErrorBox(appName, message);
  app.quit();
}

function openHttpsLink(value) {
  const error = 'Only HTTPS links without credentials can be opened.';
  requireInput(typeof value === 'string' && value.length <= 2048 &&
    /^https:\/\/[^/?#@\s]+(?:[/?#]|$)/i.test(value) && !/[\s\\\u0000-\u001f\u007f]/u.test(value), error);
  const url = URL.parse(value);
  requireInput(url?.protocol === 'https:' && url.hostname && !url.username && !url.password &&
    url.href.length <= 2048, error);
  return shell.openExternal(url.href);
}

function installIpc() {
  const snapshot = () => ({ ...store.roomSnapshot(), ...generation.state() });
  function existingRoom(value) {
    const room = store.room(id(value));
    requireInput(room, 'Room not found.');
    return room;
  }
  function editableRoom(value) {
    const room = existingRoom(value);
    requireInput(generation.state().running?.roomId !== room.id, 'Stop the cycle in this room first.');
    return room;
  }
  function existingProvider(value) {
    const provider = store.provider(id(value));
    requireInput(provider, 'Connection not found.');
    return provider;
  }
  const tailId = (value) => value === null ? null : id(value);
  const confirmation = (value) => {
    requireInput(typeof value === 'boolean');
    return value;
  };
  const messageText = (value) => text(value, MAX_TEXT, 'Message', { trim: false });

  const commands = {
    read: () => {},
    'appearance:theme': ({ theme }) => {
      requireInput(theme === 'light' || theme === 'dark', 'Choose a light or dark theme.');
      store.setTheme(theme);
      nativeTheme.themeSource = theme;
      window.setBackgroundColor(canvasColors[theme]);
    },
    'room:read': ({ roomId }) => {
      const details = store.roomDetails(id(roomId));
      requireInput(details, 'Room not found.');
      return details;
    },
    'room:create': ({ room }) => store.createRoom(roomInput(room)),
    'room:update': ({ roomId, room }) => store.updateRoom(editableRoom(roomId).id, roomInput(room)),
    'room:branch': ({ roomId, messageId }) => store.branchRoom(editableRoom(roomId).id, id(messageId)),
    'room:select': ({ roomId }) => store.selectRoom(existingRoom(roomId).id),
    'room:rename': ({ roomId, title }) => store.renameRoom(existingRoom(roomId).id, text(title, 120, 'Room name')),
    'room:pin': ({ roomId, pinned }) => store.pinRoom(existingRoom(roomId).id, confirmation(pinned)),
    'room:delete': ({ roomId, confirmed }) => {
      requireInput(confirmation(confirmed), 'Confirm room deletion.');
      store.deleteRoom(editableRoom(roomId).id);
    },
    'provider:save': ({ provider }) => {
      const config = providerInput(provider);
      const active = generation.state().running;
      const room = active && store.room(active.roomId);
      requireInput(!room?.participants.some((participant) => participant.connectionId === config.id),
        'Stop the cycle before changing a connection it uses.');
      return store.saveProvider(config);
    },
    'provider:default': ({ providerId }) => {
      const provider = existingProvider(providerId);
      requireInput(provider.apiKey, 'Enter an API key for the default connection.');
      store.setDefaultProvider(provider.id);
    },
    'message:add': ({ roomId, lastId, content }) => {
      const room = editableRoom(roomId);
      requireInput(store.roomTailId(room.id) === tailId(lastId), 'The room history has changed. Try again.');
      store.appendUserMessage(room.id, messageText(content));
    },
    'message:edit-last': ({ roomId, messageId, content }) =>
      store.editLastRoomMessage(editableRoom(roomId).id, id(messageId), messageText(content)),
    'message:delete-last': ({ roomId, messageId, confirmed }) => {
      requireInput(confirmation(confirmed), 'Confirm message deletion.');
      store.deleteLastRoomMessage(editableRoom(roomId).id, id(messageId));
    },
    'message:copy': ({ content }) =>
      clipboard.writeText(text(content, MAX_TEXT, 'Message', { trim: false, optional: true })),
    'link:open': ({ url }) => openHttpsLink(url),
    'generation:start': ({ roomId, lastId, turns, content }) => generation.start(existingRoom(roomId).id, {
      lastId: tailId(lastId), turns, content: content === undefined ? null : messageText(content),
    }),
    'generation:retry': ({ roomId, messageId, confirmed }) =>
      generation.retry(existingRoom(roomId).id, id(messageId), confirmation(confirmed)),
    'generation:stop': ({ roomId, cycleId }) => generation.stop(id(roomId), id(cycleId)),
  };

  const operationErrors = {
    'message:copy': 'Could not copy text to the clipboard.',
    'link:open': 'Could not open the link in your browser.',
  };
  ipcMain.handle('feinchat-rooms:request', async (event, command, args = {}) => {
    if (quitting || !window || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame || event.senderFrame?.url !== pageUrl ||
      typeof command !== 'string' || !Object.hasOwn(commands, command) || !args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: 'Operation unavailable.' };
    }
    try {
      const value = commands[command](args);
      if (command === 'message:copy' || command === 'link:open') {
        await value;
        return { ok: true };
      }
      if (command === 'room:read') return { ok: true, room: value };
      return { ok: true, state: snapshot(), savedProviderId: command === 'provider:save' ? value : undefined };
    } catch (error) {
      const message = operationErrors[command] ??
        'Could not complete the operation. Check write access to the data folder and available disk space.';
      return { ok: false, error: error instanceof UserError ? error.message : message };
    }
  });
}

function isLocalRendererFile(url) {
  try {
    const relative = path.relative(rendererDir, fileURLToPath(url));
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

async function start() {
  await app.whenReady();
  const database = path.join(dataDir, 'feinchat-rooms.sqlite3');
  const legacyDatabase = path.join(dataDir, 'feinchat.sqlite3');
  store = openStore(!existsSync(database) && existsSync(legacyDatabase) ? legacyDatabase : database);
  const theme = store.theme();
  nativeTheme.themeSource = theme;
  const windowFailure = 'The room window stopped. Reopen FeinChat Rooms to continue from saved history.';
  generation = createRoomGeneration(store, (event) => {
    if (quitting || !window || window.isDestroyed()) return;
    const roomId = event.roomId ?? event.message?.roomId ?? event.running?.roomId;
    if (roomId && event.message?.status !== 'streaming') {
      try {
        event = { ...event, room: store.roomDetails(roomId) };
      } catch {
        // The committed message update can still be delivered without the room snapshot.
      }
    }
    try {
      window.webContents.send('feinchat-rooms:generation', event);
    } catch {
      showFatal(windowFailure);
    }
  }, () => {
    if (!quitting) showFatal('Could not save the response to SQLite. Check the data folder and available disk space.');
  });
  installIpc();
  const browserSession = session.defaultSession;
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  browserSession.on('will-download', (event) => event.preventDefault());
  browserSession.webRequest.onBeforeRequest((request, respond) => respond({ cancel: !isLocalRendererFile(request.url) }));

  Menu.setApplicationMenu(null);
  window = new BrowserWindow({
    title: appName,
    width: 1120,
    height: 780,
    minWidth: 660,
    minHeight: 500,
    show: false,
    icon: path.join(projectDir, 'assets', 'icon.ico'),
    backgroundColor: canvasColors[theme],
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.on('render-process-gone', (_event, details) => {
    if (quitting || !window || window.isDestroyed()) return;
    if (details.reason === 'clean-exit') app.quit();
    else showFatal(windowFailure);
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { window = null; });
  await window.loadFile(page);
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  quitting = true;
  generation?.close();
});
app.on('will-quit', () => store?.close());
app.on('second-instance', () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});

try {
  setLocalPaths();
  if (app.requestSingleInstanceLock()) {
    void start().catch((error) => showFatal(error instanceof UserError ? error.message :
      'Could not open the FeinChat Rooms window or database. Check the application files, access to the data folder, and available disk space.'));
  } else {
    app.quit();
  }
} catch {
  showFatal(`Could not prepare the folder for writing:\n${dataDir}\nMove FeinChat Rooms to a writable folder.`);
}
