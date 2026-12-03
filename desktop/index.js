const { app, BrowserWindow, dialog, shell } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { pathToFileURL } = require('url');

let apiServer;

function configureRuntime() {
  const runtimeRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  const userDataPath = app.getPath('userData');
  fs.mkdirSync(userDataPath, { recursive: true });

  const secretPath = path.join(userDataPath, 'jwt.secret');
  let jwtSecret;
  try {
    jwtSecret = fs.readFileSync(secretPath, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    jwtSecret = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(secretPath, jwtSecret, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (writeError) {
      if (writeError.code !== 'EEXIST') throw writeError;
      jwtSecret = fs.readFileSync(secretPath, 'utf8').trim();
    }
  }
  if (!/^[a-f0-9]{64}$/i.test(jwtSecret)) {
    throw new Error(`The TENDO authentication key is invalid: ${secretPath}`);
  }

  process.env.TENDO_ENV = 'production';
  process.env.TENDO_DATA_CLASSIFICATION = 'production';
  process.env.TENDO_ALLOW_PRODUCTION_WRITE = 'true';
  process.env.TENDO_DB_PATH = path.join(userDataPath, 'tendo.production.db');
  process.env.TENDO_CLIENT_ROOT = app.isPackaged ? path.join(runtimeRoot, 'web') : runtimeRoot;
  process.env.JWT_SECRET = jwtSecret;

  const modulesPath = path.join(runtimeRoot, 'node_modules');
  process.env.NODE_PATH = [modulesPath, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  Module._initPaths();
}

async function startBackend() {
  configureRuntime();
  const runtimeRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  const backendPath = path.join(runtimeRoot, 'backend', 'index.js');
  const backend = require(backendPath);
  apiServer = backend.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    apiServer.once('listening', resolve);
    apiServer.once('error', reject);
  });
  return `http://127.0.0.1:${apiServer.address().port}`;
}

function createWindow(apiUrl) {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    title: 'TENDO',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  const entryPoint = app.isPackaged
    ? path.join(process.resourcesPath, 'web', 'index.html')
    : path.join(__dirname, '..', 'index.html');
  process.env.TENDO_API_URL = apiUrl;
  win.loadURL(pathToFileURL(entryPoint).href).catch(error => {
    console.error('Unable to load the TENDO production interface.', error);
    dialog.showErrorBox('TENDO could not start', 'The application interface could not be loaded.');
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const destination = new URL(url);
    const localEntry = new URL(pathToFileURL(entryPoint).href);
    if (destination.protocol === 'file:' && destination.pathname === localEntry.pathname) return;
    event.preventDefault();
    openExternalUrl(url);
  });
}

function openExternalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      shell.openExternal(url.href).catch(error => {
        console.error('Unable to open the external link.', error);
      });
    }
  } catch (error) {
    console.error('Blocked an invalid external link.', error);
  }
}

app.whenReady().then(startBackend).then(apiUrl => {
  createWindow(apiUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(apiUrl);
  });
}).catch(error => {
  console.error('Unable to start the TENDO local workspace API.', error);
  dialog.showErrorBox('TENDO could not start', 'The local workspace service could not be started. Check the application logs and try again.');
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (apiServer && apiServer.listening) apiServer.close();
});
