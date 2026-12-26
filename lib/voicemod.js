// Finds sounds the Voicemod desktop app (V3) has saved on this computer, so they can be copied into the library.
// Voicemod keeps sounds in the cloud and saves files in its cache folder. Published uploads are named <id>-<time>.ogg;
// built-in sounds and unpublished uploads are named by a hash. What each one is comes from the sound lists among the
// web pages Voicemod has saved, and from its small play log. Neither is complete or permanent, so what is learnt is kept.
// Read-only towards Voicemod. Only plain audio files are offered: files in Voicemod's scrambled format are counted but
// not decoded, and sounds it marks as paid or locked are left out. Its login files are never opened, and saved pages
// that aren't sound lists (account pages included) are skipped without keeping anything from them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const MAX_BYTES = 50 * 1024 * 1024;

const dataDir = (env) => path.join(env.LOCALAPPDATA || '', 'VoicemodV3');

function isInstalled(env = process.env) {
  return [
    path.join(dataDir(env), 'app', 'last', 'Voicemod.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Voicemod V3', 'Voicemod.exe')
  ].some((p) => fs.existsSync(p));
}

// The real format from the first bytes, or '' if it isn't a plain audio file.
function audioExt(head) {
  const tag = head.toString('latin1');
  if (tag.startsWith('OggS')) return '.ogg';
  if (tag.startsWith('RIFF') && tag.slice(8, 12) === 'WAVE') return '.wav';
  if (tag.startsWith('fLaC')) return '.flac';
  if (tag.startsWith('ID3') || (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) return '.mp3';
  return '';
}

const isScrambled = (head) => head.toString('latin1').startsWith('}TP5dijs');

// Every complete top-level {...} in the text that parses as JSON.
function jsonObjects(text) {
  const out = [];
  let depth = 0, start = -1, inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; continue; }
    if (depth && c === '"') inString = true;
    else if (c === '{') { if (!depth++) start = i; }
    else if (c === '}' && depth && !--depth) { try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* not a record */ } }
  }
  return out;
}

// The play log is base64 text holding one record per played sound.
function parsePlayLog(raw) {
  const known = {};
  for (const token of String(raw).match(/[A-Za-z0-9+/]+={0,2}/g) || []) {
    for (const r of jsonObjects(Buffer.from(token, 'base64').toString('utf8'))) {
      if (typeof r.soundId !== 'string' || !r.soundId) continue;
      known[r.soundId] = { name: String(r.soundName || '').trim().slice(0, 80), paid: !!(r.isPaidContent || r.isPremium) };
    }
  }
  return known;
}

// Pictures are only ever fetched from Voicemod's own servers.
function pictureUrl(raw) {
  try { const u = new URL(raw); return u.protocol === 'https:' && u.hostname.endsWith('.voicemod.net') ? u.href : ''; } catch { return ''; }
}

// Every sound described in a saved page: { id: { name, paid, kind, by, hash, icon } }. kind is 'builtin', 'mine' (an
// upload that isn't published, so it can only be in this account's own lists) or 'shared' (published by its uploader,
// `by`). hash is what the audio file is called when it isn't called after the id.
function soundsInPage(json) {
  const found = {};
  (function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (typeof v.id === 'string' && typeof v.name === 'string' && typeof v.custom === 'boolean' && (v.type === 'sound' || v.audio)) {
      const by = v.custom && v.publicInfo && typeof v.publicInfo.ownerName === 'string' ? v.publicInfo.ownerName.trim().slice(0, 40) : '';
      const hash = v.audio && typeof v.audio.hash === 'string' && /^[0-9a-f]{32,}$/i.test(v.audio.hash) ? v.audio.hash.toLowerCase() : '';
      found[v.id.toLowerCase()] = {
        name: v.name.trim().slice(0, 80), paid: !!v.locked || (!!v.premium && !v.purchased),
        kind: !v.custom ? 'builtin' : v.publicStatus || v.publicInfo ? 'shared' : 'mine', by, hash, icon: pictureUrl(v.icon && v.icon.url)
      };
    }
    for (const x of Object.values(v)) walk(x);
  })(json);
  return found;
}

// Voicemod's pages are kept in a standard Chromium cache: small responses inside data_2 (1 KB blocks) and data_3
// (4 KB blocks), at most four blocks each, and larger ones as whole f_xxxxxx files. Lists arrive gzipped.
function readSoundLists(env = process.env) {
  const dir = path.join(dataDir(env), 'browserCache', 'Cache', 'Cache_Data');
  const found = {};
  const take = (buf) => {
    if (buf[0] !== 0x1f || buf[1] !== 0x8b || buf[2] !== 8) return;
    try {
      const text = zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 32 * 1024 * 1024 }).toString('utf8');
      if (text.includes('"custom"')) Object.assign(found, soundsInPage(JSON.parse(text)));
    } catch { /* not a complete page */ }
  };
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return found; }
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      const block = { data_2: 1024, data_3: 4096 }[n];
      if (block) {
        const b = fs.readFileSync(file);
        for (let at = 8192; at < b.length; at += block) take(b.subarray(at, at + block * 4));
      } else if (n.startsWith('f_') && fs.statSync(file).size < 8 * 1024 * 1024) {
        const head = readHead(file);
        if (head[0] === 0x1f && head[1] === 0x8b) take(fs.readFileSync(file));
      }
    } catch { /* in use or just removed */ }
  }
  return found;
}

// Everything known about sound ids: what was learnt before, plus the play log and, when asked, the saved lists.
function learnNames(memoryFile, env = process.env, lists = {}) {
  let known = {};
  try { known = JSON.parse(fs.readFileSync(memoryFile, 'utf8')); } catch { /* nothing remembered yet */ }
  let fresh = {};
  try { fresh = parsePlayLog(fs.readFileSync(path.join(dataDir(env), 'StoredSoundHits'), 'utf8')); } catch { /* no log */ }
  let changed = false;
  for (const source of [fresh, lists]) for (const [id, facts] of Object.entries(source)) {
    const next = { ...known[id], ...facts, name: facts.name || (known[id] && known[id].name) || '', paid: facts.paid };
    if (JSON.stringify(next) !== JSON.stringify(known[id])) { known[id] = next; changed = true; }
  }
  if (changed) {
    try { fs.writeFileSync(memoryFile, JSON.stringify(known, null, 2)); } catch { /* names are a convenience */ }
  }
  return known;
}

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(12); fs.readSync(fd, b, 0, 12, 0); return b; } finally { fs.closeSync(fd); }
}

// Sounds that can be imported, newest first: { id, name, kind, by, icon, path, ext, savedAt }. `name` and `kind` are ''
// when they aren't known.
function scan(memoryFile, env = process.env) {
  const known = learnNames(memoryFile, env, readSoundLists(env));
  const dir = path.join(dataDir(env), 'cache');
  const byHash = new Map(Object.entries(known).filter(([, k]) => k.hash).map(([id, k]) => [k.hash, id]));
  const newest = new Map();
  let scrambled = 0;
  const paid = new Set();
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* nothing played yet */ }
  for (const e of entries) {
    if (!e.isFile()) continue;
    const file = path.join(dir, e.name);
    try {
      const st = fs.statSync(file);
      if (!st.size || st.size > MAX_BYTES) continue;
      const head = readHead(file), ext = audioExt(head);
      if (!ext) { if (isScrambled(head)) scrambled++; continue; }
      const stem = path.parse(e.name).name.toLowerCase();
      const m = stem.match(/^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(-\d{13})?/);
      const id = (m && m[1]) || byHash.get(stem) || stem;
      const published = !!(m && m[2]);   // the name alone gives this away
      if (known[id] && known[id].paid) { paid.add(id); continue; }
      const prev = newest.get(id);
      if (!prev || st.mtimeMs > prev.savedAt) {
        const k = known[id] || {};
        newest.set(id, { id, name: k.name || '', kind: k.kind || (published ? 'shared' : ''), by: k.by || '', icon: k.icon || '', stem,
          pictureStem: published ? stem : '', path: file, ext, savedAt: st.mtimeMs });
      }
    } catch { /* in use or just removed */ }
  }
  return { sounds: [...newest.values()].sort((a, b) => b.savedAt - a.savedAt), paidSkipped: paid.size, scrambled };
}

// Saves a sound's Voicemod picture as a JPEG. Resolves to false when there isn't one or it can't be fetched.
async function savePicture(sound, dest, ffmpeg) {
  // A published sound's picture has the same name as its audio, so it can be found even when no list mentions it.
  const urls = sound.icon ? [sound.icon] : sound.pictureStem
    ? ['webp', 'jpg', 'png'].map((x) => `https://us-tuna-sounds-images.voicemod.net/${sound.pictureStem}.${x}`) : [];
  for (const url of urls) {
    const tmp = path.join(os.tmpdir(), 'ytsb-' + path.basename(dest) + '.img');
    try {
      const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!res.ok || !/^image\//.test(res.headers.get('content-type') || 'image/')) continue;
      const data = Buffer.from(await res.arrayBuffer());
      if (!data.length || data.length > 5 * 1024 * 1024) continue;
      fs.writeFileSync(tmp, data);
      const code = await new Promise((resolve) => {
        const c = spawn(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmp, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', dest], { windowsHide: true, stdio: 'ignore' });
        c.on('error', () => resolve(1)); c.on('close', resolve);
      });
      if (code === 0 && fs.statSync(dest).size) return true;
      fs.rmSync(dest, { force: true });
    } catch { /* offline, missing or unreadable: the sound just has no picture */ }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  return false;
}

module.exports = { isInstalled, scan, learnNames, parsePlayLog, readSoundLists, audioExt, pictureUrl, savePicture };
