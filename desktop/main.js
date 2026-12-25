import { app, BrowserWindow, Menu, session, desktopCapturer, shell, ipcMain, nativeImage, dialog, safeStorage, systemPreferences } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { allowsPermission, disableChromiumFeatures, isAppURL, isExternalURL, screenRecordingPermissionError } from './security.js';
import { CredentialVault } from './credentials.js';
import { contextMenuItems } from './context-menu.js';

disableChromiumFeatures(app.commandLine);

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(here, '..', 'web');
const iconPath = app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(here, 'build', 'icon.png');
const SMOKE = process.argv.includes('--smoke');
const MAIN_WINDOW = { width: 1180, height: 760, minWidth: 380, minHeight: 560 };
const PICKER_WINDOW = { width: 760, height: 560 };
const THUMBNAIL_SIZE = { width: 320, height: 180 };
const CRASH_LOOP_MS = 10_000;
const { THEMES, DEFAULT_THEME } = await import(pathToFileURL(path.join(webRoot, 'app', 'theme-data.js')).href);
const HOOK_MOUSE_BUTTON_FROM_DOM = { 3: 4, 4: 5 };
const HOOK_KEY_NAME_FROM_DOM = {
  ControlLeft: 'Ctrl',
  ControlRight: 'CtrlRight',
  ShiftLeft: 'Shift',
  ShiftRight: 'ShiftRight',
  AltLeft: 'Alt',
  AltRight: 'AltRight',
  MetaLeft: 'Meta',
  MetaRight: 'MetaRight',
};
// Keys that the hook reports and has no names for.
const HOOK_CODE_FROM_DOM = { Pause: 0x0e45, IntlBackslash: 0x0e46, ContextMenu: 0x0e5d };
const HOOK_NUM_LOCK_OFF = 0xee00;
// The same keys as TYPING_PATTERN in web/app/app.js.
const TYPING_KEY = /^(Key|Digit|Numpad|Space|Backquote|Minus|Equal|Bracket|Semicolon|Quote|Comma|Period|Slash|Backslash|Enter|Backspace)/;

let mainWindow = null;

function usePortableDataFolder() {
  // An AppImage runs from a temporary folder, and says where the file itself is.
  const besideExecutable = process.env.PORTABLE_EXECUTABLE_DIR ?? (app.isPackaged ? path.dirname(process.env.APPIMAGE ?? process.execPath) : null);
  if (!besideExecutable) {
    return;
  }
  const dataDir = path.join(besideExecutable, 'data');
  if (!process.env.PORTABLE_EXECUTABLE_DIR && !fs.existsSync(dataDir)) {
    return;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  app.setPath('userData', dataDir);
  app.setPath('sessionData', dataDir);
}

function configureBridgeEnvironment() {
  process.env.NO_OPEN = '1';
  process.env.PORT ??= '8789';
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a fixed port between 1 and 65535 so Mutter can retain its settings.');
  }
}

async function startBridge() {
  const bridgeUrl = pathToFileURL(path.join(webRoot, 'bridge', 'server.mjs')).href;
  const { ready } = await import(bridgeUrl);
  return ready;
}

async function listCaptureSources() {
  const options = { thumbnailSize: THUMBNAIL_SIZE, fetchWindowIcons: true };
  if (process.platform !== 'linux' || process.env.WAYLAND_DISPLAY) {
    return desktopCapturer.getSources({ ...options, types: ['screen', 'window'] });
  }
  const screens = await desktopCapturer.getSources({ ...options, types: ['screen'] });
  const windows = await desktopCapturer.getSources({ ...options, types: ['window'] });
  return [...screens, ...windows];
}

function installScreenPicker(url) {
  session.defaultSession.setDisplayMediaRequestHandler(
    async (request, callback) => {
      if (!mainWindow || request.frame !== mainWindow.webContents.mainFrame || !isAppURL(request.frame?.url, url)) {
        callback(null);
        return;
      }
      if (process.platform === 'darwin' && screenRecordingPermissionError(systemPreferences.getMediaAccessStatus('screen'))) {
        callback(null);
        return;
      }
      let streams = null;
      try {
        const sources = await listCaptureSources();
        // PipeWire returns the one source already selected in the system portal.
        // Asking again can show an unnamed source classified as a window even
        // when the user selected a monitor.
        const portalSelection = process.platform === 'linux' && process.env.WAYLAND_DISPLAY && sources.length === 1;
        const chosen = portalSelection ? sources[0] : await pickSource(sources);
        if (chosen) {
          streams = { video: chosen };
          if (request.audioRequested && process.platform === 'win32') {
            // Windows loopback capture fails the entire request when there is
            // no playback device (for example a VM or a disconnected headset).
            // Audio is optional: preserve screen video on those machines.
            const hasOutput = await mainWindow.webContents.executeJavaScript(`
              new Promise(resolve => {
                const timer = setTimeout(() => resolve(false), 1500);
                navigator.mediaDevices.enumerateDevices().then(devices => {
                  clearTimeout(timer);
                  resolve(devices.some(device => device.kind === 'audiooutput'));
                }, () => { clearTimeout(timer); resolve(false); });
              })
            `).catch(() => false);
            if (hasOutput) streams.audio = 'loopback';
          }
        }
      } catch (error) {
        console.warn(`Screen capture unavailable: ${error.message}`);
      }
      // Electron's callback is single-use, even when argument conversion throws.
      // Omit unsupported audio entirely instead of passing audio: undefined.
      // A null response denies capture. An empty object throws in Electron and
      // leaves the renderer waiting when the picker is canceled or unavailable.
      callback(streams);
    },
    { useSystemPicker: true }
  );
}

// Electron's own menu, without Close and Reload. Ctrl+W and Ctrl+R are easy to
// press by mistake, and both would end the call.
function createApplicationMenu() {
  const isMac = process.platform === 'darwin';
  return Menu.buildFromTemplate([
    { role: isMac ? 'appMenu' : 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }],
    },
    isMac ? { role: 'windowMenu' } : { label: 'Window', submenu: [{ role: 'minimize' }] },
  ]);
}

function createMainWindow(url) {
  const window = new BrowserWindow({
    ...MAIN_WINDOW,
    title: 'Mutter',
    backgroundColor: THEMES[DEFAULT_THEME].dark.bg,
    autoHideMenuBar: true,
    show: false,
    icon: nativeImage.createFromPath(iconPath),
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: true, offscreen: SMOKE, preload: path.join(here, 'preload.cjs') },
  });
  window.once('ready-to-show', () => {
    if (!SMOKE) {
      window.show();
    }
  });
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isExternalURL(target)) shell.openExternal(target).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame || !isAppURL(event.url, url)) {
      event.preventDefault();
      if (event.isMainFrame && isExternalURL(event.url)) shell.openExternal(event.url).catch(() => {});
    }
  });
  window.webContents.on('will-redirect', (event, target) => {
    if (!isAppURL(target, url)) event.preventDefault();
  });
  window.webContents.on('context-menu', (_event, params) => {
    const items = contextMenuItems(params);
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  // A crashed page leaves an empty window that nothing but a restart fixes.
  // Load it again, unless it crashed right after the last time.
  let crashedAt = -Infinity;
  window.webContents.on('render-process-gone', (_event, { reason }) => {
    console.warn(`The page stopped: ${reason}`);
    const isLooping = Date.now() - crashedAt < CRASH_LOOP_MS;
    crashedAt = Date.now();
    if (!isLooping) window.reload();
  });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents === window.webContents && allowsPermission(permission, details.requestingUrl, contents.getURL(), url, details.isMainFrame));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    contents === window.webContents && allowsPermission(permission, origin, contents.getURL(), url, details.isMainFrame)
  );
  window.on('closed', () => {
    mainWindow = null;
  });
  return window;
}

async function runSmokeCheck(window, url) {
  console.log(`smoke: bridge up at ${url}`);
  console.log(`smoke: userData ${app.getPath('userData')}`);
  const title = await window.webContents.executeJavaScript('document.title');
  const hasMark = await window.webContents.executeJavaScript(`!!document.querySelector('#railHome svg')`);
  console.log(`smoke: window loaded "${title}", brand mark ${hasMark ? 'present' : 'MISSING'}`);
  if (process.env.MUTTER_SMOKE_STORAGE) {
    const previous = await window.webContents.executeJavaScript(`localStorage.getItem('mutter.smoke')`);
    console.log(`smoke: previous storage ${JSON.stringify(previous)}`);
    await window.webContents.executeJavaScript(`localStorage.setItem('mutter.smoke', ${JSON.stringify(process.env.MUTTER_SMOKE_STORAGE)})`);
    await session.defaultSession.flushStorageData();
  }
  app.quit();
}

function hookKeysFor(code, UiohookKey) {
  if (!code || code.startsWith('Mouse')) {
    return [];
  }
  const name = HOOK_KEY_NAME_FROM_DOM[code] ?? code.replace(/^Key|^Digit/, '');
  const key = HOOK_CODE_FROM_DOM[code] ?? UiohookKey[name];
  if (key === undefined) return [];
  // The same key of the number pad has another code while Num Lock is off.
  return /^Numpad(\d|Decimal)$/.test(code) ? [key, HOOK_NUM_LOCK_OFF | key] : [key];
}

function hookMouseButtonFor(code) {
  const match = /^Mouse(\d)$/.exec(code ?? '');
  return match ? (HOOK_MOUSE_BUTTON_FROM_DOM[Number(match[1])] ?? null) : null;
}

async function installGlobalPushToTalk(window) {
  // libuiohook can terminate the native process when XOpenDisplay fails;
  // JavaScript's try/catch cannot recover from that in a Wayland-only session.
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    console.log('push to talk from other windows unavailable: no X11 display');
    return;
  }
  let hook;
  try {
    hook = await import('uiohook-napi');
  } catch (error) {
    console.log(`push to talk from other windows unavailable: ${error.message}`);
    return;
  }
  const { uIOhook, UiohookKey } = hook;
  const bound = { keys: [], mouseButton: null, pressed: false };
  const readBinding = async () => {
    const [code, mode] = await window.webContents
      .executeJavaScript('window.mutter ? [mutter.settings.pttKey, mutter.settings.transmitMode] : []')
      .catch(() => []);
    // With voice activity the default key is still Space, and it must not open
    // the mic for every space typed in another program.
    const isTyping = mode !== 'ptt' && TYPING_KEY.test(code);
    bound.keys = isTyping ? [] : hookKeysFor(code, UiohookKey);
    bound.mouseButton = hookMouseButtonFor(code);
  };
  const press = (pressed) => {
    if (bound.pressed === pressed || window.isDestroyed() || (pressed && window.isFocused())) {
      return;
    }
    bound.pressed = pressed;
    window.webContents.executeJavaScript(`window.mutter?.audio.setPTT(${pressed})`).catch(() => {});
  };
  uIOhook.on('keydown', (event) => {
    if (bound.keys.includes(event.keycode)) {
      press(true);
    }
  });
  uIOhook.on('keyup', (event) => {
    if (bound.keys.includes(event.keycode)) {
      press(false);
    }
  });
  uIOhook.on('mousedown', (event) => {
    if (bound.mouseButton !== null && event.button === bound.mouseButton) {
      press(true);
    }
  });
  uIOhook.on('mouseup', (event) => {
    if (bound.mouseButton !== null && event.button === bound.mouseButton) {
      press(false);
    }
  });
  // The page lets go by itself on blur. Forgetting the press on focus instead
  // would lose a mouse button released outside the window: the page never sees it.
  window.on('blur', () => {
    bound.pressed = false;
    readBinding();
  });
  window.webContents.on('did-finish-load', readBinding);
  try {
    uIOhook.start();
  } catch (error) {
    console.log(`push to talk from other windows unavailable: ${error.message}`);
    return;
  }
  app.on('will-quit', () => uIOhook.stop());
  await readBinding();
}

function describeSource(source) {
  return {
    id: source.id,
    name: source.name,
    kind: source.id.startsWith('screen') ? 'screen' : 'window',
    thumb: source.thumbnail.toDataURL(),
    icon: source.appIcon?.isEmpty() === false ? source.appIcon.toDataURL() : null,
  };
}

async function pickSource(sources) {
  const selected = await mainWindow.webContents.executeJavaScript(`({
    theme: document.documentElement.dataset.theme,
    appearance: document.documentElement.dataset.appearance
  })`);
  const theme = Object.hasOwn(THEMES, selected?.theme) ? selected.theme : DEFAULT_THEME;
  const appearance = selected?.appearance === 'light' ? 'light' : 'dark';
  const pickerURL = new URL('/app/picker.html', mainWindow.webContents.getURL()).href;
  return new Promise((resolve) => {
    const picker = new BrowserWindow({
      ...PICKER_WINDOW,
      parent: mainWindow,
      modal: true,
      show: false,
      resizable: false,
      title: 'Share your screen',
      backgroundColor: THEMES[theme][appearance].surface,
      autoHideMenuBar: true,
      webPreferences: { preload: path.join(here, 'picker-preload.cjs'), contextIsolation: true, sandbox: true },
    });
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      ipcMain.removeListener('picker:choose', onChoose);
      resolve(value);
      if (!picker.isDestroyed()) {
        picker.close();
      }
    };
    const onChoose = (event, id) => {
      if (event.sender === picker.webContents) finish(sources.find((source) => source.id === id) ?? null);
    };
    ipcMain.on('picker:choose', onChoose);
    picker.on('closed', () => finish(null));
    picker.webContents.once('did-finish-load', () => {
      picker.webContents.send('picker:setup', { sources: sources.map(describeSource), theme, appearance });
      picker.show();
    });
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    picker.webContents.on('will-navigate', (event) => event.preventDefault());
    picker.loadURL(pickerURL).catch(() => finish(null));
  });
}

usePortableDataFolder();

const ownsInstanceLock = app.requestSingleInstanceLock();
if (!ownsInstanceLock) {
  app.quit();
}
if (SMOKE) {
  app.disableHardwareAcceleration();
  console.log('smoke: waiting for Electron');
}

app.whenReady().then(async () => {
  if (!ownsInstanceLock) return;
  if (SMOKE) console.log('smoke: Electron ready');
  configureBridgeEnvironment();
  const url = await startBridge();
  const vault = new CredentialVault(path.join(app.getPath('userData'), 'credentials.enc'), {
    available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
    encrypt: value => safeStorage.encryptString(value),
    decrypt: value => safeStorage.decryptString(value),
  });
  const validateSender = event => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !isAppURL(event.senderFrame.url, url)) {
      throw new Error('Invalid request from outside the Mutter app frame');
    }
  };
  ipcMain.handle('mutter:credentials:read', event => {
    validateSender(event);
    try { return vault.read(); } catch { return { available: false, error: 'Saved passwords are unavailable. Unlock secure storage and reopen Mutter.' }; }
  });
  ipcMain.handle('mutter:credentials:write', (event, value) => {
    validateSender(event);
    vault.write(value);
  });
  if (process.platform === 'darwin') {
    ipcMain.handle('mutter:screen:permission-error', event => {
      validateSender(event);
      return screenRecordingPermissionError(systemPreferences.getMediaAccessStatus('screen'));
    });
  }
  installScreenPicker(url);
  Menu.setApplicationMenu(createApplicationMenu());
  mainWindow = createMainWindow(url);
  await mainWindow.loadURL(url);
  if (SMOKE) {
    await runSmokeCheck(mainWindow, url);
    return;
  }
  installGlobalPushToTalk(mainWindow);
}).catch(error => {
  console.error(`Mutter could not start: ${error.message}`);
  if (!SMOKE) dialog.showErrorBox('Mutter could not start', error.code === 'EADDRINUSE'
    ? `Local port ${process.env.PORT} is already in use. Close the other process using this port and try again.`
    : error.message);
  app.exit(1);
});

app.on('second-instance', () => {
  if (!mainWindow) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
});
app.on('window-all-closed', () => app.quit());
