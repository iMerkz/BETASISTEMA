'use strict';

const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const fs = require('fs');

const MAX_SALVOS_BYTES = 25 * 1024 * 1024; // 25 MB limite defensivo
const MAX_PAYLOAD_DEPTH = 24;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getLocalBackupFilePath() {
  return path.join(app.getPath('userData'), 'serra_pinhos_romaneios_local.json');
}

function isAllowedIndexFileUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return false;
    const targetPath = path.resolve(decodeURIComponent(parsed.pathname.replace(/^\/([A-Za-z]:)/, '$1')));
    const allowedIndex = path.resolve(path.join(__dirname, 'index.html'));
    return targetPath.toLowerCase() === allowedIndex.toLowerCase();
  } catch (e) {
    return false;
  }
}

function isAllowedNavigationUrl(rawUrl) {
  if (isAllowedIndexFileUrl(rawUrl)) return true;
  // Permite apenas about:srcdoc na navegação de iframe interno (modo Mobile embutido), nunca para IPC.
  if (rawUrl === 'about:srcdoc') return true;
  return false;
}

function validateIpcSender(event) {
  if (!event || !event.sender || !event.senderFrame) {
    throw new Error('Origem IPC inválida.');
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) {
    throw new Error('Janela IPC não autorizada.');
  }
  // Exige que o evento IPC venha exclusivamente do frame principal da janela (bloqueia iframes/subframes)
  const mainFrame = win.webContents && win.webContents.mainFrame;
  if (!mainFrame || event.senderFrame !== mainFrame) {
    throw new Error('Comunicação IPC bloqueada: permitida apenas a partir do frame principal.');
  }
  if (event.senderFrame.parent !== undefined && event.senderFrame.parent !== null) {
    throw new Error('Comunicação IPC bloqueada: frames secundários não são autorizados.');
  }
  // Exige origem file:// exata do index.html local (rejeita about:srcdoc e origens externas)
  const frameUrl = String(event.senderFrame.url || '');
  if (!isAllowedIndexFileUrl(frameUrl)) {
    throw new Error('Origem IPC não autorizada.');
  }
}

function containsForbiddenKeys(value, depth = 0) {
  if (depth > MAX_PAYLOAD_DEPTH) {
    return true;
  }
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsForbiddenKeys(value[i], depth + 1)) return true;
    }
    return false;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (containsForbiddenKeys(value[k], depth + 1)) return true;
  }
  return false;
}

async function readValidJsonObject(targetPath) {
  try {
    const raw = await fs.promises.readFile(targetPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function applyContentSecurityPolicy() {
  // Nota CSP: 'unsafe-inline' em script-src e style-src permanece necessário enquanto index.html
  // mantiver scripts inline, handlers onclick/onchange no DOM e Tailwind Play CDN sem bundling.
  const cspHeader = [
    "default-src 'self' data: blob:",
    "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://www.gstatic.com https://*.firebaseio.com https://apis.google.com",
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
    "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://romaneio-serra-dos-pinhos-default-rtdb.firebaseio.com wss://*.firebaseio.com https://*.firebaseio.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.cloudfunctions.net https://*.run.app https://www.gstatic.com",
    "frame-src 'self' blob: data: https://*.firebaseio.com https://romaneio-serra-dos-pinhos.firebaseapp.com",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ');

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = Object.assign({}, details.responseHeaders || {});
    // Aplica CSP apenas no documento principal local (file://)
    if (String(details.url || '').startsWith('file://')) {
      responseHeaders['Content-Security-Policy'] = [cspHeader];
    }
    callback({ responseHeaders });
  });
}

function registerSafeIpcHandlers() {
  ipcMain.handle('carregar-dados', async (event) => {
    validateIpcSender(event);
    const filePath = getLocalBackupFilePath();
    const bakPath = filePath + '.bak';

    try {
      const primary = await readValidJsonObject(filePath);
      if (primary) return primary;
    } catch (err) {
      console.error('[main] Backup principal corrompido ou ilegível; tentando recuperação via .bak:', err.message);
    }

    try {
      const recovered = await readValidJsonObject(bakPath);
      if (recovered) {
        console.warn('[main] Dados locais recuperados com sucesso a partir de .bak');
        return recovered;
      }
    } catch (bakErr) {
      console.error('[main] Falha ao recuperar backup .bak:', bakErr.message);
    }

    return null;
  });

  ipcMain.handle('salvar-dados', async (event, payload) => {
    validateIpcSender(event);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Payload inválido para salvar-dados.');
    }
    if (containsForbiddenKeys(payload)) {
      throw new Error('Payload rejeitado por conter chaves não permitidas ou profundidade excessiva.');
    }
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SALVOS_BYTES) {
      throw new Error('Payload excede o limite permitido de armazenamento local.');
    }

    const filePath = getLocalBackupFilePath();
    const tmpPath = filePath + '.tmp';
    const bakPath = filePath + '.bak';

    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(tmpPath, serialized, 'utf8');

    try {
      // Preserva o último arquivo válido como .bak antes de substituir o principal
      try {
        await fs.promises.access(filePath, fs.constants.F_OK);
        await fs.promises.copyFile(filePath, bakPath);
      } catch (e) {
        // Primeiro salvamento ainda sem arquivo anterior
      }
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
      throw err;
    }

    return { ok: true };
  });

  ipcMain.handle('app-info', async (event) => {
    validateIpcSender(event);
    return {
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform
    };
  });
}

function createWindow() {
  const iconCandidates = [
    path.join(__dirname, 'Logo-serra-dos-pinhos.ico'),
    path.join(__dirname, 'icon.ico')
  ];
  const iconPath = iconCandidates.find((p) => fs.existsSync(p));

  const windowConfig = {
    width: 1360,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      enableRemoteModule: false
    },
    autoHideMenuBar: true
  };

  if (iconPath) {
    windowConfig.icon = iconPath;
  }

  const mainWindow = new BrowserWindow(windowConfig);

  // Bloqueio estrito contra abertura de janelas/popups indevidos
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    console.warn('[main] Tentativa de abertura de janela bloqueada:', url);
    return { action: 'deny' };
  });

  // Bloqueio estrito contra navegação externa não autorizada
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedNavigationUrl(navigationUrl)) {
      console.warn('[main] Navegação externa bloqueada:', navigationUrl);
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('will-redirect', (event, redirectUrl) => {
    if (!isAllowedNavigationUrl(redirectUrl)) {
      console.warn('[main] Redirecionamento externo bloqueado:', redirectUrl);
      event.preventDefault();
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  applyContentSecurityPolicy();
  registerSafeIpcHandlers();
  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
