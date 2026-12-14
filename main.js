const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { fileURLToPath } = require('url');
const path = require('path');
const fs = require('fs');

app.commandLine.appendSwitch('touch-events', 'enabled');

let win = null;

// "Birlikte aç" Linux'ta dosyayı file:///... adresi olarak gönderir; bunu gerçek yola çeviriyoruz.
function toPath(a) {
  try { return /^file:\/\//i.test(a) ? fileURLToPath(a) : a; } catch (e) { return a; }
}
function findPdfArg(argv) {
  for (const a of argv.slice(1)) {
    if (a.startsWith('--')) continue;
    const p = toPath(a);
    if (/\.pdf$/i.test(p) && fs.existsSync(p)) return p;
  }
  return null;
}
const readPdf = (f) => ({ name: path.basename(f), data: fs.readFileSync(f) });

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1366, height: 820, minWidth: 800, minHeight: 500, show: false,
    backgroundColor: '#0b2a5b', title: 'Erciyes PDF',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const f = findPdfArg(argv);
    if (f) win.webContents.send('open-file', readPdf(f));
  });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}

ipcMain.handle('get-initial-file', () => {
  const f = findPdfArg(process.argv);
  return f ? readPdf(f) : null;
});

ipcMain.handle('open-dialog', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'PDF Aç', properties: ['openFile'], filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  return r.canceled || !r.filePaths[0] ? null : readPdf(r.filePaths[0]);
});

ipcMain.handle('save-dialog', async (_e, name, bytes) => {
  const r = await dialog.showSaveDialog(win, {
    title: 'PDF Kaydet', defaultPath: name, filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, Buffer.from(bytes));
  return r.filePath;
});

// Çizimler (Erciyes Kalem notları) PDF'in içeriğine göre kullanıcı klasöründe saklanır; PDF tekrar açılınca geri yüklenir.
const annDir = () => path.join(app.getPath('userData'), 'annotations');
const safeKey = (k) => String(k || '').replace(/[^A-Za-z0-9_-]/g, '');
ipcMain.handle('ann-load', (_e, key) => {
  try {
    const k = safeKey(key); if (!k) return null;
    const f = path.join(annDir(), k + '.json');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  } catch (e) { return null; }
});
ipcMain.on('ann-save', (_e, key, json) => {
  try {
    const k = safeKey(key); if (!k) return;
    fs.mkdirSync(annDir(), { recursive: true });
    const f = path.join(annDir(), k + '.json');
    if (!json || json === '{}') { if (fs.existsSync(f)) fs.unlinkSync(f); }
    else fs.writeFileSync(f, json);
  } catch (e) { /* sessizce geç */ }
});

ipcMain.on('win-minimize', () => { if (win) win.minimize(); });
