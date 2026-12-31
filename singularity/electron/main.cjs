const { app, BrowserWindow, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { checkAndApplyUpdates } = require('./updater.cjs');

let mainWindow = null;
let engine = null;
const IS_SMOKE_TEST = process.argv.includes('--smoke-test');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function getPortableDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return process.env.PORTABLE_EXECUTABLE_DIR;
  }
  if (app.isPackaged) {
    return path.dirname(process.execPath);
  }
  return path.resolve(__dirname, '..');
}

function getExecutableTargetPath() {
  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    return process.env.PORTABLE_EXECUTABLE_FILE;
  }
  return process.execPath;
}

function ensureExternalConfig(bundledConfig) {
  if (!app.isPackaged) return null;
  const targetDir = getPortableDir();
  const externalPath = path.join(targetDir, 'config.js');
  if (!fs.existsSync(externalPath)) {
    const relayUrl = bundledConfig.RENDER_TOKEN_RELAY_URL || '';
    const relayEndpoint = bundledConfig.RENDER_TOKEN_ENDPOINT || '/token';
    const relayKey = bundledConfig.RENDER_RELAY_KEY || '';
    const template = `// =============================================================================
// SINGULARITY PC — SINGLE RENDER LINK CONFIGURATION
// =============================================================================
// Paste your single Render URL below and restart Singularity.exe.
// Its ONLY job is to receive the login token & check for Singularity updates.
// All payouts are accepted locally on this PC.
// =============================================================================

export const RENDER_TOKEN_RELAY_URL = ${JSON.stringify(relayUrl)};
export const RENDER_TOKEN_ENDPOINT = ${JSON.stringify(relayEndpoint)};
export const RENDER_RELAY_KEY = ${JSON.stringify(relayKey)};
`;
    try {
      fs.writeFileSync(externalPath, template, 'utf8');
    } catch {}
  }
  return externalPath;
}

async function loadRuntimeConfig() {
  const bundledPath = path.resolve(__dirname, '..', 'config.js');
  const bundled = await import(pathToFileURL(bundledPath).href);
  const externalPath = ensureExternalConfig(bundled);

  if (externalPath && fs.existsSync(externalPath)) {
    try {
      const ext = await import(`${pathToFileURL(externalPath).href}?t=${Date.now()}`);
      return {
        renderUrl: ext.RENDER_TOKEN_RELAY_URL || bundled.RENDER_TOKEN_RELAY_URL || '',
        renderEndpoint: ext.RENDER_TOKEN_ENDPOINT || bundled.RENDER_TOKEN_ENDPOINT || '/token',
        renderKey: ext.RENDER_RELAY_KEY || bundled.RENDER_RELAY_KEY || '',
        config: bundled.SINGULARITY_CONFIG
      };
    } catch {}
  }

  return {
    renderUrl: bundled.RENDER_TOKEN_RELAY_URL || '',
    renderEndpoint: bundled.RENDER_TOKEN_ENDPOINT || '/token',
    renderKey: bundled.RENDER_RELAY_KEY || '',
    config: bundled.SINGULARITY_CONFIG
  };
}

async function startEmbeddedEngine(appDir, runtimeCfg) {
  const enginePath = path.join(appDir, 'engine', 'singularity-engine.mjs');
  const { SingularityEngine } = await import(pathToFileURL(enginePath).href);

  const instance = new SingularityEngine({
    port: runtimeCfg.config?.enginePort || 5184,
    renderUrl: runtimeCfg.renderUrl,
    renderEndpoint: runtimeCfg.renderEndpoint,
    renderKey: runtimeCfg.renderKey,
    sessionFile: path.join(app.getPath('userData'), 'singularity-session.json')
  });

  try {
    await instance.startServer();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      instance.port = 0;
      await instance.startServer();
    } else {
      throw err;
    }
  }
  return instance;
}

async function setSplashStatus(text) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    await mainWindow.webContents.executeJavaScript(
      `var el = document.getElementById('status'); if (el) el.textContent = ${JSON.stringify(text)};`
    );
  } catch {}
}

async function createMainWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 960,
    height: 680,
    minWidth: 520,
    minHeight: 540,
    title: 'Singularity',
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    icon: path.resolve(__dirname, '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.on('page-title-updated', (e) => e.preventDefault());
  await mainWindow.loadFile(path.join(__dirname, 'splash.html'));

  const bundledAppDir = path.resolve(__dirname, '..');
  const runtimeCfg = await loadRuntimeConfig();

  const updateState = await checkAndApplyUpdates({
    renderUrl: runtimeCfg.renderUrl,
    bundledAppDir,
    userDataDir: app.getPath('userData'),
    executablePath: getExecutableTargetPath(),
    onStatus: (msg) => { setSplashStatus(msg); },
    isSmokeTest: IS_SMOKE_TEST
  });

  if (updateState.relaunchingExe) {
    app.quit();
    return;
  }

  if (updateState.updatedApp && !IS_SMOKE_TEST) {
    await setSplashStatus(`Updated to v${updateState.appVersion}. Restarting...`);
    await new Promise((resolve) => setTimeout(resolve, 450));
    app.relaunch();
    app.exit(0);
    return;
  }

  await setSplashStatus(`Starting Singularity v${updateState.appVersion}...`);
  engine = await startEmbeddedEngine(updateState.appDir, runtimeCfg);
  const engineUrl = `http://127.0.0.1:${engine.port}`;

  const healthRes = await fetch(`${engineUrl}/health`).then((r) => r.json()).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    throw new Error('Local Singularity engine failed health check.');
  }

  await mainWindow.loadURL(`${engineUrl}/?engineUrl=${encodeURIComponent(engineUrl)}`);

  if (IS_SMOKE_TEST) {
    const brandText = await mainWindow.webContents.executeJavaScript(
      "document.querySelector('.sg-brand-name')?.textContent || ''"
    );
    if (brandText !== 'Singularity') {
      throw new Error(`Smoke test UI render check failed (brandText=${JSON.stringify(brandText)})`);
    }
    console.log('[SINGULARITY:SMOKE] UI rendered cleanly:', brandText);
    setTimeout(() => app.quit(), 400);
  }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  createMainWindow().catch((err) => {
    console.error('[SINGULARITY:FATAL]', err);
    app.quit();
  });
});

app.on('before-quit', async () => {
  if (engine) {
    try { await engine.stopServer(); } catch {}
    engine = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
