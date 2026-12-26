const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, dialog, nativeImage, session, shell, clipboard } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Store = require('./lib/store');
const yt = require('./lib/ytdlp');
const vbcable = require('./lib/vbcable');
const { exportForDiscord, sanitize: sanitizeName } = require('./lib/discordExport');
const share = require('./lib/share');
const voicemod = require('./lib/voicemod');
const { startServer, PORT } = require('./lib/server');

const SETTING_KEYS = ['micDeviceId', 'cableDeviceId', 'speakerDeviceId', 'micDeviceLabel', 'cableDeviceLabel',
  'speakerDeviceLabel', 'cableChosen', 'cablePrompted', 'micEnabled', 'monitorMic',
  'masterVolume', 'micGain', 'soundsToMic', 'soundsToSpeakers', 'retrigger', 'stopKey'];

const EXTENSION_STORE_URL = 'https://chromewebstore.google.com/detail/ytsoundboard-clipper/cdcjmelhnjmfgekefemeiklnlomilhhe';

let store, win, tray, quitting = false, hotkeyIssues = {}, soundsDir;

function publicState() {
  return { sounds: store.data.sounds, settings: store.data.settings, issues: hotkeyIssues, port: PORT, tools: yt.status() };
}
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function broadcast() { send('state', publicState()); }

function registerHotkeys() {
  globalShortcut.unregisterAll();
  hotkeyIssues = {};
  const used = new Set();
  const bind = (key, issueId, fn) => {
    if (!key) return;
    if (used.has(key)) { hotkeyIssues[issueId] = `"${key}" is already assigned to another sound`; return; }
    let ok = false;
    try { ok = globalShortcut.register(key, fn); } catch { /* invalid accelerator */ }
    if (ok) used.add(key); else hotkeyIssues[issueId] = `"${key}" could not be registered (in use by another app?)`;
  };
  for (const s of store.data.sounds) bind(s.key, s.id, () => send('trigger', s.id));
  bind(store.data.settings.stopKey, 'stop', () => send('stop-all'));
}

function addSound({ name, file, key = '', source, thumb }) {
  const sound = { id: path.parse(file).name, name: name || 'New sound', file, key, volume: 1, source, thumb };
  store.data.sounds.push(sound);
  store.save();
  registerHotkeys();
  broadcast();
  return sound;
}

async function handleClip({ url, start, end, name, key, thumbnail }) {
  const id = crypto.randomUUID();
  send('toast', 'Downloading clip…');
  let file;
  try {
    file = await yt.downloadClip({ url, start, end, outDir: soundsDir, id });
  } catch (e) {
    // Age-restricted videos need a signed-in viewer. Flag it so the extension can record from the player instead.
    if (/sign in to confirm your age|age[- ]restricted/i.test(e.message)) {
      const err = new Error('This video is age-restricted, so it will be recorded from the player instead.');
      err.code = 'age_restricted';
      throw err;
    }
    throw e;
  }
  return finishClip({ id, file, url, start, end, name, key, thumbnail });
}

// Audio the extension recorded from the player (used when yt-dlp can't fetch the video without a login).
async function handleClipAudio({ audio, url, start, end, name, key, thumbnail }) {
  if (!audio || !audio.length) throw new Error('No audio was received');
  yt.canonicalUrl(url);            // only YouTube URLs
  yt.validateRange(start, end);
  const id = crypto.randomUUID();
  send('toast', 'Processing recorded clip…');
  const tmp = path.join(soundsDir, id + '.rec');
  fs.writeFileSync(tmp, audio);
  try { await yt.audioToWav(tmp, path.join(soundsDir, id + '.wav')); }
  finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
  return finishClip({ id, file: id + '.wav', url, start, end, name, key, thumbnail });
}

async function finishClip({ id, file, url, start, end, name, key, thumbnail }) {
  let thumb;
  const warnings = [];
  if (thumbnail) {
    try { thumb = await yt.downloadThumbnail({ url, outDir: soundsDir, id }); }
    catch { warnings.push('Could not download the thumbnail.'); }
  }
  const taken = key && store.data.sounds.some((s) => s.key === key);
  if (taken) warnings.push('That key was already in use, so none was assigned.');
  const sound = addSound({ name: name || 'YouTube clip', file, key: taken ? '' : key, source: { url, start, end }, thumb });
  send('toast', `Added "${sound.name}"`);
  return { sound: { id: sound.id, name: sound.name }, warning: warnings.join(' ') || undefined };
}

// Square 144px PNG of a sound's thumbnail, sized for a Stream Deck key.
const keyThumbs = new Map();
function keyThumbnail(id) {
  const s = store.data.sounds.find((x) => x.id === id);
  if (!s || !s.thumb) return null;
  if (keyThumbs.has(id)) return keyThumbs.get(id);
  const img = nativeImage.createFromPath(path.join(soundsDir, path.basename(s.thumb)));
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const side = Math.min(width, height);
  const png = img.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side })
    .resize({ width: 144, height: 144, quality: 'best' }).toPNG();
  keyThumbs.set(id, png);
  return png;
}

// The extension ships inside the app (and updates with it), so "Load unpacked" can point at a stable folder.
function extensionDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(__dirname, 'extension');
}

function findChrome() {
  const local = process.env.LOCALAPPDATA || '';
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].find((p) => fs.existsSync(p)) || null;
}

// Chrome blocks silent installs of off-store extensions, so walk the user through the three clicks.
// Chrome ignores chrome:// addresses passed on the command line (it opens a blank tab), so we open
// Chrome itself, copy the address for the user to paste, and keep a dialog up with the other helpers.
async function setupExtension() {
  const dir = extensionDir();
  const chrome = findChrome();
  clipboard.writeText('chrome://extensions');
  if (chrome) spawn(chrome, [], { detached: true, stdio: 'ignore' }).unref();

  const detail = '1. In Chrome, click the address bar, press Ctrl+V (the address is copied) and press Enter.\n' +
    '2. Turn on "Developer mode" (top right).\n' +
    '3. Click "Load unpacked" and choose this folder:\n\n' + dir;
  for (;;) {
    const r = await dialog.showMessageBox(win, {
      type: 'info', title: 'Add the Chrome extension', detail,
      message: chrome ? 'Chrome is opening. Follow these steps:' : 'Open Chrome, then follow these steps:',
      buttons: ['Copy folder path', 'Open folder', 'Copy chrome://extensions again', 'Done'], defaultId: 3, cancelId: 3
    });
    if (r.response === 0) clipboard.writeText(dir);
    else if (r.response === 1) shell.openPath(dir);
    else if (r.response === 2) clipboard.writeText('chrome://extensions');
    else break;
  }
}

function streamDeckPluginPath() {
  const candidates = [path.join(process.resourcesPath || '', 'bin'), path.join(__dirname, 'build-tools')];
  for (const dir of candidates) {
    const p = path.join(dir, 'YTSoundboard.streamDeckPlugin');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Carry sounds and settings over from the app's old name.
function migrateOldData() {
  const target = app.getPath('userData');
  const old = path.join(path.dirname(target), 'autosoundboard');
  if (fs.existsSync(path.join(target, 'config.json')) || !fs.existsSync(path.join(old, 'config.json'))) return;
  try {
    // Only our own data: the rest of the old folder is Chromium cache and may hold locked files.
    fs.cpSync(path.join(old, 'sounds'), path.join(target, 'sounds'), { recursive: true });
    fs.copyFileSync(path.join(old, 'config.json'), path.join(target, 'config.json'));
  } catch { /* start fresh if copy fails */ }
}

function setupAutoUpdate() {
  if (!app.isPackaged) return;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.on('update-available', () => send('toast', 'Update found, downloading…'));
  autoUpdater.on('update-downloaded', (info) => send('update-ready', info.version));
  autoUpdater.on('error', () => { /* offline or no release: stay quiet */ });
  ipcMain.handle('update:install', () => { quitting = true; autoUpdater.quitAndInstall(); });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * 60 * 60 * 1000);
}

// ---------- sharing: links that carry a recipe (video, times, thumbnail flag, title), never audio ----------
let pendingShare = [];   // sounds from the last parsed link, waiting for the user to confirm
let importing = false;

const videoIdOf = (url) => { try { return new URL(yt.canonicalUrl(url)).searchParams.get('v'); } catch { return null; } };
// Only sounds clipped from YouTube keep the recipe; sounds added from local files can't be shared as links.
const isYouTubeSound = (s) => !!(s && s.source && s.source.url && videoIdOf(s.source.url));
const toEntry = (s) => ({ id: videoIdOf(s.source.url), start: s.source.start, end: s.source.end, thumb: !!s.thumb, name: s.name });

function parseForPreview(text) {
  const { sounds, errors } = share.parseShare(text);
  pendingShare = sounds;
  const have = (e) => store.data.sounds.some((s) => isYouTubeSound(s) && videoIdOf(s.source.url) === e.id &&
    Math.abs(s.source.start - e.start) < 0.06 && Math.abs(s.source.end - e.end) < 0.06);
  return { errors, sounds: sounds.map((e) => ({ ...e, dup: have(e) })) };
}

// A link arrived (pasted, or opened from the website): show the review screen in the window.
function openSharePreview(text) {
  if (!win || win.isDestroyed()) return;
  win.show(); win.focus();
  send('share-open', parseForPreview(text));
}

async function runShareImport(indices) {
  if (importing) return { added: [], failed: [{ name: '', error: 'An import is already running.' }] };
  importing = true;
  const picked = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < pendingShare.length).sort((a, b) => a - b).map((i) => pendingShare[i]);
  const added = [], failed = [];
  try {
    for (let i = 0; i < picked.length; i++) {
      const e = picked[i];
      send('share-progress', { done: i, total: picked.length, name: e.name });
      try {
        await handleClip({ url: 'https://www.youtube.com/watch?v=' + e.id, start: e.start, end: e.end, name: e.name, key: '', thumbnail: e.thumb });
        added.push(e.name);
      } catch (err) {
        failed.push({ name: e.name, error: err.code === 'age_restricted'
          ? 'Age-restricted video: YouTube needs a signed-in account, so it can\'t be downloaded here. Clip it with the Chrome extension instead.'
          : err.message });
      }
    }
  } finally { importing = false; }
  send('share-progress', { done: picked.length, total: picked.length });
  return { added, failed };
}

const shareArg = (argv) => (argv || []).find((a) => /^ytsoundboard:/i.test(a));

function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 820, minHeight: 560,
    backgroundColor: '#14161c', title: 'YTSoundboard',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,           // keep audio + hotkeys responsive while hidden
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png')));
  tray.setToolTip('YTSoundboard');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show', click: () => win.show() },
    { label: 'Stop all sounds', click: () => send('stop-all') },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', () => win.show());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (win) { win.show(); win.focus(); }
    const link = shareArg(argv);   // a ytsoundboard:// link opened from the website
    if (link) openSharePreview(link);
  });
  // Lets the "Open in YTSoundboard" button on the website launch the app. Only an installed copy registers itself.
  if (app.isPackaged) app.setAsDefaultProtocolClient('ytsoundboard');

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'));
    session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media');

    migrateOldData();
    store = new Store(app.getPath('userData'));
    soundsDir = path.join(app.getPath('userData'), 'sounds');
    fs.mkdirSync(soundsDir, { recursive: true });
    yt.init(path.join(app.getPath('userData'), 'bin'), app.getVersion());

    startServer({
      onClip: handleClip,
      onClipAudio: handleClipAudio,
      getInfo: () => ({ sounds: store.data.sounds.length, tools: yt.status() }),
      api: {
        list: () => store.data.sounds.map((s) => ({ id: s.id, name: s.name, key: s.key, thumb: !!s.thumb })),
        play: (id) => {
          if (!store.data.sounds.some((s) => s.id === id)) return false;
          send('trigger', id);
          return true;
        },
        stop: () => send('stop-all'),
        thumb: (id) => keyThumbnail(id)
      }
    });
    createWindow();
    createTray();
    registerHotkeys();
    setupAutoUpdate();

    ipcMain.handle('state:get', () => publicState());

    ipcMain.handle('settings:set', (_e, patch) => {
      for (const k of SETTING_KEYS) if (k in patch) store.data.settings[k] = patch[k];
      store.save();
      registerHotkeys();
      broadcast();
    });

    ipcMain.handle('sound:read', (_e, id) => {
      const s = store.data.sounds.find((x) => x.id === id);
      if (!s) return null;
      return fs.readFileSync(path.join(soundsDir, path.basename(s.file)));
    });

    ipcMain.handle('sound:thumb', (_e, id) => {
      const s = store.data.sounds.find((x) => x.id === id);
      if (!s || !s.thumb) return null;
      try { return 'data:image/jpeg;base64,' + fs.readFileSync(path.join(soundsDir, path.basename(s.thumb))).toString('base64'); }
      catch { return null; }
    });

    ipcMain.handle('sound:update', (_e, id, patch) => {
      const s = store.data.sounds.find((x) => x.id === id);
      if (!s) return;
      if (typeof patch.name === 'string') s.name = patch.name.slice(0, 80);
      if (typeof patch.key === 'string') s.key = patch.key;
      if (typeof patch.volume === 'number') s.volume = Math.max(0, Math.min(2, patch.volume));
      store.save();
      registerHotkeys();
      broadcast();
    });

    ipcMain.handle('sound:delete', (_e, id) => {
      const i = store.data.sounds.findIndex((x) => x.id === id);
      if (i < 0) return;
      const [s] = store.data.sounds.splice(i, 1);
      for (const f of [s.file, s.thumb]) {
        if (f) try { fs.unlinkSync(path.join(soundsDir, path.basename(f))); } catch { /* already gone */ }
      }
      store.save();
      registerHotkeys();
      broadcast();
    });

    ipcMain.handle('sound:import', async () => {
      const r = await dialog.showOpenDialog(win, {
        title: 'Add sound files', properties: ['openFile', 'multiSelect'],
        filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'opus'] }]
      });
      if (r.canceled) return;
      for (const src of r.filePaths) {
        const id = crypto.randomUUID();
        const file = id + path.extname(src).toLowerCase();
        fs.copyFileSync(src, path.join(soundsDir, file));
        addSound({ name: path.parse(src).name, file });
      }
    });

    // Voicemod import: sounds that app has saved on this computer. The window only ever refers to them by id.
    const voicemodNames = path.join(app.getPath('userData'), 'voicemod-names.json');
    let voicemodSounds = [];
    ipcMain.handle('voicemod:installed', () => {
      if (!voicemod.isInstalled()) return false;
      voicemod.learnNames(voicemodNames);   // names are only available for a while after a sound is played
      return true;
    });
    ipcMain.handle('voicemod:list', () => {
      const r = voicemod.scan(voicemodNames);
      voicemodSounds = r.sounds;
      const have = new Set(store.data.sounds.map((s) => s.source && s.source.voicemod));
      return { paidSkipped: r.paidSkipped, scrambled: r.scrambled,
        sounds: r.sounds.map(({ id, stem, name, kind, by, savedAt }) => ({ id, name, kind, by, savedAt, dup: have.has(id) || have.has(stem) })) };
    });
    ipcMain.handle('voicemod:read', (_e, id) => {
      const v = voicemodSounds.find((x) => x.id === id);
      try { return v ? fs.readFileSync(v.path) : null; } catch { return null; }
    });
    ipcMain.handle('voicemod:import', async (_e, picks, pictures) => {
      const sounds = [], failed = [];
      for (const p of Array.isArray(picks) ? picks : []) {
        const v = voicemodSounds.find((x) => x.id === p.id);
        const name = String(p.name || '').trim().slice(0, 80) || 'Voicemod sound';
        try {
          if (!v) throw new Error('it is no longer available');
          const id = crypto.randomUUID();
          fs.copyFileSync(v.path, path.join(soundsDir, id + v.ext));
          sounds.push({ v, sound: { id, name, file: id + v.ext, key: '', volume: 1, source: { voicemod: v.id } } });
        } catch (e) { failed.push({ name, error: e.message }); }
      }
      const ffmpeg = pictures && yt.findFfmpeg();
      if (ffmpeg) {
        let done = 0;
        const queue = [...sounds];
        const worker = async () => {
          for (let x; (x = queue.shift());) {
            if (await voicemod.savePicture(x.v, path.join(soundsDir, x.sound.id + '.jpg'), ffmpeg)) x.sound.thumb = x.sound.id + '.jpg';
            send('voicemod-progress', { done: ++done, total: sounds.length });
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));
      }
      // Added in one go: saving and redrawing once per sound would crawl with hundreds of them.
      store.data.sounds.push(...sounds.map((x) => x.sound));
      store.save();
      broadcast();
      return { added: sounds.length, pictures: sounds.filter((x) => x.sound.thumb).length, failed };
    });

    ipcMain.handle('hotkeys:suspend', (_e, on) => { if (on) globalShortcut.unregisterAll(); else registerHotkeys(); });

    ipcMain.handle('extension:setup', () => setupExtension());

    // First-run prompts. The window drives them in order (virtual mic, then extension) so dialogs never overlap.
    ipcMain.handle('firstrun:cable', async () => {
      const r = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['Install now', 'Later'], defaultId: 0, cancelId: 1,
        title: 'Welcome to YTSoundboard',
        message: 'Install the virtual microphone?',
        detail: 'YTSoundboard needs a free virtual audio cable (VB-Cable) so Discord, games and OBS can hear your sounds. ' +
          'It is downloaded from vb-audio.com and takes a minute. Windows will ask for permission.\n\n' +
          'You can also do this later with the button in the sidebar.'
      });
      store.data.settings.cablePrompted = true;   // not asked again until the cable has been seen and removed
      store.save();
      broadcast();
      if (r.response === 0) {
        try { await vbcable.install((m) => send('toast', m)); } catch (e) { send('toast', 'Virtual mic install failed: ' + e.message); }
      }
    });

    ipcMain.handle('firstrun:extension', async () => {
      if (!app.isPackaged || store.data.settings.extPrompted) return;
      const r = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['Open Chrome Web Store', 'Later'], defaultId: 0, cancelId: 1,
        title: 'Welcome to YTSoundboard',
        message: 'Add the Chrome extension?',
        detail: 'The extension lets you clip sounds from YouTube. It installs in one click from the Chrome Web Store. ' +
          'You can also do this later from the sidebar.'
      });
      store.data.settings.extPrompted = true;
      store.save();
      if (r.response === 0) shell.openExternal(EXTENSION_STORE_URL);
    });

    ipcMain.handle('extension:store', () => shell.openExternal(EXTENSION_STORE_URL));

    // Share menu: save the sound as an MP3 Discord accepts, under its real name, and show it in Explorer.
    // Copy a share link for the given sounds (YouTube ones only). Long lists are split into several links.
    ipcMain.handle('share:links', (_e, ids) => {
      const entries = (Array.isArray(ids) ? ids : []).map((id) => store.data.sounds.find((s) => s.id === id)).filter(isYouTubeSound).map(toEntry);
      if (!entries.length) return { count: 0, links: 0 };
      const links = share.buildLinks(entries);
      clipboard.writeText(links.join('\n\n'));
      return { count: entries.length, links: links.length };
    });
    ipcMain.handle('share:parse', (_e, text) => parseForPreview(String(text || '').slice(0, 200000)));
    ipcMain.handle('share:run', (_e, indices) => runShareImport(Array.isArray(indices) ? indices : []));

    // A link given on the command line when the app was started (e.g. launched from the website).
    const startupLink = shareArg(process.argv);
    if (startupLink) win.webContents.once('did-finish-load', () => setTimeout(() => openSharePreview(startupLink), 1200));

    ipcMain.handle('sound:export-discord', async (_e, id) => {
      const s = store.data.sounds.find((x) => x.id === id);
      if (!s) return;
      const clash = store.data.sounds.some((o) => o.id !== id && sanitizeName(o.name) === sanitizeName(s.name));
      try {
        const r = await exportForDiscord({
          srcPath: path.join(soundsDir, path.basename(s.file)), name: s.name,
          outDir: path.join(app.getPath('documents'), 'YTSoundboard', 'Discord exports'),
          suffix: clash ? id.slice(0, 4) : ''
        });
        shell.showItemInFolder(r.file);
        send('toast', `Saved ${path.basename(r.file)} (${r.seconds.toFixed(1)}s). In Discord: Server Settings → Soundboard → Upload.`);
      } catch (e) { send('toast', 'Export failed: ' + e.message); }
    });

    ipcMain.handle('streamdeck:install', async () => {
      const p = streamDeckPluginPath();
      if (!p) return send('toast', 'Stream Deck plugin file not found');
      const err = await shell.openPath(p);   // the Stream Deck app handles .streamDeckPlugin files
      send('toast', err ? 'Could not open the plugin. Is the Stream Deck app installed?' : 'Confirm the install in the Stream Deck app');
    });

    ipcMain.handle('cable:install', async () => {
      try { await vbcable.install((m) => send('toast', m)); } catch (e) { send('toast', 'Virtual mic install failed: ' + e.message); }
    });

    ipcMain.handle('tools:install', async () => {
      try { await yt.install(); send('toast', 'yt-dlp installed'); } catch (e) { send('toast', 'Install failed: ' + e.message); }
      broadcast();
    });
  });

  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => { /* stay in tray */ });
}
