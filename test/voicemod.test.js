// Run with: node test/voicemod.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('../lib/voicemod.js');

const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-test-'));
const env = { LOCALAPPDATA: path.join(tmp, 'local'), ProgramFiles: path.join(tmp, 'pf') };
const base = path.join(env.LOCALAPPDATA, 'VoicemodV3');
const memory = path.join(tmp, 'names.json');
const put = (rel, data, when) => {
  const f = path.join(base, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
  if (when) fs.utimesSync(f, when, when);
};
const log = (...records) => Buffer.from(records.map((r) => '2#' + JSON.stringify(r)).join('\n')).toString('base64');
const A = 'b939b268-607d-4cde-9011-23a6b5a577b7', B = 'aaaaaaaa-0000-4000-a000-000000000001', C = 'cccccccc-0000-4000-a000-000000000003';
const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(40)]);

// Installed or not.
assert(!vm.isInstalled(env), 'not installed');
assert(vm.scan(memory, env).sounds.length === 0, 'no Voicemod folder is not an error');
fs.mkdirSync(path.join(env.LOCALAPPDATA, 'Voicemod', 'SDK'), { recursive: true });
assert(!vm.isInstalled(env), 'the folders an uninstall leaves behind do not count as installed');
put('app/last/Voicemod.exe', 'x');
assert(vm.isInstalled(env), 'installed');

// Formats are judged by content, not by file name.
assert(vm.audioExt(ogg) === '.ogg' && vm.audioExt(Buffer.from('RIFF\0\0\0\0WAVE')) === '.wav', 'ogg and wav');
assert(vm.audioExt(Buffer.from('ID3\x03aaaaaaaa')) === '.mp3' && vm.audioExt(Buffer.from([0xff, 0xfb, 0x90, 0])) === '.mp3', 'mp3');
assert(vm.audioExt(Buffer.from('c36a9a0c616c8673120b8e4a', 'hex')) === '' && vm.audioExt(Buffer.alloc(0)) === '', 'unknown data is refused');

// The play log: nested objects, braces and quotes inside names, several records, junk.
let known = vm.parsePlayLog(log({ soundId: A, soundName: 'He said "hi" {lol}', soundTrigger: { source: 0 } }, { soundId: B, soundName: 'Ünï 💥', isPremium: true }));
assert(known[A].name === 'He said "hi" {lol}' && !known[A].paid && known[B].name === 'Ünï 💥' && known[B].paid, 'play log records');
assert(Object.keys(vm.parsePlayLog('not a log at all')).length === 0 && Object.keys(vm.parsePlayLog('')).length === 0, 'junk play log');

// Scanning: names, newest version of a sound, unknown formats ignored, paid sounds left out.
put(`cache/${A}-1000.ogg`, ogg, new Date(2026, 0, 1));
put(`cache/${A}-2000.ogg`, ogg, new Date(2026, 0, 5));
put(`cache/${B}-1.ogg`, ogg, new Date(2026, 0, 3));
put(`cache/${C}-1.ogg`, ogg, new Date(2026, 0, 9));
put('cache/e57e8401d127c106648557a7e48d76c7', Buffer.from('c36a9a0c616c8673120b8e4a', 'hex'));
put('cache/empty.ogg', '');
put('StoredSoundHits', log({ soundId: A, soundName: 'Alpha' }, { soundId: C, soundName: 'Paid one', isPaidContent: true }));
let r = vm.scan(memory, env);
assert(r.sounds.map((s) => s.id).join() === `${A},${B}`, 'newest first, one entry per sound: ' + JSON.stringify(r.sounds));
assert(r.sounds[0].path.endsWith('-2000.ogg') && r.sounds[0].name === 'Alpha' && r.sounds[1].name === '', 'latest version and known name used');
assert(r.paidSkipped === 1, 'paid sound left out and counted');

// Names (and the paid mark) are remembered after Voicemod empties its log.
put('StoredSoundHits', '');
r = vm.scan(memory, env);
assert(r.sounds[0].name === 'Alpha' && r.paidSkipped === 1, 'names survive an emptied log');

// Saved sound lists: real names, built-in vs uploaded, locked ones left out, unrelated pages ignored.
const zlib = require('zlib');
const D = 'dddddddd-0000-4000-a000-000000000004', E = 'eeeeeeee-0000-4000-a000-000000000005', L = 'ffffffff-0000-4000-a000-000000000006';
const M = '12345678-0000-4000-a000-000000000007', H = 'ab'.repeat(32), P = '87654321-0000-4000-a000-000000000008';
const item = (id, name, custom, more = {}) => ({ type: 'sound', id, name, custom, locked: false, audio: { url: 'x' }, ...more });
const small = zlib.gzipSync(JSON.stringify({ items: [item(D, 'Sad Trombone', false), item(B, 'Shared sound', true, { publicStatus: 'published', publicInfo: { ownerName: 'Sam' }, icon: { url: 'https://img.voicemod.net/a.webp' } }), item(M, 'My upload', true, { audio: { url: 'x', hash: H }, icon: { url: 'https://evil.example/x.png' } })] }));
const account = zlib.gzipSync(JSON.stringify({ id: 'someone', name: 'A Person', email: 'a@b.c' }));
const big = zlib.gzipSync(JSON.stringify({ items: [item(L, 'Pro only', false, { locked: true }), { type: 'voice', id: E, name: 'A voice', custom: false }] }));
const data2 = Buffer.alloc(8192 + 1024 * 8);
account.copy(data2, 8192); small.copy(data2, 8192 + 1024 * 4);
const web = 'browserCache/Cache/Cache_Data/';
put(web + 'data_2', data2); put(web + 'f_00001a', big); put(web + 'f_00001b', 'RIFFxxxxWEBP'); put(web + 'data_1', Buffer.alloc(9000)); put(web + 'data_3', Buffer.alloc(100));
for (const id of [D, E, L]) put(`cache/${id}-1.ogg`, ogg, new Date(2026, 0, 2));
put(`cache/${H}`, ogg); put(`cache/${P}-1744464461813.ogg`, ogg); put(`cache/${'cd'.repeat(32)}`, '}TP5dijsfhd4 scrambled');
r = vm.scan(memory, env);
const of = (id) => r.sounds.find((s) => s.id === id);
assert(of(D).name === 'Sad Trombone' && of(D).kind === 'builtin', 'built-in sound named and recognised');
assert(of(B).name === 'Shared sound' && of(B).kind === 'shared' && of(B).by === 'Sam' && of(B).icon === 'https://img.voicemod.net/a.webp', 'published upload named, with its uploader and picture');
assert(of(M) && of(M).name === 'My upload' && of(M).kind === 'mine' && of(M).path.endsWith(H), 'an unpublished upload is found by its hash-named file');
assert(of(M).icon === '' && vm.pictureUrl('http://img.voicemod.net/a') === '' && vm.pictureUrl('https://voicemod.net.evil.example/a') === '', 'pictures only from Voicemod, over https');
assert(of(P).kind === 'shared' && of(P).name === '' && of(P).pictureStem === `${P}-1744464461813`, 'a published upload is recognised by its file name alone');
assert(r.scrambled === 1, 'scrambled file counted, not offered');
assert(!of(L) && r.paidSkipped === 2, 'a locked sound is left out');
assert(of(E).name === '' && of(E).kind === '', 'something that is not a sound teaches nothing');
assert(!/A Person|a@b\.c|someone/.test(fs.readFileSync(memory, 'utf8')), 'nothing is kept from other pages');
fs.rmSync(path.join(base, 'browserCache'), { recursive: true });
r = vm.scan(memory, env);
assert(of(D).kind === 'builtin' && of(B).name === 'Shared sound' && of(M).kind === 'mine', 'what was learnt survives the pages being cleared');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('All Voicemod import tests passed');
