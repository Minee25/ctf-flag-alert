const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, clipboard, dialog, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { productName: APP_NAME } = require('./package.json');
const { PORT: TOAST_API_PORT, createToastApi, getToastApiAddresses } = require('./toast-api.js');

app.setName(APP_NAME);
const DATA_DIR = path.join(__dirname, 'data');
const PROFILE_DIR = path.join(DATA_DIR, 'electron-profile');
const SETTINGS_FILE = path.join(DATA_DIR, 'ctf-toast-settings-v3.json');
const HISTORY_FILE = path.join(DATA_DIR, 'ctf-toast-history.json');
const FLAG_LOG_FILE = path.join(DATA_DIR, 'ctf-toast-flags.jsonl');
const INBOX_DIR = path.join(DATA_DIR, 'inbox');
const PROCESSED_DIR = path.join(DATA_DIR, 'processed');
const REJECTED_DIR = path.join(DATA_DIR, 'rejected');
const MAX_HISTORY = 200;
const DEMO_FLAG_PATTERN = /^FLAG\{ctf_toast_demo_0[1-6]\}$/;

const PILL_WIDTH = 240;
const PILL_HEIGHT = 48;
const DOCKED_PILL_WIDTH = 268;
const DOCK_DELAY = 250;
const DOCK_DISTANCE = 3;
const UNDOCK_DISTANCE = 18;
const DOCK_EDGES = ['top', 'bottom', 'left', 'right'];
const MENU_WIDTH = 368;
const MENU_HEIGHT = 640;
const MENU_EXPAND_MS = 320;
const MENU_COLLAPSE_MS = 270;

const DEFAULT_SETTINGS = {
  mode: 'stack',
  pos: 'pos-bottom-right',
  duration: 0,
  copiedDuration: 3000,
  apiEnabled: true,
  apiPort: TOAST_API_PORT,
  collapsed: true,
  hiddenToTray: false,
  dockEdge: 'top',
  anchorCenterX: null,
  anchorTopY: null
};

let settings = { ...DEFAULT_SETTINGS };
let history = [];
const loggedFlags = new Map();
const handledInboxFiles = new Set();
let toastWindow = null;
let toastRendererReady = false;
const pendingToasts = [];
let menuWindow = null;
let tray = null;
let inboxTimer = null;
let lastInboxError = null;
let isQuitting = false;
let isConfirmingQuit = false;
let isConfirmingRemoval = false;
let toastApi = null;
let changingToastApi = false;
let toastApiError = '';
let activeToastCount = 0;
let historySeq = 1;
let menuResizeTimer = null;
let dragSession = null;

function configureDataDirectory() {
  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    app.setPath('userData', PROFILE_DIR);
    app.setPath('sessionData', PROFILE_DIR);
    return true;
  } catch (error) {
    dialog.showErrorBox('เปิดโฟลเดอร์ข้อมูลไม่ได้', `${DATA_DIR}\n${error.message}`);
    return false;
  }
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const { dockedTop, ...saved } = parsed;
        const legacyEdge = dockedTop === false ? null : DEFAULT_SETTINGS.dockEdge;
        const savedEdge = Object.hasOwn(saved, 'dockEdge') ? saved.dockEdge : legacyEdge;
        const dockEdge = DOCK_EDGES.includes(savedEdge) ? savedEdge : null;
        settings = {
          ...DEFAULT_SETTINGS,
          ...saved,
          dockEdge,
          apiEnabled: typeof saved.apiEnabled === 'boolean' ? saved.apiEnabled : DEFAULT_SETTINGS.apiEnabled,
          apiPort: isValidApiPort(saved.apiPort) ? saved.apiPort : DEFAULT_SETTINGS.apiPort,
          collapsed: DEFAULT_SETTINGS.collapsed,
          hiddenToTray: false
        };
      }
    }
  } catch (_) {}
}

function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
  } catch (_) {}
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        history = parsed.slice(0, MAX_HISTORY);
        const earlierFlags = new Set();
        for (const item of [...history].reverse()) {
          const key = flagKey(item);
          if (earlierFlags.has(key)) item.duplicate = true;
          earlierFlags.add(key);
        }
      }
    }
  } catch (_) {}
}

function saveHistory() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(0, MAX_HISTORY), null, 2), 'utf8');
  } catch (_) {}
}

function flagKey({ category, title, flag }) {
  return JSON.stringify([String(category).trim().toLowerCase(), String(title).trim().toLowerCase(), flag]);
}

function loadLoggedFlags() {
  let contents;
  try {
    contents = fs.readFileSync(FLAG_LOG_FILE, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not read the flag log:', error.message);
    return;
  }
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (typeof record?.flag === 'string' && typeof record.title === 'string' && typeof record.category === 'string') {
        loggedFlags.set(flagKey(record), record);
      }
    } catch (_) {
      // A partial log entry does not prevent reading valid entries.
    }
  }
}

function getUncopiedCount() {
  return history.filter((item) => !item.copiedFlag).length;
}

function getDefaultAnchor() {
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    centerX: wa.x + Math.round(wa.width * 0.66),
    topY: wa.y
  };
}

function ensureAnchor() {
  if (typeof settings.anchorCenterX !== 'number' || typeof settings.anchorTopY !== 'number') {
    const def = getDefaultAnchor();
    settings.anchorCenterX = def.centerX;
    settings.anchorTopY = def.topY;
  }
}

function getTargetSize(collapsed, dockEdge, wa) {
  const horizontalDock = dockEdge === 'top' || dockEdge === 'bottom';
  if (collapsed) {
    const width = horizontalDock ? DOCKED_PILL_WIDTH : PILL_WIDTH;
    return { width, height: PILL_HEIGHT };
  }
  return {
    width: Math.min(MENU_WIDTH + (horizontalDock ? 32 : 0), Math.max(1, wa.width - 12)),
    height: Math.min(MENU_HEIGHT, Math.max(1, wa.height - 12))
  };
}

function getMenuBounds(centerX, topY, collapsed, dockEdge, wa) {
  const { width, height } = getTargetSize(collapsed, dockEdge, wa);
  const x = centerX - width / 2;
  const margin = 6;
  const maxX = Math.max(wa.x + margin, wa.x + wa.width - width - margin);
  const maxY = Math.max(wa.y + margin, wa.y + wa.height - height - margin);
  const bounds = {
    x: Math.round(Math.min(Math.max(wa.x + margin, x), maxX)),
    y: Math.round(Math.min(Math.max(wa.y + margin, topY), maxY)),
    width: Math.round(width),
    height: Math.round(height)
  };
  if (dockEdge === 'top') bounds.y = wa.y;
  if (dockEdge === 'bottom') bounds.y = wa.y + wa.height - height;
  if (dockEdge === 'left') bounds.x = wa.x;
  if (dockEdge === 'right') bounds.x = wa.x + wa.width - width;
  return bounds;
}

function getBoundsForState(collapsed) {
  ensureAnchor();
  const wa = screen.getPrimaryDisplay().workArea;
  return getMenuBounds(settings.anchorCenterX, settings.anchorTopY, collapsed, settings.dockEdge, wa);
}

function stopMenuResize() {
  clearInterval(menuResizeTimer);
  menuResizeTimer = null;
}

function resizeMenu(collapsed) {
  stopMenuResize();
  const window = menuWindow;
  const target = getBoundsForState(collapsed);
  if (!window.isVisible() || systemPreferences.getAnimationSettings().prefersReducedMotion) {
    window.setBounds(target);
    return;
  }

  const start = window.getBounds();
  if (Object.keys(target).every((key) => start[key] === target[key])) return;
  const startTime = performance.now();
  const duration = collapsed ? MENU_COLLAPSE_MS : MENU_EXPAND_MS;
  menuResizeTimer = setInterval(() => {
    if (window.isDestroyed()) {
      stopMenuResize();
      return;
    }
    const progress = Math.min(1, (performance.now() - startTime) / duration);
    const amount = 1 - (1 - progress) ** 3;
    const interpolate = (from, to) => Math.round(from + (to - from) * amount);
    const x = interpolate(start.x, target.x);
    const y = interpolate(start.y, target.y);
    const right = interpolate(start.x + start.width, target.x + target.width);
    const bottom = interpolate(start.y + start.height, target.y + target.height);
    window.setBounds({ x, y, width: right - x, height: bottom - y });
    if (progress === 1) stopMenuResize();
  }, 16);
}

// Generate a crisp 32x32 PNG Tray icon without external asset files
function createTrayIcon() {
  const size = 32;
  const raw = Buffer.alloc(size * (1 + size * 4));

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - 15.5;
      const dy = y - 15.5;
      const dist = Math.hypot(dx, dy);

      if (dist <= 14) {
        if (dist >= 11.2) {
          const t = (x + y) / (size * 2);
          raw[idx] = Math.round(110 * (1 - t) + 75 * t);
          raw[idx + 1] = Math.round(247 * (1 - t) + 208 * t);
          raw[idx + 2] = Math.round(192 * (1 - t) + 255 * t);
          raw[idx + 3] = 255;
        } else {
          const inPole = x >= 11 && x <= 12 && y >= 9 && y <= 23;
          const inFlag = x >= 13 && x <= 22 && y >= 9 && y <= 16;
          if (inPole || inFlag) {
            raw[idx] = 110;
            raw[idx + 1] = 247;
            raw[idx + 2] = 192;
            raw[idx + 3] = 255;
          } else {
            raw[idx] = 11;
            raw[idx + 1] = 20;
            raw[idx + 2] = 36;
            raw[idx + 3] = 255;
          }
        }
      } else {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
      }
    }
  }

  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);

  return nativeImage.createFromBuffer(png);
}

function getToastWindowBounds(neededHeight) {
  const wa = screen.getPrimaryDisplay().workArea;
  const cardWidth = Math.min(430, Math.max(260, wa.width - 24));
  const width = cardWidth + 16;
  const height = Math.min(wa.height - 16, Math.max(60, Math.ceil(neededHeight)));
  const edgeOffset = 12;

  const isLeft = settings.pos.includes('left');
  const isTop = settings.pos.startsWith('pos-top');

  const x = isLeft ? wa.x + edgeOffset : wa.x + wa.width - width - edgeOffset;
  const y = isTop ? wa.y + edgeOffset : wa.y + wa.height - height - edgeOffset;

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

let lastToastRegionHeight = 0;

function syncOverlayBounds() {
  if (toastWindow && !toastWindow.isDestroyed() && lastToastRegionHeight > 0) {
    toastWindow.setBounds(getToastWindowBounds(lastToastRegionHeight));
  }
  if (menuWindow && !menuWindow.isDestroyed()) {
    stopMenuResize();
    const bounds = getBoundsForState(settings.collapsed);
    menuWindow.setBounds(bounds);
  }
}

function broadcastState() {
  const uncopiedCount = getUncopiedCount();
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.webContents.send('history:sync', history);
    menuWindow.webContents.send('toast:count', activeToastCount);
    menuWindow.webContents.send('menu:badges', {
      activeCount: activeToastCount,
      uncopiedCount
    });
  }
  refreshTrayMenu();
}

function createToastWindow() {
  const bounds = getToastWindowBounds(160);

  const window = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    transparent: true,
    frame: false,
    thickFrame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  toastWindow = window;
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.webContents.on('did-start-loading', () => {
    toastRendererReady = false;
  });
  window.webContents.on('did-finish-load', () => {
    window.webContents.send('settings:sync', settings);
    toastRendererReady = true;
    for (const payload of pendingToasts.splice(0)) {
      window.webContents.send('toast:show', payload);
    }
    readInbox();
  });

  window.once('ready-to-show', () => {
    if (menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible()) {
      menuWindow.moveTop();
    }

    if (history.length === 0) {
      sendToastToOverlay({
        category: 'General Skills',
        title: 'Toast Demo 01',
        flag: 'FLAG{ctf_toast_demo_01}'
      });
      sendToastToOverlay({
        category: 'General Skills',
        title: 'Toast Demo 02',
        flag: 'FLAG{ctf_toast_demo_02}'
      });
    }
  });

  window.webContents.on('render-process-gone', () => {
    toastRendererReady = false;
    if (!isQuitting) {
      window.once('closed', createToastWindow);
      window.destroy();
    }
  });

  window.on('closed', () => {
    toastWindow = null;
    toastRendererReady = false;
    lastToastRegionHeight = 0;
    activeToastCount = 0;
    broadcastState();
  });
  window.loadFile(path.join(__dirname, 'renderer', 'toast.html'));
}

function createMenuWindow() {
  const bounds = getBoundsForState(settings.collapsed);

  const window = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    thickFrame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  menuWindow = window;
  window.setAlwaysOnTop(true, 'screen-saver');
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  window.once('ready-to-show', () => {
    window.webContents.send('settings:sync', settings);
    window.webContents.send('history:sync', history);
    window.webContents.send('toast:count', activeToastCount);
    if (!settings.hiddenToTray) {
      window.showInactive();
      window.moveTop();
    }
  });

  window.webContents.on('render-process-gone', () => {
    if (!isQuitting) {
      window.once('closed', createMenuWindow);
      window.destroy();
    }
  });

  window.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      hideMenuToTray();
    }
  });

  window.on('closed', () => {
    stopMenuResize();
    endMenuDrag();
    menuWindow = null;
  });
  window.loadFile(path.join(__dirname, 'renderer', 'control.html'));
}

function collapseMenu() {
  endMenuDrag();
  settings.collapsed = true;
  settings.hiddenToTray = false;
  saveSettings();

  if (!menuWindow || menuWindow.isDestroyed()) {
    createMenuWindow();
    refreshTrayMenu();
    return;
  }

  resizeMenu(true);
  if (!menuWindow.isVisible()) {
    menuWindow.showInactive();
  }
  menuWindow.setAlwaysOnTop(true, 'screen-saver');
  menuWindow.moveTop();
  menuWindow.webContents.send('menu:morph', { collapsed: true });

  refreshTrayMenu();
}

function expandMenu(tabName = 'history') {
  endMenuDrag();
  settings.collapsed = false;
  settings.hiddenToTray = false;
  saveSettings();

  if (!menuWindow || menuWindow.isDestroyed()) {
    createMenuWindow();
    refreshTrayMenu();
    return;
  }

  if (menuWindow.isMinimized()) menuWindow.restore();
  resizeMenu(false);
  menuWindow.setAlwaysOnTop(true, 'screen-saver');
  menuWindow.show();
  menuWindow.focus();
  menuWindow.moveTop();
  menuWindow.webContents.send('menu:morph', { collapsed: false });
  if (tabName) {
    menuWindow.webContents.send('control:switch-tab', tabName);
  }
  refreshTrayMenu();
}

function hideMenuToTray() {
  endMenuDrag();
  stopMenuResize();
  settings.hiddenToTray = true;
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.hide();
  }
  refreshTrayMenu();
}

async function confirmAndQuit() {
  if (isQuitting || isConfirmingQuit) return;
  isConfirmingQuit = true;

  try {
    const parent = menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible() && !settings.collapsed
      ? menuWindow
      : undefined;

    const uncopied = getUncopiedCount();
    const detailParts = [];
    if (activeToastCount > 0) {
      detailParts.push(`มี Toast กำลังแสดงอยู่ ${activeToastCount} รายการ`);
    }
    if (uncopied > 0) {
      detailParts.push(`มี Flag ที่ยังไม่ได้ Copy ${uncopied} รายการ (ประวัติจะถูกบันทึกไว้)`);
    }
    if (detailParts.length === 0) {
      detailParts.push('ประวัติและตั้งค่าทั้งหมดถูกบันทึกไว้เรียบร้อยแล้ว');
    }

    const result = await dialog.showMessageBox(parent, {
      type: 'question',
      buttons: ['ยกเลิก', 'ปิดโปรแกรม'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'ยืนยันการปิดโปรแกรม',
      message: `ต้องการปิดโปรแกรม ${APP_NAME} ถาวรหรือไม่?`,
      detail: detailParts.join(' • ')
    });

    if (result.response === 1) {
      isQuitting = true;
      app.quit();
    }
  } finally {
    isConfirmingQuit = false;
  }
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip(`${APP_NAME} (กำลังทำงานเบื้องหลัง)`);

  const updateTrayMenu = () => {
    const uncopied = getUncopiedCount();
    const menuIsOpen = menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible() && !settings.collapsed;
    const contextMenu = Menu.buildFromTemplate([
      {
        label: menuIsOpen
          ? 'พับเป็นแถบเล็ก'
          : `เปิดเมนูประวัติ Alert (${history.length}${uncopied > 0 ? ` • ยังไม่ Copy ${uncopied}` : ''})`,
        click: () => (menuIsOpen ? collapseMenu() : expandMenu('history'))
      },
      {
        label: 'เปิดหน้าส่ง Flag',
        click: () => expandMenu('send')
      },
      {
        label: 'แสดงแถบเล็ก',
        click: () => collapseMenu()
      },
      {
        label: 'ซ่อนเมนูไปที่ถาดระบบ',
        enabled: !settings.hiddenToTray,
        click: hideMenuToTray
      },
      {
        label: 'รีเซ็ตตำแหน่งเริ่มต้น',
        click: () => resetMenuPosition()
      },
      { type: 'separator' },
      {
        label: 'ส่ง Toast ตัวอย่าง',
        click: () => {
          sendToastToOverlay({
            category: 'General Skills',
            title: 'Toast Demo 01',
            flag: 'FLAG{ctf_toast_demo_01}'
          });
        }
      },
      {
        label: `ล้าง Toast บนจอ (${activeToastCount})`,
        enabled: activeToastCount > 0,
        click: confirmClearToasts
      },
      { type: 'separator' },
      {
        label: 'ออกจากโปรแกรมถาวร',
        click: () => confirmAndQuit()
      }
    ]);
    tray.setContextMenu(contextMenu);
  };

  updateTrayMenu();
  tray.on('click', () => {
    if (settings.hiddenToTray || settings.collapsed || !menuWindow || !menuWindow.isVisible()) {
      expandMenu('history');
    } else {
      collapseMenu();
    }
  });

  return updateTrayMenu;
}

let refreshTrayMenu = () => {};

function resetMenuPosition() {
  endMenuDrag();
  stopMenuResize();
  const def = getDefaultAnchor();
  settings.anchorCenterX = def.centerX;
  settings.anchorTopY = def.topY;
  settings.dockEdge = DEFAULT_SETTINGS.dockEdge;
  saveSettings();
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.setBounds(getBoundsForState(settings.collapsed));
    menuWindow.webContents.send('menu:dock', settings.dockEdge);
    if (!settings.hiddenToTray) {
      menuWindow.moveTop();
    }
  }
}

function sendToastToOverlay(payload, queueId) {
  const category = String(payload?.category || 'General Skills');
  const title = String(payload?.title || 'Untitled Challenge');
  const flag = String(payload?.flag || 'FLAG{ctf_toast_demo_01}');

  let entry = null;
  let duplicate = false;
  const key = flagKey({ category, title, flag });
  if (payload?.historyId) {
    entry = history.find((item) => item.id === payload.historyId);
    if (!entry) return;
  } else {
    entry = history.find((item) => flagKey(item) === key);
    if (entry && !entry.duplicate) {
      entry.duplicate = true;
      saveHistory();
    }
    entry ||= loggedFlags.get(key);
    duplicate = Boolean(entry);
  }

  if (!entry) {
    const createdAt = Date.now();
    entry = {
      id: queueId || `alert_${createdAt}_${historySeq++}`,
      category,
      title,
      flag,
      createdAt,
      copiedFlag: false,
      copiedAt: null
    };
    if (flag.trim() && !DEMO_FLAG_PATTERN.test(flag)) {
      const record = { id: entry.id, timestamp: new Date(createdAt).toISOString(), category, title, flag };
      fs.appendFileSync(FLAG_LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
      loggedFlags.set(key, record);
    }
    history.unshift(entry);
    if (history.length > MAX_HISTORY) {
      history = history.slice(0, MAX_HISTORY);
    }
    saveHistory();
  }

  const cleanPayload = {
    historyId: entry.id,
    category: entry.category,
    title: entry.title,
    flag: entry.flag,
    copiedFlag: Boolean(entry.copiedFlag),
    duplicate
  };
  if (typeof payload?.duration === 'number' && Number.isFinite(payload.duration)) {
    cleanPayload.duration = payload.duration;
  }

  if (toastRendererReady && toastWindow && !toastWindow.isDestroyed()) {
    toastWindow.webContents.send('toast:show', cleanPayload);
  } else {
    pendingToasts.push(cleanPayload);
  }
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.webContents.send('menu:pulse');
    if (menuWindow.isVisible()) {
      menuWindow.moveTop();
    }
  }
  broadcastState();
}

function markFlagCopied(historyId, flagText) {
  if (flagText) {
    clipboard.writeText(String(flagText));
  }

  const now = Date.now();
  let updatedItem = null;

  if (historyId) {
    updatedItem = history.find((item) => item.id === historyId) || null;
  } else if (flagText) {
    updatedItem = history.find((item) => item.flag === flagText) || null;
  }

  if (updatedItem) {
    updatedItem.copiedFlag = true;
    updatedItem.copiedAt = now;
    saveHistory();
  }

  if (toastWindow && !toastWindow.isDestroyed()) {
    toastWindow.webContents.send('toast:copied-sync', {
      historyId: updatedItem ? updatedItem.id : historyId,
      flag: flagText,
      copiedFlag: true,
      copiedAt: now
    });
  }

  broadcastState();
  return true;
}

async function confirmRemoval({ title, message, detail, confirmButton }) {
  if (isConfirmingRemoval || isConfirmingQuit || isQuitting) return false;
  isConfirmingRemoval = true;

  try {
    const parent = menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible() ? menuWindow : null;
    const options = {
      type: 'warning',
      buttons: ['ยกเลิก', confirmButton],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title,
      message,
      detail
    };
    const result = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
    return result.response === 1 && !isQuitting;
  } catch (error) {
    console.error('Could not confirm removal:', error.message);
    return false;
  } finally {
    isConfirmingRemoval = false;
  }
}

async function confirmClearToasts() {
  if (!activeToastCount && !pendingToasts.length) return;
  const confirmed = await confirmRemoval({
    title: 'ยืนยันการล้าง Toast',
    message: 'ต้องการล้าง Toast ทั้งหมดบนจอหรือไม่?',
    detail: 'รายการ Flag ยังเปิดดูได้จากเมนูประวัติ',
    confirmButton: 'ล้าง Toast'
  });
  if (!confirmed) return;

  pendingToasts.length = 0;
  if (!toastRendererReady || !toastWindow || toastWindow.isDestroyed()) return;
  toastWindow.webContents.send('toast:clear-all');
}

function readInbox() {
  if (!toastRendererReady || isQuitting) return;
  try {
    fs.mkdirSync(INBOX_DIR, { recursive: true });
    const name = fs.readdirSync(INBOX_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort()[0];
    if (!name) {
      lastInboxError = null;
      return;
    }

    const file = path.join(INBOX_DIR, name);
    const content = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    let payload;
    try {
      payload = JSON.parse(content);
    } catch (_) {
      // A malformed file goes to rejected without blocking later submissions.
    }
    const valid = typeof payload?.flag === 'string' && Boolean(payload.flag.trim());
    const destination = valid ? PROCESSED_DIR : REJECTED_DIR;
    fs.mkdirSync(destination, { recursive: true });
    if (valid) {
      const id = `inbox_${name}`;
      if (!handledInboxFiles.has(name) && !history.some((entry) => entry.id === id)) {
        const { category, title, flag, duration } = payload;
        sendToastToOverlay({ category, title, flag, duration }, id);
        handledInboxFiles.add(name);
      }
    }
    fs.renameSync(file, path.join(destination, name));
    handledInboxFiles.delete(name);
    lastInboxError = null;
  } catch (error) {
    if (error.message !== lastInboxError) {
      lastInboxError = error.message;
      console.error('Could not process the flag inbox:', error.message);
    }
  }
}

function isValidApiPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function toastApiState(error = toastApiError) {
  return {
    enabled: Boolean(toastApi),
    autoStart: settings.apiEnabled,
    addresses: getToastApiAddresses(),
    port: settings.apiPort,
    error
  };
}

async function stopToastApi(api = toastApi) {
  if (!api) return;
  if (api === toastApi) toastApi = null;
  const { server } = api;
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function configureToastApi(enabled, port) {
  if (!isValidApiPort(port)) return toastApiState('พอร์ตต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 65535');
  if (changingToastApi || isQuitting) return toastApiState();
  changingToastApi = true;
  try {
    if (!enabled) {
      await stopToastApi();
    } else if (toastApi?.port !== port) {
      const api = createToastApi(DATA_DIR, INBOX_DIR);
      await new Promise((resolve, reject) => {
        api.server.once('error', reject);
        api.server.listen(port, '0.0.0.0', () => {
          api.server.removeListener('error', reject);
          api.server.on('error', (error) => console.error('Toast API:', error.code || 'unknown error'));
          resolve();
        });
      });
      if (isQuitting) {
        await stopToastApi(api);
        return toastApiState();
      }
      const previous = toastApi;
      toastApi = { ...api, port };
      if (previous) await stopToastApi(previous);
    }
    if (settings.apiEnabled !== enabled || settings.apiPort !== port) {
      settings.apiEnabled = enabled;
      settings.apiPort = port;
      saveSettings();
    }
    toastApiError = '';
    return toastApiState();
  } catch (error) {
    toastApiError = error.code === 'EADDRINUSE' ? `พอร์ต ${port} ถูกใช้งานอยู่` : `เปิด API ที่พอร์ต ${port} ไม่สำเร็จ`;
    return toastApiState();
  } finally {
    changingToastApi = false;
  }
}

// IPC Handlers
ipcMain.handle('state:get', () => ({
  settings,
  history,
  activeCount: activeToastCount,
  uncopiedCount: getUncopiedCount(),
  toastApi: toastApiState()
}));

ipcMain.handle('api:set-enabled', (event, enabled) => {
  if (event.sender !== menuWindow?.webContents || typeof enabled !== 'boolean') return toastApiState();
  return configureToastApi(enabled, settings.apiPort);
});

ipcMain.handle('api:set-port', (event, port) => {
  if (event.sender !== menuWindow?.webContents) return toastApiState();
  return configureToastApi(settings.apiEnabled, port);
});

function buildToastApiExample(address, port, token) {
  const uri = `http://${address}:${port}/toast`;
  const duration = Number.isInteger(settings.duration) && settings.duration >= 0 && settings.duration <= 2147483647
    ? settings.duration : DEFAULT_SETTINGS.duration;
  return [
    `curl.exe --silent --show-error --request POST "${uri}"`,
    `--header "Authorization: Bearer ${token}"`,
    '--data-urlencode "category=General Skills"',
    '--data-urlencode "title=Toast Demo 01"',
    '--data-urlencode "flag=FLAG{ctf_toast_demo_01}"',
    `--data-urlencode "duration=${duration}"`
  ].join(' ');
}

ipcMain.handle('api:preview-example', (event, address) => {
  if (event.sender !== menuWindow?.webContents) return '';
  if (!getToastApiAddresses().some((item) => item.address === address)) return '';
  return buildToastApiExample(address, settings.apiPort, '<TOKEN>');
});

ipcMain.handle('api:copy-example', (event, address) => {
  if (event.sender !== menuWindow?.webContents || !toastApi) return false;
  if (!getToastApiAddresses().some((item) => item.address === address)) return false;
  clipboard.writeText(buildToastApiExample(address, toastApi.port, toastApi.token));
  return true;
});

ipcMain.on('toast:send', (_event, payload) => {
  try {
    sendToastToOverlay(payload);
  } catch (err) {
    console.error(err);
    dialog.showErrorBox('ส่ง Toast ไม่สำเร็จ', `เกิดข้อผิดพลาดขณะบันทึกหรือแสดง Flag\n${FLAG_LOG_FILE}`);
  }
});

ipcMain.on('toast:clear', () => {
  confirmClearToasts();
});

ipcMain.on('toast:count-report', (event, count) => {
  if (!toastWindow || event.sender !== toastWindow.webContents) return;
  activeToastCount = Number(count) || 0;
  broadcastState();
});

ipcMain.on('toast:resize-region', (event, neededHeight) => {
  if (!toastWindow || event.sender !== toastWindow.webContents) return;
  const h = Number(neededHeight) || 0;
  lastToastRegionHeight = h;
  if (h <= 0) {
    toastWindow.hide();
    return;
  }
  const bounds = getToastWindowBounds(h);
  toastWindow.setBounds(bounds);
  if (!toastWindow.isVisible()) {
    toastWindow.showInactive();
  }
  if (menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible()) {
    menuWindow.moveTop();
  }
});

ipcMain.handle('flag:copy', (_event, { historyId, flag }) => {
  return markFlagCopied(historyId, flag);
});

ipcMain.handle('clipboard:write', (_event, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});

ipcMain.handle('history:clear', async () => {
  if (!history.length) return false;
  const ids = new Set(history.map((item) => item.id));
  const confirmed = await confirmRemoval({
    title: 'ยืนยันการล้างประวัติ',
    message: 'ต้องการล้างประวัติ Alert ทั้งหมดหรือไม่?',
    detail: `ประวัติในเมนู ${ids.size} รายการจะถูกลบ ไฟล์ log ของ Flag ที่บันทึกไว้จะยังอยู่`,
    confirmButton: 'ล้างประวัติทั้งหมด'
  });
  if (!confirmed) return false;

  history = history.filter((item) => !ids.has(item.id));
  saveHistory();
  broadcastState();
  return true;
});

ipcMain.on('history:delete-item', async (_event, historyId) => {
  const item = history.find((entry) => entry.id === historyId);
  if (!item) return;
  const confirmed = await confirmRemoval({
    title: 'ยืนยันการลบรายการ',
    message: 'ต้องการลบรายการนี้จากประวัติหรือไม่?',
    detail: item.title,
    confirmButton: 'ลบรายการ'
  });
  if (!confirmed) return;

  history = history.filter((item) => item.id !== historyId);
  saveHistory();
  broadcastState();
});

ipcMain.on('settings:update', (_event, partial) => {
  if (!partial || typeof partial !== 'object') return;
  const { apiEnabled, apiPort, ...displaySettings } = partial;
  settings = { ...settings, ...displaySettings };
  saveSettings();
  if (toastWindow && !toastWindow.isDestroyed()) {
    if (lastToastRegionHeight > 0) {
      toastWindow.setBounds(getToastWindowBounds(lastToastRegionHeight));
    }
    toastWindow.webContents.send('settings:sync', settings);
  }
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.webContents.send('settings:sync', settings);
  }
});

ipcMain.on('menu:collapse', () => {
  collapseMenu();
});

ipcMain.on('menu:expand', (_event, tabName) => {
  expandMenu(tabName || 'history');
});

ipcMain.on('menu:hide-to-tray', () => {
  hideMenuToTray();
});

ipcMain.on('menu:reset-pos', () => {
  resetMenuPosition();
});

ipcMain.on('menu:drag-start', () => {
  if (!menuWindow || menuWindow.isDestroyed()) return;
  endMenuDrag();
  if (menuResizeTimer) {
    stopMenuResize();
    menuWindow.setBounds(getBoundsForState(settings.collapsed));
  }
  dragSession = {
    cursor: screen.getCursorScreenPoint(),
    bounds: menuWindow.getBounds(),
    dockTimer: null,
    candidate: null
  };
});

function endMenuDrag() {
  if (!dragSession) return;
  clearTimeout(dragSession.dockTimer);
  dragSession = null;
  saveSettings();
}

function getDragPosition(drag, cursor, wa) {
  const { width, height } = drag.bounds;
  const x = drag.bounds.x + cursor.x - drag.cursor.x;
  const y = drag.bounds.y + cursor.y - drag.cursor.y;
  return {
    centerX: x + width / 2,
    y,
    distances: {
      top: y - wa.y,
      bottom: wa.y + wa.height - y - height,
      left: x - wa.x,
      right: wa.x + wa.width - x - width
    }
  };
}

function closestDockEdge(distances) {
  const closest = Math.min(...Object.values(distances));
  return closest <= DOCK_DISTANCE ? DOCK_EDGES.find((edge) => distances[edge] === closest) : null;
}

function moveMenuDuringDrag(drag, cursor, position, edge, wa) {
  const bounds = getMenuBounds(position.centerX, position.y, settings.collapsed, edge, wa);
  settings.anchorCenterX = Math.round(bounds.x + bounds.width / 2);
  settings.anchorTopY = bounds.y;
  menuWindow.setBounds(bounds);
  if (settings.dockEdge !== edge) {
    settings.dockEdge = edge;
    menuWindow.webContents.send('menu:dock', edge);
    drag.bounds = bounds;
    drag.cursor = cursor;
  }
}

ipcMain.on('menu:drag-move', () => {
  const drag = dragSession;
  if (!drag || !menuWindow || menuWindow.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const cursor = screen.getCursorScreenPoint();
  const position = getDragPosition(drag, cursor, wa);
  const edge = settings.dockEdge;
  const keepEdge = edge && position.distances[edge] < UNDOCK_DISTANCE ? edge : null;
  moveMenuDuringDrag(drag, cursor, position, keepEdge, wa);

  const candidate = edge ? null : closestDockEdge(position.distances);
  if (candidate === drag.candidate) return;
  clearTimeout(drag.dockTimer);
  drag.dockTimer = null;
  drag.candidate = candidate;
  if (!candidate) return;

  drag.dockTimer = setTimeout(() => {
    drag.dockTimer = null;
    drag.candidate = null;
    if (dragSession !== drag || !menuWindow || menuWindow.isDestroyed()) return;
    const currentArea = screen.getPrimaryDisplay().workArea;
    const currentCursor = screen.getCursorScreenPoint();
    const currentPosition = getDragPosition(drag, currentCursor, currentArea);
    if (closestDockEdge(currentPosition.distances) === candidate) {
      moveMenuDuringDrag(drag, currentCursor, currentPosition, candidate, currentArea);
    }
  }, DOCK_DELAY);
});

ipcMain.on('menu:drag-end', endMenuDrag);

ipcMain.on('app:request-quit', () => {
  confirmAndQuit();
});

if (!configureDataDirectory()) {
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (menuWindow && !menuWindow.isDestroyed()) expandMenu('history');
  });

  app.whenReady().then(async () => {
    loadSettings();
    loadHistory();
    loadLoggedFlags();
    if (settings.apiEnabled) await configureToastApi(true, settings.apiPort);
    ensureAnchor();
    createToastWindow();
    createMenuWindow();
    refreshTrayMenu = createTray();
    inboxTimer = setInterval(readInbox, 500);

    screen.on('display-metrics-changed', syncOverlayBounds);
    screen.on('display-added', syncOverlayBounds);
    screen.on('display-removed', syncOverlayBounds);
  });
}

app.on('before-quit', (e) => {
  if (!isQuitting) {
    e.preventDefault();
    confirmAndQuit();
    return;
  }
  clearInterval(inboxTimer);
  stopToastApi();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
