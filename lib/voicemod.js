// Finds sounds the Voicemod desktop app (V3) has saved on this computer, so they can be copied into the library.
// Voicemod keeps sounds in the cloud and saves a file in its cache folder when one is played, named by id. Names
// come from its small play log, which it empties from time to time, so names are remembered here once seen.
// Read-only towards Voicemod. Only plain audio files are offered: anything in an unknown (possibly protected)
// format is ignored, and sounds Voicemod marks as paid or premium are left out. Account files are never opened.
const fs = require('fs');
const path = require('path');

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

// Names seen so far, merged with whatever the play log holds right now.
function learnNames(memoryFile, env = process.env) {
  let known = {};
  try { known = JSON.parse(fs.readFileSync(memoryFile, 'utf8')); } catch { /* nothing remembered yet */ }
  let fresh = {};
  try { fresh = parsePlayLog(fs.readFileSync(path.join(dataDir(env), 'StoredSoundHits'), 'utf8')); } catch { /* no log */ }
  if (Object.keys(fresh).some((id) => JSON.stringify(known[id]) !== JSON.stringify(fresh[id]))) {
    known = { ...known, ...fresh };
    try { fs.writeFileSync(memoryFile, JSON.stringify(known, null, 2)); } catch { /* names are a convenience */ }
  }
  return known;
}

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(12); fs.readSync(fd, b, 0, 12, 0); return b; } finally { fs.closeSync(fd); }
}

// Sounds that can be imported, newest first: { id, name, path, ext, savedAt }. `name` is '' when it isn't known.
function scan(memoryFile, env = process.env) {
  const known = learnNames(memoryFile, env);
  const dir = path.join(dataDir(env), 'cache');
  const newest = new Map();
  const paid = new Set();
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* nothing played yet */ }
  for (const e of entries) {
    if (!e.isFile()) continue;
    const file = path.join(dir, e.name);
    try {
      const st = fs.statSync(file);
      const ext = st.size && st.size <= MAX_BYTES ? audioExt(readHead(file)) : '';
      if (!ext) continue;
      const m = e.name.match(/^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i);   // <sound id>-<version>.ogg
      const id = m ? m[1].toLowerCase() : path.parse(e.name).name;
      if (known[id] && known[id].paid) { paid.add(id); continue; }
      const prev = newest.get(id);
      if (!prev || st.mtimeMs > prev.savedAt) newest.set(id, { id, name: (known[id] && known[id].name) || '', path: file, ext, savedAt: st.mtimeMs });
    } catch { /* in use or just removed */ }
  }
  return { sounds: [...newest.values()].sort((a, b) => b.savedAt - a.savedAt), paidSkipped: paid.size };
}

module.exports = { isInstalled, scan, learnNames, parsePlayLog, audioExt };
