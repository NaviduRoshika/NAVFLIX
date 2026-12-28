'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const qr = require('./qr');
const probe = require('./probe');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');

// Started from the desktop icon there is no console to print to, so the launcher
// names a log file instead, and everything that would have been printed goes
// there. Writing to the file directly, not to a pipe the launcher reads, is on
// purpose: the launcher exits while a film is still playing, and a pipe with
// nobody at the other end would take the server down with it.
if (process.env.NAVFLIX_LOG) {
  const logFile = process.env.NAVFLIX_LOG;
  const util = require('util');
  const write = (args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : util.inspect(a))).join(' ');
    try { fs.appendFileSync(logFile, line + '\n'); } catch (e) { /* nowhere left to say it */ }
  };
  console.log = (...args) => write(args);
  console.error = (...args) => write(args);
  console.warn = (...args) => write(args);
  process.on('uncaughtException', (e) => {
    write(['NAVFLIX stopped with an error:', (e && e.stack) || String(e)]);
    process.exit(1);
  });
}
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

// One version number, in package.json, shown everywhere it might be asked for:
// the console on start, the bar at the foot of the app, Settings, and stamped
// into the installer and NAVFLIX.exe when one is built.
const VERSION = (function () {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0'; }
  catch (e) { return '0.0.0'; }
})();
// The port NAVFLIX would like. If another program already has it, startServer()
// moves up to the next free one, and PORT is whatever it actually got.
const PORT_PREFERRED = Number(process.env.PORT || 6280);
let PORT = PORT_PREFERRED;
// Lets a copy that is starting up recognise one already running from this same
// folder: the random id tells this process from any other, the hash says which
// folder it runs from without saying where that is.
const INSTANCE = crypto.randomBytes(8).toString('hex');
const ROOT_TAG = crypto.createHash('sha1').update(path.resolve(ROOT).toLowerCase()).digest('hex').slice(0, 16);

// ------------------------------------------------------------- portability
//
// The app and your films may sit on the same removable disk, which turns up as
// E:\ on one machine and /media/you/Films on another. Absolute paths would break
// on every move, so anything living on the same volume as the app is stored
// relative to the app folder, and resolved back to absolute on load. Paths
// genuinely elsewhere stay absolute, because they have to.
//
// Separators are stored as "/" throughout. Windows accepts them everywhere, and
// it means a progress key written on one machine matches on the other.

function slash(p) {
  return String(p == null ? '' : p).split('\\').join('/');
}

// path.isAbsolute only understands the host platform, so a Windows path read on
// Linux would look relative and get resolved into nonsense. Recognise both.
function looksAbsolute(p) {
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('//') || p.startsWith('\\\\');
}

// Two levels of climbing, no more. E:\NAVFLIX beside E:\Films is one folder up
// and clearly part of the same bundle; something five levels up merely happens
// to share a drive letter today. Making that relative would quietly repoint it
// at the wrong disk the moment the app folder moves on its own, whereas the
// absolute path would still have been right.
const MAX_CLIMB = 2;

function toStored(abs) {
  if (!abs) return '';
  const rel = path.relative(ROOT, abs);
  // Across Windows volumes path.relative gives back an absolute path. That is
  // the signal that this folder will not travel with us.
  if (!rel || path.isAbsolute(rel)) return slash(abs);
  const climb = rel.split(/[\\/]/).filter((seg) => seg === '..').length;
  if (climb > MAX_CLIMB) return slash(abs);
  return slash(rel);
}

function fromStored(p) {
  if (!p) return '';
  if (looksAbsolute(p)) return path.normalize(p);
  return path.resolve(ROOT, p.split('/').join(path.sep));
}

const VIDEO_EXT = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.m4v', '.wmv', '.flv',
  '.webm', '.ts', '.m2ts', '.mpg', '.mpeg', '.ogv', '.3gp', '.divx',
]);

// A VLC shipped inside the app folder wins over an installed one, so a drive
// carried between machines uses the same player everywhere. VideoLAN publish no
// Linux build, so there the system package is still the only option.
const BUNDLED_VLC = IS_WIN
  ? path.join(ROOT, 'runtime', 'vlc', 'vlc.exe')
  : path.join(ROOT, 'runtime', 'vlc', 'vlc');

function vlcCandidates() {
  const home = os.homedir();
  const bundled = [];
  try { if (fs.existsSync(BUNDLED_VLC)) bundled.push(BUNDLED_VLC); } catch (e) {}

  if (IS_WIN) {
    return bundled.concat([
      'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
      'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe',
      path.join(home, 'scoop', 'apps', 'vlc', 'current', 'vlc.exe'),
    ]);
  }
  if (IS_MAC) {
    return bundled.concat([
      '/Applications/VLC.app/Contents/MacOS/VLC',
      path.join(home, 'Applications/VLC.app/Contents/MacOS/VLC'),
      '/opt/homebrew/bin/vlc',
      '/usr/local/bin/vlc',
    ]);
  }
  return bundled.concat([
    '/usr/bin/vlc',
    '/usr/local/bin/vlc',
    '/snap/bin/vlc',
    // Flatpak exports a real executable that forwards CLI arguments.
    '/var/lib/flatpak/exports/bin/org.videolan.VLC',
    path.join(home, '.local/share/flatpak/exports/bin/org.videolan.VLC'),
  ]);
}

// Last resort on Unix: whatever "vlc" resolves to on PATH.
function vlcOnPath() {
  if (IS_WIN) return null;
  try {
    const found = execFileSync('which', ['vlc'], { encoding: 'utf8' }).trim();
    return found && fs.existsSync(found) ? found : null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- state

// v2 shape:
// { version, activeId, vlcPath, fullscreen, collections: [
//     { id, name, path, episodeMinutes, progress:{rel:{...}}, day:{key,secondsWatched}, history:[] }
// ]}

// Set by load() when it has just read a pre-portable state file.
let pendingPortableSave = false;

let state = load();

function newId() {
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Tags are yours, not the catalogue's: "anime", "comfort", "with dad" — the
// things no film database knows about your library. They sit on the folder
// rather than on each file, because that is how you already think about them
// (Naruto is anime, all two hundred episodes of it) and because eighty-one
// decisions is a job you will finish where three thousand is not.
//
// Everything is lowercased and trimmed. Left alone, "Anime", "anime " and
// "ANIME" become three different tags that each filter out most of what you
// wanted, and you would never see why.
// The limits live inside because load() runs near the top of this file, before a
// const declared out here would be initialised — a hoisted function can be called
// that early, the constants it closes over cannot.
function cleanTags(v) {
  const TAG_MAX = 24;
  const TAGS_MAX = 12;
  const raw = Array.isArray(v) ? v : String(v || '').split(',');
  const out = [];
  for (const t of raw) {
    const tag = String(t || '').toLowerCase().trim().replace(/\s+/g, ' ').slice(0, TAG_MAX);
    if (!tag) continue;
    if (out.indexOf(tag) === -1) out.push(tag);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

function blankCollection(dir, name) {
  return {
    id: newId(),
    name: name || path.basename(dir) || dir,
    path: dir,
    episodeMinutes: 60,
    // New folders start in whole-film mode: play it through. Switch it off per
    // collection to get the daily-sitting behaviour.
    fullMode: true,
    progress: {},
    day: { key: '', secondsWatched: 0 },
    history: [],
    // 'auto' follows the filenames; 'series' and 'films' overrule them.
    shape: 'auto',
    tags: [],
    // Filled in on the first scan; kept so an offline drive stays identifiable.
    isSeries: false,
    seasonCount: 0,
    // How many times you have been through it, and whether it is through now.
    // The flag is what tells one completion from the same one seen again.
    timesWatched: 0,
    complete: false,
  };
}

// The phone remote is off until you turn it on, because switching it on binds
// the server to the network instead of just this machine.
function blankRemote() {
  return { enabled: false, pin: '', tokens: [] };
}

// A 6-digit code you can read off the console and type on a phone. Stable
// across restarts so a paired phone stays paired.
function newPin() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// Every non-loopback IPv4 the machine answers on, so the console can print
// an address the phone can actually reach.
// Not every address this machine holds is one your phone can reach, and the
// order the OS lists them in means nothing. Two kinds are worse than useless:
//
//   - a /32 netmask, which is a point-to-point link with no network behind it.
//     Corporate VPN clients hand these out; a Fortinet adapter sitting on
//     10.x with mask 255.255.255.255 looks like a LAN address and is not.
//   - 169.254.x.x, which is what an interface assigns itself when no DHCP
//     server ever answered. Unplugged ports and idle Bluetooth adapters.
//
// What survives is ranked so the likeliest home network leads, because the
// first address is the one the QR code encodes.
const VIRTUAL_IFACE = /(vpn|virtual|vmware|virtualbox|hyper-?v|vethernet|tailscale|wireguard|tap-|bluetooth|docker)/i;

function addressRank(entry) {
  let score = 0;
  if (entry.address.startsWith('192.168.')) score += 30;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)) score += 20;
  else if (entry.address.startsWith('10.')) score += 10;
  if (VIRTUAL_IFACE.test(entry.name)) score -= 25;
  return score;
}

function lanAddresses() {
  const found = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const a of ifaces[name] || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.netmask === '255.255.255.255') continue;   // nothing is behind a /32
      if (a.address.startsWith('169.254.')) continue;  // DHCP never answered
      found.push({ address: a.address, name: name });
    }
  }
  found.sort((x, y) => addressRank(y) - addressRank(x));
  return found.map((f) => f.address);
}

// Bring one collection into the shape the running app expects: absolute native
// path, progress keyed with "/" whichever machine wrote it, and subtitle files
// resolved back from their stored form.
// Downloaded subtitles are ours and live in data/subs, so they always travel
// with the app. If the stored path has gone stale — the folder was copied to a
// new machine while the path still named the old one — the file itself is
// almost certainly sitting right there under its hashed name.
// Cached artwork is filed under sha1(collection id + relative path), so
// switching the separator silently changes every filename. Left alone that
// would orphan the whole cache and send you back to the network for posters you
// already have on disk. Rename them to match the new key instead.
//
// DATA_DIR rather than ART_DIR because this runs during load(), before the
// later const declarations have been initialised.
function migrateArtKey(cid, oldRel, newRel) {
  const named = (rel, kind) => path.join(
    DATA_DIR, 'art',
    crypto.createHash('sha1').update(cid + '|' + rel).digest('hex') +
      (kind === 'bg' ? '-bg' : '') + '.jpg'
  );
  for (const kind of ['', 'bg']) {
    const from = named(oldRel, kind);
    const to = named(newRel, kind);
    try {
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
    } catch (e) { /* worst case the image is fetched again */ }
  }
}

function reseatSub(stored) {
  const p = fromStored(stored);
  try { if (fs.existsSync(p)) return p; } catch (e) {}

  const here = path.join(DATA_DIR, 'subs', path.basename(slash(stored)));
  try { if (fs.existsSync(here)) return here; } catch (e) {}

  return p;                    // genuinely gone; the UI will offer a re-download
}

function portCollection(c) {
  c.path = fromStored(c.path);

  const prog = {};
  for (const key of Object.keys(c.progress || {})) {
    const r = c.progress[key];
    if (r && r.extSub && r.extSub.file) {
      r.extSub = Object.assign({}, r.extSub, { file: reseatSub(r.extSub.file) });
    }
    // A state file written on Windows keyed everything with backslashes. Those
    // keys would never match a scan done on Linux, so the whole watch history
    // would silently look unwatched.
    const key2 = slash(key);
    if (key2 !== key) migrateArtKey(c.id, key, key2);
    prog[key2] = r;
  }
  c.progress = prog;

  c.history = (c.history || []).map((h) =>
    (h && h.file) ? Object.assign({}, h, { file: slash(h.file) }) : h);

  return c;
}

// What the state file holds: the parsed object; null when there is no file yet;
// or { unreadable: why } when there is a file and it cannot be read or parsed.
//
// Those last two used to be the same answer, and that is how a library was lost.
// A failing drive refused to read state.json, NAVFLIX took "cannot read it" for
// "there is none", started with an empty library, and its first save wrote that
// empty library over the real one. A drive that cannot read a file one minute can
// often still write one the next.
function readStateFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { unreadable: (e && (e.code || e.message)) || 'could not be read' };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return { unreadable: 'it is not a progress file' };
    return parsed;
  } catch (e) {
    return { unreadable: 'it is damaged' };
  }
}

// There is a state file and it cannot be read. Never start empty over it:
//   set it aside untouched, in case it can still be rescued;
//   start from the newest daily backup that does read;
//   and if none does, do not start at all, so nothing can be overwritten.
// Plain functions and literals only: this runs from the top of the file, before
// any constant declared further down has been initialised.
function recoverState(why) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const aside = STATE_FILE + '.unreadable-' + stamp;
  try { fs.copyFileSync(STATE_FILE, aside); } catch (e) { /* the drive may not allow even that */ }

  const dir = path.join(DATA_DIR, 'backups');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  } catch (e) { /* no backups folder */ }

  for (const name of names) {
    const got = readStateFile(path.join(dir, name));
    if (got && !got.unreadable && Array.isArray(got.collections)) {
      console.log('');
      console.log('   ! Your progress file could not be read (' + why + ').');
      console.log('     It is kept, untouched, as ' + path.basename(aside) + ',');
      console.log('     and NAVFLIX has started from the backup ' + name + ' instead.');
      load.recoveredFrom = name;
      return got;
    }
  }

  console.log('');
  console.log('   ! Your progress file could not be read (' + why + '), and no backup');
  console.log('     in data/backups could be read either. NAVFLIX has not started, so');
  console.log('     that nothing can be overwritten. If this is on an external drive,');
  console.log('     check the drive first, then look in data/ and data/backups/.');
  process.exit(1);
}

function load() {
  let raw = readStateFile(STATE_FILE);
  if (raw && raw.unreadable) raw = recoverState(raw.unreadable);

  // The portable format stores paths relative to the app folder. The first time
  // an older state file is read, keep a copy of it: the conversion is not
  // something you want to discover was wrong with no way back.
  const converting = !!(raw && !raw.portable);
  if (converting) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      fs.copyFileSync(STATE_FILE, STATE_FILE + '.before-portable-' + stamp + '.bak');
      console.log('   Saved a backup of your progress before converting it to the');
      console.log('   portable format: data/state.json.before-portable-*.bak');
    } catch (e) { /* not fatal; the conversion is reversible by hand */ }
    pendingPortableSave = true;
  }

  const fresh = { version: 2, activeId: '', vlcPath: '', vlcPaths: {}, fullscreen: true,
    tmdbKey: '', openOnStart: true, backgroundScan: true, backgroundFetch: true,
    audioEven: 'off',
    remote: blankRemote(), collections: [] };
  if (!raw) return fresh;

  // Already v2.
  if (Array.isArray(raw.collections)) {
    return {
      version: 2,
      activeId: raw.activeId || (raw.collections[0] && raw.collections[0].id) || '',
      vlcPath: raw.vlcPath || '',
      // One remembered VLC per platform, so two laptops sharing this disk do not
      // keep overwriting each other. An older single path seeds this machine.
      vlcPaths: Object.assign(
        raw.vlcPath ? { [process.platform]: raw.vlcPath } : {},
        raw.vlcPaths || {}
      ),
      fullscreen: raw.fullscreen !== false,
      tmdbKey: raw.tmdbKey || '',
      // Absent in older state files, and the old behaviour was to open.
      openOnStart: raw.openOnStart !== false,
      // off | gentle | strong. Off by default: it changes how everything sounds,
      // which is not a thing to do to someone without being asked.
      audioEven: ['gentle', 'strong'].indexOf(raw.audioEven) >= 0 ? raw.audioEven : 'off',
      // Both on unless you turned them off. The second one reaches the network,
      // which is why it is a switch of its own rather than folded into the first.
      backgroundScan: raw.backgroundScan !== false,
      backgroundFetch: raw.backgroundFetch !== false,
      remote: Object.assign(blankRemote(), raw.remote || {}),
      collections: raw.collections.map((c) => portCollection({
        id: c.id || newId(),
        name: c.name || path.basename(c.path || '') || 'Collection',
        path: c.path || '',
        episodeMinutes: Number(c.episodeMinutes) || 60,
        fullMode: !!c.fullMode,
        progress: c.progress || {},
        day: Object.assign({ key: '', secondsWatched: 0 }, c.day),
        history: c.history || [],
        seriesMeta: c.seriesMeta || null,
        shape: (c.shape === 'series' || c.shape === 'films') ? c.shape : 'auto',
        tags: cleanTags(c.tags),
        timesWatched: Number(c.timesWatched) || 0,
        complete: c.complete === true,
        // Cached shape, so a collection on an unplugged drive still knows
        // whether it is a show. Refreshed whenever the folder is readable.
        isSeries: !!c.isSeries,
        seasonCount: Number(c.seasonCount) || 0,
        // What happened the last time artwork was fetched, for the Artwork page.
        artLast: (c.artLast && typeof c.artLast === 'object') ? c.artLast : null,
      })),
    };
  }

  // v1 -> v2: the single library becomes the first collection, progress intact.
  const migrated = Object.assign({}, fresh, {
    vlcPath: raw.vlcPath || '',
    fullscreen: raw.fullscreen !== false,
    tmdbKey: raw.tmdbKey || '',
  });
  if (raw.libraryPath || (raw.progress && Object.keys(raw.progress).length)) {
    const c = blankCollection(raw.libraryPath || '', '');
    c.episodeMinutes = Number(raw.episodeMinutes) || 60;
    c.progress = raw.progress || {};
    c.day = Object.assign({ key: '', secondsWatched: 0 }, raw.day);
    c.history = raw.history || [];
    migrated.collections.push(c);
    migrated.activeId = c.id;
    console.log('   Migrated your existing library into a collection: ' + c.name);
  }
  return migrated;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 200);
}

// The in-memory state always holds absolute, native paths so the rest of the
// code never has to think about this. Only the file on disk is portable.
function onDisk(st) {
  return Object.assign({}, st, {
    portable: true,
    collections: st.collections.map((c) => {
      const prog = {};
      for (const rel of Object.keys(c.progress || {})) {
        const r = c.progress[rel];
        prog[rel] = (r && r.extSub && r.extSub.file)
          ? Object.assign({}, r, {
              extSub: Object.assign({}, r.extSub, { file: toStored(r.extSub.file) }),
            })
          : r;
      }
      return Object.assign({}, c, { path: toStored(c.path), progress: prog });
    }),
  });
}

// state.json is the only thing here that cannot be rebuilt. The videos are on
// the drive, the artwork can be fetched again, but every position, every mark,
// and every subtitle offset tuned by hand lives in this one file — which is
// rewritten constantly, on an external drive, that gets unplugged.
//
// Two different accidents, so two different defences.
//
// A torn write is the sharper one. writeFileSync empties the file and then
// fills it, so losing power in that gap leaves no good copy of anything at
// all. Saving now goes to a temp file which is renamed into place, and rename
// is atomic on NTFS and ext4 alike: the old file stays whole and readable
// until the moment the new one is complete.
//
// The other is a save that succeeds but stores something wrong — a bug, or a
// folder removed by mistake. Renaming cannot help there, so a copy of the last
// file known to parse is kept once a day, ten days deep.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = 10;
const BACKUP_NAME = /^state-\d{4}-\d{2}-\d{2}\.json$/;

// Copies the file that is about to be replaced, not the state about to be
// written: the point is to keep something that has already proved itself
// readable. A backup failing must never stop a save, so everything here is
// best-effort and silent.
function backupIfDue() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;              // nothing to keep yet

    const dest = path.join(BACKUP_DIR, 'state-' + dayKey() + '.json');
    if (fs.existsSync(dest)) return;                     // today is already kept

    // Never file a corrupt state as a good copy. This parse runs once a day,
    // so the cost of reading it does not matter.
    const text = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || !Array.isArray(parsed.collections)) return;

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(dest, text);

    // The names sort the same way the dates do, so the oldest are simply the
    // ones off the front.
    const kept = fs.readdirSync(BACKUP_DIR).filter((f) => BACKUP_NAME.test(f)).sort();
    for (const old of kept.slice(0, Math.max(0, kept.length - BACKUP_KEEP))) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (e) { /* leave it */ }
    }
  } catch (e) { /* a missing backup is not worth failing a save over */ }
}

function saveNow() {
  clearTimeout(saveTimer);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  backupIfDue();

  // The last line of defence: an empty library never silently replaces a real
  // one. Removing every folder on purpose still saves, but the file it replaces
  // is copied into data/backups first, and if that copy cannot be made, nothing
  // is written at all.
  if (!state.collections.length) {
    let size = 0;
    try { size = fs.statSync(STATE_FILE).size; } catch (e) { /* no file yet */ }
    if (size > 64 * 1024) {
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
        fs.copyFileSync(STATE_FILE, path.join(DATA_DIR, 'backups', 'before-empty-' + stamp + '.json'));
      } catch (e) {
        console.log('   ! Not saving an empty library over the existing one, which could not be backed up first.');
        return;
      }
    }
  }

  const text = JSON.stringify(onDisk(state), null, 2);
  const tmp = STATE_FILE + '.tmp';

  // fsync before the rename, or the rename can land while the new file is
  // still only in the drive’s write cache — which on a yanked USB disk means
  // swapping a good file for an empty one.
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, STATE_FILE);
}

// Commit the converted state immediately. Waiting for the next incidental save
// left the file in the old format indefinitely, which meant the backup was
// taken again on every single start. This runs here rather than beside load()
// because saveTimer above is a 'let' and is not initialised any earlier.
if (pendingPortableSave) {
  saveNow();
  pendingPortableSave = false;
}

function dayKey(d) {
  d = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// ---------------------------------------------------------------- collections

function findCollection(id) {
  return state.collections.find((c) => c.id === id) || null;
}

function activeCollection() {
  return findCollection(state.activeId) || state.collections[0] || null;
}

function rollDay(c) {
  const k = dayKey();
  if (c.day.key !== k) {
    c.day = { key: k, secondsWatched: 0 };
    save();
  }
}

// How long one sitting runs. It used to be a daily ration that shrank as you
// watched; it is now simply the episode length, so a second episode is just a
// second press. The day counter still ticks, but only as a statistic.
function sittingLength(c) {
  rollDay(c);
  return Math.max(0, c.episodeMinutes * 60);
}

// ---------------------------------------------------------------- library scan

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const SCAN_TTL = 8000;
const scanCache = new Map(); // path -> { at, files }

// While a film is playing the drive belongs to VLC. Walking ninety folders costs
// well over two seconds of head movement on a USB disk, and the page polls often
// enough to pay that every eight seconds — which is exactly what an intermittent
// few-second stutter in the video looks like. Nothing about the file list can
// change in a way that matters before the film ends, so an answer already in hand
// is served however old it is, and the walk waits.
function scanTtl() {
  return session ? Infinity : SCAN_TTL;
}

function scanLibrary(dir) {
  const now = Date.now();
  const hit = scanCache.get(dir);
  if (hit && now - hit.at < scanTtl()) return hit.files;

  const out = [];
  const walk = (abs, rel, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      // Always "/", never the platform separator: these become progress keys and
      // have to match whichever machine wrote them.
      const childRel = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        walk(path.join(abs, e.name), childRel, depth + 1);
      } else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
        let size = 0;
        try { size = fs.statSync(path.join(abs, e.name)).size; } catch (err) { continue; }
        if (size < 20 * 1024 * 1024) continue; // skip samples and featurettes
        out.push({ rel: childRel, size: size });
      }
    }
  };

  if (dir && fs.existsSync(dir)) walk(dir, '', 0);
  out.sort((a, b) => collator.compare(a.rel, b.rel));
  scanCache.set(dir, { at: now, files: out });
  return out;
}

const NOISE = /\s*[\[(]?\b(1080p|720p|480p|2160p|4k|bluray|blu-ray|brrip|bdrip|webrip|web-dl|web-hd|webdl|hdrip|dvdrip|x264|x265|hevc|h264|h265|aac5?|ac3|dts|10bit|hdr|remux|yts|yify|rarbg|galaxyrg|psa|esub|msub|msubs|6ch|dual audio|hindi|tamil|telugu|proper|repack)\b[\])]?/gi;

function tidy(s) {
  return s.replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-\u2013.]+/, '')
    .replace(/[\s\-\u2013(.\[]+$/, '')
    .trim();
}

// Scene filenames put the year right after the title and noise right after the
// year, so cutting at the year is far more reliable than blacklisting tags.
// Uses the LAST year so "Blade Runner 2049 2017" keeps 2049 in the title.
function prettyTitle(rel) {
  const original = path.basename(rel, path.extname(rel));
  let name = original.replace(/[._]+/g, ' ');
  name = name.replace(/\[[^\]]*\]/g, ' ');   // drop [YTS.MX] / [RARBG] tags

  const years = Array.from(name.matchAll(/\b(?:19|20)\d{2}\b/g));
  if (years.length) {
    const y = years[years.length - 1];
    const head = tidy(name.slice(0, y.index));
    if (head) return head + ' (' + y[0] + ')';
  }

  name = tidy(name.replace(NOISE, ''));
  name = name.replace(/-[A-Za-z0-9]{2,12}$/, '');   // trailing -RELEASEGROUP, never a spaced word
  return tidy(name) || original;
}

// ---------------------------------------------------------------- tv series
//
// A folder of episodes needs different treatment from a folder of films: the
// title is an episode number, artwork comes from the show plus a per-episode
// still, and subtitles are looked up per episode rather than per film.

function epCode(s, e) {
  return 'S' + String(s).padStart(2, '0') + 'E' + String(e).padStart(2, '0');
}

function parseEpisode(rel) {
  const base = path.basename(rel, path.extname(rel)).replace(/[._]+/g, ' ');
  const dir = path.dirname(rel).replace(/[._]+/g, ' ');

  const made = (season, episode, at) => ({
    season: season, episode: episode,
    show: tidy(base.slice(0, at).replace(NOISE, '')),
    code: epCode(season, episode),
  });

  // Season and episode together in the filename. Release groups are wildly
  // inconsistent here — s01e01, s02ep1 and [3x01] all turn up in one show.
  const combined = [
    /\bS(\d{1,2})[\s\-]*E(?:P|PISODE)?[\s\-]*(\d{1,3})\b/i,   // S03E04, s02ep1, S03 - E04
    /\b(\d{1,2})\s*x\s*(\d{1,3})\b/i,                          // 3x04, [3x01]
    /\bSeason\s*(\d{1,2})[\s\-]*Episode\s*(\d{1,3})\b/i,
    // "Attack on Titan S1 - 01": the season is marked but the episode is just a
    // number after a dash. The dash is required — without it "S2 2CH x265"
    // would read as season 2, episode 2.
    /\bS(\d{1,2})\s*[-\u2013\u2014]\s*(\d{1,3})\b/i,
  ];
  for (const re of combined) {
    const m = base.match(re);
    if (m) return made(Number(m[1]), Number(m[2]), m.index);
  }

  // Otherwise the season often lives in the folder name and only the episode
  // number is in the file: "Season 2/Episode 05.mkv", "S02/05 - Grilled.mkv".
  const sm = dir.match(/\b(?:season|series|s)\s*(\d{1,2})\b/i);
  if (sm) {
    const em = base.match(/\bE(?:P|PISODE)?[\s\-]*(\d{1,3})\b/i) || base.match(/^\s*(\d{1,3})\b/);
    if (em) return made(Number(sm[1]), Number(em[1]), em.index);
  }

  // A flat folder of "01. Fullmetal Alchemist", "02. The First Day" — a single
  // run of episodes with no season named anywhere, which is how anime and box
  // sets often arrive. Call it season 1.
  //
  // A film shelf is numbered exactly the same way ("01 Iron Man (2008)"), so a
  // year anywhere in the name rules this out. That one test is what keeps MCU,
  // Marvel and DC from turning into season 1 of something.
  // The separator may be punctuation ("066 - Bushy Brow") or nothing at all,
  // because the dots in "01. Fullmetal Alchemist" have already been flattened
  // to spaces by the time this runs.
  const lead = base.match(/^\s*(\d{1,3})(?:\s*[.\-)\]]\s*|\s+)\S/);
  if (lead && !/\b(19|20)\d{2}\b/.test(base)) {
    return made(1, Number(lead[1]), 0);
  }
  return null;
}

// A collection is a series when most of its files look like episodes.
// Working the shape out means running the episode test over every filename in
// the folder. That is cheap once and ruinous per file — and per file is exactly
// how it gets asked for, because findArt, findBackdrop and artComplete each want
// to know whether this is a show before they decide what to fall back to. A
// folder of four hundred episodes was therefore running the test a hundred and
// sixty thousand times to answer a question that cannot change between two files
// in the same folder.
//
// Cached for as long as the directory listing it is derived from, and thrown
// away with it whenever a folder is repointed or rescanned.
const shapeCache = new Map(); // collection id -> { at, shape }

function seriesShape(c) {
  const hit = shapeCache.get(c.id);
  // Same lifetime as the listing it is derived from, playback freeze included:
  // recomputing this would re-read the listing and undo the point of freezing it.
  if (hit && Date.now() - hit.at < scanTtl()) return hit.shape;
  const shape = computeShape(c);
  shapeCache.set(c.id, { at: Date.now(), shape: shape });
  return shape;
}

// Films or a show. Guessed from the filenames, because that is what is actually
// there — but it is a guess, drawn at "most of the folder looks like episodes",
// and a folder can sit the wrong side of that line. A documentary series with
// plain names reads as films; a numbered box set of films reads as a show. So the
// guess can be overruled per collection and the answer kept.
//
// The override is stored rather than inferred, so it survives a rescan, a move to
// another drive, and any later change to the detection rules.
function computeShape(c) {
  const files = scanLibrary(c.path);
  if (!files.length) return null;
  const names = {};
  let eps = 0;
  for (const f of files) {
    const p = parseEpisode(f.rel);
    if (!p) continue;
    eps++;
    if (p.show) names[p.show] = (names[p.show] || 0) + 1;
  }

  const guessed = eps / files.length >= 0.6;
  const series = c.shape === 'series' ? true : (c.shape === 'films' ? false : guessed);
  if (!series) return null;

  // Forcing a folder to be a show may leave nothing that parsed as an episode,
  // so there is no name to take from the files. The folder's own name is the
  // best answer left, and it is usually the right one.
  const show = Object.keys(names).sort((a, b) => names[b] - names[a])[0] || path.basename(c.path);
  return { show: show, episodes: eps };
}

function episodeMeta(c, rel) {
  const p = parseEpisode(rel);
  if (!p) return null;
  const store = (c.seriesMeta && c.seriesMeta.episodes) || null;
  const hit = store ? store[p.season + ':' + p.episode] : null;
  return Object.assign({}, p, hit || {});
}

// "S03E04 · XXII." when the episode name is known, otherwise just the code.
function displayTitle(c, rel, series) {
  if (!series) return prettyTitle(rel);
  const m = episodeMeta(c, rel);
  if (!m) return prettyTitle(rel);
  return m.name ? m.code + ' · ' + m.name : m.code;
}

// ---------------------------------------------------------------- subtitles
//
// Matroska files carry subtitles as separate tracks inside the container. VLC
// will not show one unless told which, and picking well is fiddly: the plain
// "English" track sits alongside Forced (foreign dialogue only), SDH (adds
// [explosion] cues) and Commentary variants, and plenty of releases leave the
// language code as "und" while putting "English" in the track name instead.
//
// This reads the track table straight out of the file header. No ffmpeg.

// The container parsing lives in probe.js, which reads the same track table
// for the Details view. One reader, one set of edge cases.
const subCache = new Map(); // absolute path -> { mtimeMs, size, tracks }

// VLC numbers its streams by the track's position in the file, and that is
// exactly what --sub-track-id expects. Verified against VLC's reported ids.
// Bumped whenever what is stored means something different. 2 was a mistake —
// ids briefly became the file's TrackNumber, which VLC does not use — and 3 puts
// them back to positions, so every list written under 2 has to be read again.
const TRACKS_V = 3;

function subtitleTracks(c, rel) {
  const file = path.join(c.path, rel);
  if (!/\.mkv$/i.test(file)) return [];       // only Matroska is parsed here

  let st;
  try { st = fs.statSync(file); } catch (e) { return []; }
  // TRACKS_V changes whenever what is stored means something different. It went
  // to 2 when ids stopped being positions and became the file's own track
  // numbers: every list read before that names its tracks wrongly, and mtime and
  // size cannot tell, because the file did not change — the reading of it did.
  const hit = subCache.get(file);
  if (hit && hit.v === TRACKS_V && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.tracks;

  // Remembered from last time. Working this out means opening the video and
  // reading a megabyte of it, so a whole season costs real seconds on a USB
  // disk — and the answer only changes if the file itself does. Size and mtime
  // say whether it has.
  const saved = (c.progress && c.progress[rel] && c.progress[rel].tracks) || null;
  if (saved && saved.v === TRACKS_V && saved.mtimeMs === st.mtimeMs && saved.size === st.size) {
    subCache.set(file, {
      v: TRACKS_V, mtimeMs: st.mtimeMs, size: st.size,
      tracks: saved.list, audio: saved.audio,
    });
    return saved.list;
  }

  let all = [];
  try { all = probe.matroskaTracks(file); } catch (e) { all = []; }

  const tracks = [];
  all.forEach((t, position) => {
    if (t.type !== 'subtitle') return;
    const lang = (t.lang || '').toLowerCase();
    tracks.push({
      // Position in the track list, and NOT the file's own TrackNumber.
      //
      // Those look interchangeable and are not. A file with video, audio and
      // three subtitles numbers its tracks 1..5, so the first subtitle carries
      // TrackNumber 3 while sitting at position 2 — and VLC's --sub-track-id
      // wants the position. Switching to TrackNumber here was tested against
      // Captain America and produced the Indonesian subtitle: asking for 3 got
      // the track numbered 4. The number is parsed and kept anyway, because it
      // is a real fact about the file, but it is not what VLC is asking for.
      id: position,
      number: t.number,
      lang: t.lang || '',
      name: t.name || '',
      codec: t.codec || '',
      bitmap: /pgs|vobsub|dvbsub/i.test(t.codec || ''),
      def: !!t.def,
      untagged: !lang || lang === 'und' || lang === 'mis' || lang === 'zxx',
    });
  });

  // The audio tracks come out of the same read, so they are kept in the same
  // place. Opening the file costs a megabyte off a USB disk; doing it twice to
  // answer two questions about one pass would be careless.
  const audio = [];
  all.forEach((t, position) => {
    if (t.type !== 'audio') return;
    audio.push({
      id: position,               // same numbering as the subtitle ids above
      number: t.number,
      lang: t.lang || '',
      name: t.name || '',
      codec: t.codec || '',
      channels: Number(t.channels) || 0,
      def: !!t.def,
    });
  });

  subCache.set(file, { v: TRACKS_V, mtimeMs: st.mtimeMs, size: st.size, tracks: tracks, audio: audio });
  if (c.progress) {
    rec(c, rel).tracks = { v: TRACKS_V, mtimeMs: st.mtimeMs, size: st.size, list: tracks, audio: audio };
    save();
  }
  return tracks;
}

// The audio half of the same cache entry. A file read before this existed has a
// list of subtitles and no audio at all; `undefined` there means "not looked at",
// which is the one case worth re-reading for, and an empty array means "looked,
// found none". Distinguishing them is what stops a silent file being reopened on
// every single request.
function audioTracks(c, rel) {
  const file = path.join(c.path, rel);
  if (!/\.mkv$/i.test(file)) return [];

  let st;
  try { st = fs.statSync(file); } catch (e) { return []; }

  const hit = subCache.get(file);
  if (hit && hit.v === TRACKS_V && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.audio) return hit.audio;

  const saved = (c.progress && c.progress[rel] && c.progress[rel].tracks) || null;
  if (saved && saved.v === TRACKS_V && saved.mtimeMs === st.mtimeMs && saved.size === st.size && saved.audio) {
    return saved.audio;
  }

  // Neither cache knows the audio, which means this file was read before audio
  // was collected. subtitleTracks would happily answer from that same stale
  // entry and never open the file, so the entry has to go first — otherwise the
  // picker stays empty forever on every file already in the library.
  subCache.delete(file);
  if (c.progress && c.progress[rel] && c.progress[rel].tracks) delete c.progress[rel].tracks;

  subtitleTracks(c, rel);      // one read now fills in both halves
  const now = subCache.get(file);
  return (now && now.audio) || [];
}

// Matroska stores codecs as "A_AAC" or "A_MPEG/L3", which is the container's
// business and not something to show anyone. Anything unrecognised still comes
// out tidier than it went in rather than being dropped.
const AUDIO_CODEC_NAMES = {
  A_AAC: 'AAC', A_AC3: 'AC3', A_EAC3: 'E-AC3', A_DTS: 'DTS',
  A_TRUEHD: 'TrueHD', A_FLAC: 'FLAC', A_OPUS: 'Opus', A_VORBIS: 'Vorbis',
  A_PCM: 'PCM', A_MPEG: 'MP3',
};

function audioCodecName(codec) {
  const short = String(codec || '').toUpperCase().split('/')[0];
  return AUDIO_CODEC_NAMES[short] || short.replace(/^A_/, '') || String(codec || '');
}

// "English · 5.1 · AC3", and enough of a fallback that a nameless track is still
// distinguishable from the one below it.
function audioLabel(t) {
  const bits = [];
  bits.push(probe.langName(t.lang) || (t.lang ? t.lang : 'Untagged'));
  if (t.channels === 1) bits.push('mono');
  else if (t.channels === 2) bits.push('stereo');
  else if (t.channels > 2) bits.push((t.channels - 1) + '.1');
  if (t.codec) bits.push(audioCodecName(t.codec));
  if (t.name) bits.push(t.name);
  return bits.join(' \u00b7 ');
}

// What the picker shows, and what play() should ask VLC for.
//
// Auto deliberately passes no flag at all: VLC's own default is what has always
// happened, and a picker that changes the sound merely by existing would be a
// surprise. Only an explicit choice sends anything.
function audioFor(c, rel) {
  const tracks = audioTracks(c, rel);
  const saved = (c.progress && c.progress[rel] && c.progress[rel].audio);
  const counts = {};
  tracks.forEach((t) => { const l = audioLabel(t); counts[l] = (counts[l] || 0) + 1; });

  const options = tracks.map((t) => {
    const l = audioLabel(t);
    return {
      id: t.id,
      label: counts[l] > 1 ? l + ' \u00b7 track ' + t.id : l,
      channels: t.channels,
      def: t.def,
      // Releases label these in the track name and nowhere else, so the name is
      // the only thing there is to go on. It matters because a commentary is
      // very often the stereo track sitting beside a 5.1 one, and that is
      // exactly the shape the picker would otherwise recommend.
      commentary: /\bcommentar(y|ies)\b|\bcommentary\b|\bdirector'?s? cut\b/i.test(t.name || ''),
    };
  });

  const chosen = options.some((o) => o.id === saved) ? saved : undefined;
  const active = chosen !== undefined ? options.find((o) => o.id === chosen) : null;
  return {
    tracks: options,
    choice: chosen === undefined ? 'auto' : chosen,
    activeId: chosen === undefined ? null : chosen,
    activeLabel: active ? active.label : null,
  };
}

function isEnglish(t) {
  return /^(en|eng)\b/.test((t.lang || '').toLowerCase()) || /\benglish\b/i.test(t.name || '');
}

function subKind(t) {
  const n = (t.name || '').toLowerCase();
  if (/comment/.test(n)) return 'commentary';
  if (/forced/.test(n)) return 'forced';
  if (/sdh|hearing|hoh|caption/.test(n)) return 'sdh';
  if (/sign|song/.test(n)) return 'signs';
  return 'full';
}

// Higher is better. 0 means "never choose this automatically".
function scoreSub(t) {
  if (!isEnglish(t)) return 0;
  const kind = subKind(t);
  if (kind === 'commentary') return 0;        // never matches the audio you hear
  let s = 100;
  if (kind === 'forced') s -= 60;             // stays silent through an English film
  if (kind === 'signs') s -= 50;
  if (kind === 'sdh') s -= 25;                // watchable, just noisier
  if (!t.bitmap) s += 12;                     // text scales and restyles
  if (t.def) s += 5;
  return s;
}

const LANG_NAMES = {
  en: 'English', eng: 'English', es: 'Spanish', spa: 'Spanish', fr: 'French', fre: 'French', fra: 'French',
  de: 'German', ger: 'German', deu: 'German', it: 'Italian', ita: 'Italian', pt: 'Portuguese', por: 'Portuguese',
  ru: 'Russian', rus: 'Russian', ja: 'Japanese', jpn: 'Japanese', ko: 'Korean', kor: 'Korean',
  zh: 'Chinese', chi: 'Chinese', zho: 'Chinese', ar: 'Arabic', ara: 'Arabic', hi: 'Hindi', hin: 'Hindi',
  ta: 'Tamil', tam: 'Tamil', te: 'Telugu', tel: 'Telugu', si: 'Sinhala', sin: 'Sinhala',
  nl: 'Dutch', dut: 'Dutch', nld: 'Dutch', sv: 'Swedish', swe: 'Swedish', da: 'Danish', dan: 'Danish',
  no: 'Norwegian', nor: 'Norwegian', fi: 'Finnish', fin: 'Finnish', pl: 'Polish', pol: 'Polish',
  tr: 'Turkish', tur: 'Turkish', cs: 'Czech', cze: 'Czech', ces: 'Czech', el: 'Greek', gre: 'Greek', ell: 'Greek',
  he: 'Hebrew', heb: 'Hebrew', th: 'Thai', tha: 'Thai', id: 'Indonesian', ind: 'Indonesian',
  ms: 'Malay', may: 'Malay', msa: 'Malay', vi: 'Vietnamese', vie: 'Vietnamese',
  hu: 'Hungarian', hun: 'Hungarian', ro: 'Romanian', rum: 'Romanian', ron: 'Romanian',
  sk: 'Slovak', slo: 'Slovak', slk: 'Slovak', is: 'Icelandic', ice: 'Icelandic', isl: 'Icelandic',
  uk: 'Ukrainian', ukr: 'Ukrainian', bg: 'Bulgarian', bul: 'Bulgarian', hr: 'Croatian', hrv: 'Croatian',
};

// Some releases dump the whole release name into the track title, which makes a
// useless 90-character dropdown entry. Treat those as having no name at all.
const JUNK_NAME = /(1080p|720p|480p|2160p|bluray|blu-ray|web-?dl|webrip|bdrip|x264|x265|hevc|ddp?\d|dts|remux|galaxyrg|psa|rarbg|yts|\.mkv|\.mp4)/i;
const BARE_QUALIFIER = /^(sdh|forced|full|commentary|signs|songs|cc|hi|hoh)$/i;

function langName(t) {
  const code = (t.lang || '').toLowerCase();
  return LANG_NAMES[code] || (code && code !== 'und' ? code.toUpperCase() : '');
}

function subLabel(t) {
  const lang = langName(t);
  const name = (t.name || '').trim();
  const usable = name && name.length <= 45 && !JUNK_NAME.test(name);

  if (!usable) return lang || 'Untagged';
  // "SDH" alone reads badly in a list; "English (SDH)" does not.
  if (BARE_QUALIFIER.test(name)) return lang ? lang + ' (' + name.toUpperCase() + ')' : name;
  return name;
}

function autoSub(tracks) {
  let best = null, bestScore = 0;
  for (const t of tracks) {
    const s = scoreSub(t);
    if (s > bestScore) { best = t; bestScore = s; }
  }
  if (best) return best;

  // Nothing declares itself English. A lone untagged track is almost always the
  // English one, so offer it rather than leaving the film bare — but mark it as a
  // guess so the UI can say so.
  //
  // Bitmap tracks were excluded from this, on the reasoning that text is nicer.
  // It is, but that is a reason to prefer text, not to refuse to guess when the
  // only candidate is a picture — and PGS is exactly what a Blu-ray rip carries.
  // A release with an untagged English PGS track alongside tagged Indonesian and
  // Malay ones played with no subtitle at all.
  const untagged = tracks.filter((t) => t.untagged);
  const text = untagged.filter((t) => !t.bitmap);
  const pool = text.length ? text : untagged;
  return pool.length === 1 ? Object.assign({}, pool[0], { guess: true }) : null;
}

// ---- external subtitle files ------------------------------------------------
// Either sitting beside the film already, or fetched by the download button.

const SUB_DIR = path.join(DATA_DIR, 'subs');
const SIDECAR_EXT = ['.srt', '.ass', '.ssa', '.sub', '.vtt'];

function externalSubs(c, rel) {
  const out = [];
  const abs = path.join(c.path, rel);
  const dir = path.dirname(abs);
  const base = path.basename(rel, path.extname(rel));

  // Files you put there yourself always come first. One folder listing rather
  // than a probe per candidate, for the same reason the artwork lookup uses one.
  const index = dirIndex(dir);
  for (const suffix of ['', '.en', '.eng', '.english']) {
    for (const ext of SIDECAR_EXT) {
      const real = index.get((base + suffix + ext).toLowerCase());
      if (!real) continue;
      const p = path.join(dir, real);
      if (!out.some((o) => o.path === p)) {
        out.push({ path: p, label: real, origin: 'beside the film' });
      }
    }
  }

  const r = c.progress[rel];
  if (r && r.extSub && r.extSub.file) {
    try {
      if (fs.existsSync(r.extSub.file)) {
        const cov = r.extSub.coverage ? ' · covers ' + r.extSub.coverage + '%' : '';
        out.push({ path: r.extSub.file, label: 'Downloaded English' + cov, origin: 'downloaded' });
      }
    } catch (e) {}
  }
  return out;
}

function subsFor(c, rel) {
  const tracks = subtitleTracks(c, rel);
  const prog = c.progress[rel] || {};
  const ext = prog.extSub || {};
  const saved = prog.sub;
  const auto = autoSub(tracks);

  // Two tracks can resolve to the same label; a dropdown of identical entries is
  // useless, so collisions get their track number appended.
  const counts = {};
  tracks.forEach((t) => { const l = subLabel(t); counts[l] = (counts[l] || 0) + 1; });
  const labelOf = (t) => {
    const l = subLabel(t);
    return counts[l] > 1 ? l + ' · track ' + t.id : l;
  };

  const external = externalSubs(c, rel);
  const options = tracks.map((t) => ({
    id: t.id, label: labelOf(t), kind: subKind(t),
    bitmap: t.bitmap, untagged: t.untagged, english: isEnglish(t), external: false,
  })).concat(external.map((x, i) => ({
    id: 'x' + i, label: x.label, kind: 'full', bitmap: false,
    untagged: false, english: true, external: true, origin: x.origin,
  })));

  // What beats what, and why.
  //
  // A tagged English track wins outright: it is the right language and, being in
  // the file, it is guaranteed to be in sync.
  //
  // A file you put beside the film yourself also wins over a guess — you chose
  // it deliberately, and that is worth more than any inference here.
  //
  // A *downloaded* file used to beat a guessed track too, and that was wrong. A
  // guess is only ever made when the file holds exactly one track with no
  // language on it, which on a Blu-ray rip is almost always the English one —
  // and it is in sync by construction. A download is a bet that the subtitle
  // matches this particular release, which is precisely the bet that goes wrong:
  // the film plays with subtitles that drift further out the longer it runs.
  // Sync is the property that cannot be fixed by choosing again, so it wins.
  const sidecar = external.reduce(
    (found, x, i) => (x.origin === 'beside the film' ? i : found), -1);

  let autoId = auto ? auto.id : null;
  if (!auto && external.length) autoId = 'x' + (external.length - 1);
  else if (auto && auto.guess && sidecar >= 0) autoId = 'x' + sidecar;

  let activeId = autoId;
  if (saved === 'off') activeId = null;
  else if (saved !== undefined && options.some((o) => o.id === saved)) activeId = saved;

  const active = options.find((o) => o.id === activeId) || null;
  const hasEnglish = tracks.some((t) => isEnglish(t) && subKind(t) !== 'commentary');

  return {
    tracks: options,
    choice: saved === 'off' ? 'off' : (saved !== undefined && options.some((o) => o.id === saved) ? saved : 'auto'),
    activeId: activeId,
    activeLabel: active ? active.label : null,
    guess: !!(auto && auto.guess && activeId === auto.id),
    // Sync controls
    delayMs: Number(prog.subDelay) || 0,
    downloaded: !!ext.file,
    poolSize: (ext.pool || []).length,
    pick: ext.pick || 0,
    stretched: ext.stretched || 1,
    hasEnglish: hasEnglish,
    external: external.length > 0,
    // Worth offering a download when the film has nothing dependable in English.
    canDownload: !hasEnglish && external.length === 0,
  };
}

// Resolve a choice to what VLC needs: an embedded track id, or a file path.
function subTarget(c, rel) {
  const info = subsFor(c, rel);
  if (info.activeId === null) return { off: true };
  if (typeof info.activeId === 'string' && info.activeId[0] === 'x') {
    const ext = externalSubs(c, rel)[Number(info.activeId.slice(1))];
    return ext ? { file: ext.path } : { off: true };
  }
  return { track: info.activeId };
}

// ---- fetching subtitles -----------------------------------------------------
//
// Only runs when you press the button. Two of the three English results for a
// typical film are half-length "CD1 of 2" splits left over from the DVD era, so
// taking the first hit is not good enough: several are fetched and the one that
// actually covers the runtime wins.

let subJob = null;   // { collectionId, rel, title, running, note, error }

function srtStats(text) {
  const stamps = text.match(/(\d{2}):(\d{2}):(\d{2})[,.]\d{3}\s*-->/g) || [];
  if (!stamps.length) return null;
  let last = 0;
  for (const s of stamps) {
    const m = s.match(/(\d{2}):(\d{2}):(\d{2})/);
    const secs = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
    if (secs > last) last = secs;
  }
  return { cues: stamps.length, lastCue: last };
}

async function imdbIdFor(title) {
  const { queries, year } = searchTerms(title);
  for (const q of queries) {
    try {
      const url = 'https://v3-cinemeta.strem.io/catalog/movie/top/search=' +
        encodeURIComponent(q) + '.json';
      const data = await getJson(url);
      const metas = (data && data.metas) || [];
      let best = null, bestScore = 0;
      for (const m of metas) {
        const sc = scoreMatch(m.name, m.releaseInfo, q, year);
        if (sc > bestScore) { best = m; bestScore = sc; }
      }
      if (bestScore >= 2 && best && /^tt\d+/.test(best.id || '')) return best.id;
    } catch (e) { /* try the next phrasing */ }
  }
  return null;
}

// Look the show up once per collection and keep its episode list on the
// collection, so every episode gets a name, a still and an IMDb id to search on.
// A year in the folder name, however it is bracketed.
function yearHint(text) {
  const m = String(text || '').match(/[([]\s*((?:19|20)\d{2})\s*[)\]]|[-\u2013\u2014]\s*((?:19|20)\d{2})\s*$/);
  return m ? (m[1] || m[2]) : '';
}

// The year is a hint for matching, not part of what to search for.
function withoutYear(text) {
  return String(text || '')
    .replace(/\s*[-\u2013\u2014]?\s*[([]\s*(?:19|20)\d{2}\s*[)\]]/g, '')
    .replace(/\s*[-\u2013\u2014]\s*(?:19|20)\d{2}\s*$/, '')
    .trim();
}

async function fetchSeriesMeta(c, shape) {
  // Remakes share their title with the original, so the title alone cannot tell
  // them apart: searching "Avatar The Last Airbender" returns the 2024 series
  // and the 2005 one under exactly the same name. A year in the folder is the
  // only thing that separates them, and it was being thrown away here.
  const hint = yearHint(c.name) || yearHint(path.basename(c.path));
  const tries = [shape.show, withoutYear(c.name), withoutYear(path.basename(c.path))]
    .filter(Boolean);

  let best = null;
  let bestScore = 0;
  for (const q of tries) {
    try {
      const data = await getJson('https://v3-cinemeta.strem.io/catalog/series/top/search=' +
        encodeURIComponent(q) + '.json');
      // Score every candidate and keep the strongest. Taking the first one over
      // the bar handed the answer to whichever the catalogue happened to rank
      // highest, which for a remake is the new one.
      for (const m of (data && data.metas) || []) {
        const sc = scoreMatch(m.name, m.releaseInfo, q, hint);
        if (sc > bestScore) { best = m; bestScore = sc; }
      }
    } catch (e) { /* try the next phrasing */ }
    if (bestScore >= 3) break;      // title and year both agree; nothing will beat it
  }
  if (!best || bestScore < 2) return null;

  const full = await getJson('https://v3-cinemeta.strem.io/meta/series/' + best.id + '.json');
  const episodes = {};
  for (const v of (full.meta && full.meta.videos) || []) {
    if (v.season == null || v.episode == null) continue;
    episodes[v.season + ':' + v.episode] = {
      name: v.name || '', thumbnail: v.thumbnail || '', overview: v.overview || '',
    };
  }
  c.seriesMeta = {
    imdb: best.id, name: best.name,
    poster: best.poster || '', background: best.background || '',
    episodes: episodes, at: new Date().toISOString(),
  };
  saveNow();
  return c.seriesMeta;
}

async function fetchSubtitle(c, item) {
  const shape = seriesShape(c);
  let listUrl;

  if (shape) {
    if (!c.seriesMeta) { subJob.note = 'identifying the show'; await fetchSeriesMeta(c, shape); }
    const ep = parseEpisode(item.rel);
    if (!c.seriesMeta || !c.seriesMeta.imdb || !ep) {
      throw new Error('Could not identify the show to search for subtitles.');
    }
    listUrl = 'https://opensubtitles-v3.strem.io/subtitles/series/' +
      c.seriesMeta.imdb + ':' + ep.season + ':' + ep.episode + '.json';
  } else {
    const imdb = await imdbIdFor(item.title);
    if (!imdb) throw new Error('Could not identify "' + item.title + '" to search for subtitles.');
    listUrl = 'https://opensubtitles-v3.strem.io/subtitles/movie/' + imdb + '.json';
  }

  subJob.note = 'searching';
  const list = await getJson(listUrl);
  const eng = ((list && list.subtitles) || []).filter((s) => /^(eng|en)$/i.test(s.lang) && s.url);
  if (!eng.length) throw new Error('No English subtitles listed for this film.');

  const runtime = item.duration > 0 ? item.duration : 0;
  let best = null;

  for (let i = 0; i < Math.min(5, eng.length); i++) {
    if (!subJob || !subJob.running) break;
    subJob.note = 'checking candidate ' + (i + 1) + ' of ' + Math.min(5, eng.length);
    const cand = eng[i];

    // A filename that announces itself as one half of a pair is not worth fetching.
    if (/\bcd[12]\b|\bpart[._ ]?[12]\b/i.test(cand.subtitleFileName || '')) continue;

    let text;
    try {
      const res = await fetch(cand.url, {
        headers: { 'User-Agent': 'NAVFLIX/1.0 (personal media library)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500 || buf.length > 4 * 1024 * 1024) continue;
      text = buf.toString('utf8');
    } catch (e) { continue; }

    const stats = srtStats(text);
    if (!stats) continue;

    // Score on how much of the film it actually covers.
    let score = stats.cues;
    let coverage = null;
    if (runtime > 0) {
      coverage = Math.round((stats.lastCue / runtime) * 100);
      if (coverage < 70) continue;                 // truncated - skip it entirely
      score += (coverage > 100 ? 0 : coverage) * 20;
    } else {
      // Runtime unknown, so judge by absolute length instead. An episode is
      // legitimately ~45 minutes, so the film threshold would reject them all.
      const floor = shape ? 12 * 60 : 45 * 60;
      if (stats.lastCue < floor) continue;
      score += Math.round(stats.lastCue / 10);
    }

    if (!best || score > best.score) {
      best = { text, score, cues: stats.cues, lastCue: stats.lastCue, coverage,
        name: cand.subtitleFileName || '', poolIndex: i };
    }
    if (coverage !== null && coverage >= 90) break;   // good enough, stop early
  }

  if (!best) throw new Error('Only partial subtitles were available for this film.');

  // Keep the other candidates: the best-covering one is not always the one timed
  // for your particular release, so "try another" needs somewhere to go.
  const pool = eng.slice(0, 8).map((s) => ({ url: s.url, name: s.subtitleFileName || '' }));
  saveSubtitleFile(c, item, best.text, {
    cues: best.cues, lastCue: Math.round(best.lastCue), coverage: best.coverage,
    pool: pool, pick: best.poolIndex == null ? 0 : best.poolIndex,
  });
  return rec(c, item.rel).extSub;
}

function subFilePath(c, rel) {
  return path.join(SUB_DIR, crypto.createHash('sha1').update(c.id + '|' + rel).digest('hex') + '.srt');
}

function saveSubtitleFile(c, item, text, meta) {
  fs.mkdirSync(SUB_DIR, { recursive: true });
  const file = subFilePath(c, item.rel);
  fs.writeFileSync(file, text, 'utf8');
  // A pristine copy to re-time from, so every choice is computed against the
  // download rather than against the last rewrite. Scaling a file that has
  // already been scaled rounds each timestamp again — a millisecond a time, but
  // it never comes back, and "as it downloaded" should mean exactly that.
  try { fs.writeFileSync(file + '.orig', text, 'utf8'); } catch (e) { /* not fatal */ }

  const r = rec(c, item.rel);
  const prev = r.extSub || {};
  r.extSub = Object.assign({}, prev, meta, {
    file: file, source: 'opensubtitles', at: new Date().toISOString(),
  });
  delete r.sub;              // fall back to auto, which now prefers this file
  saveNow();
  return r.extSub;
}

// Fetch a specific candidate from the pool, no coverage filtering — you asked
// for this one, so you get it.
async function fetchCandidate(c, item, poolIndex) {
  const r = rec(c, item.rel);
  const pool = (r.extSub && r.extSub.pool) || [];
  if (!pool.length) throw new Error('No other subtitles were found for this one.');

  const idx = ((poolIndex % pool.length) + pool.length) % pool.length;
  const cand = pool[idx];
  const res = await fetch(cand.url, {
    headers: { 'User-Agent': 'NAVFLIX/1.0 (personal media library)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error('That subtitle could not be downloaded (HTTP ' + res.status + ').');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 500) throw new Error('That subtitle file looks empty.');

  const text = buf.toString('utf8');
  const stats = srtStats(text);
  if (!stats) throw new Error('That file is not readable as subtitles.');

  const runtime = item.duration > 0 ? item.duration : 0;
  saveSubtitleFile(c, item, text, {
    cues: stats.cues,
    lastCue: Math.round(stats.lastCue),
    coverage: runtime > 0 ? Math.round((stats.lastCue / runtime) * 100) : null,
    pick: idx,
  });
  // A different file means the old nudge no longer applies.
  delete r.subDelay;
  applyDelayLive(c, item.rel, 0);
  saveNow();
  return r.extSub;
}

// Rewrite every timestamp in a stored .srt, for subtitles that drift because
// they were timed against a different frame rate.
// `target` is the total stretch the file should end up with, not an amount to
// pile on top. The panel offers a choice between states, so moving from one to
// another must not compound: picking two in a row used to leave their product,
// a number matching nothing on offer and undoable by nothing on offer either.
// The multiplier actually applied is target ÷ whatever is on the file now.
function stretchSubtitle(c, item, target) {
  const r = rec(c, item.rel);
  if (!r.extSub || !r.extSub.file || !fs.existsSync(r.extSub.file)) {
    throw new Error('There is no downloaded subtitle to re-time.');
  }
  const want = Number(target);
  if (!(want > 0.5 && want < 2)) throw new Error('That stretch factor is out of range.');

  // Prefer the untouched download; fall back to the working file for subtitles
  // fetched before that copy was kept, scaling relative to what is on them now.
  const pristine = r.extSub.file + '.orig';
  // Subtitles fetched before that copy was kept have none. If nothing has been
  // applied to one yet then the working file *is* the original, so take the
  // chance to keep it — anything already re-timed cannot be recovered this way
  // and falls back to scaling relative to itself.
  if (!fs.existsSync(pristine) && Math.abs((Number(r.extSub.stretched) || 1) - 1) < 0.0001) {
    try { fs.copyFileSync(r.extSub.file, pristine); } catch (e) { /* not fatal */ }
  }
  const fromOriginal = fs.existsSync(pristine);
  const ratio = fromOriginal ? want : want / (Number(r.extSub.stretched) || 1);
  if (Math.abs(ratio - 1) < 0.000001 && !fromOriginal) return r.extSub;

  const text = fs.readFileSync(fromOriginal ? pristine : r.extSub.file, 'utf8');
  const shifted = text.replace(/(\d{2}):(\d{2}):(\d{2})([,.])(\d{3})/g, (m, hh, mm, ss, sep, ms) => {
    const total = ((+hh) * 3600 + (+mm) * 60 + (+ss)) * 1000 + (+ms);
    let out = Math.max(0, Math.round(total * ratio));
    const h = Math.floor(out / 3600000); out -= h * 3600000;
    const mi = Math.floor(out / 60000);  out -= mi * 60000;
    const s = Math.floor(out / 1000);    out -= s * 1000;
    const p2 = (n) => String(n).padStart(2, '0');
    return p2(h) + ':' + p2(mi) + ':' + p2(s) + sep + String(out).padStart(3, '0');
  });

  fs.writeFileSync(r.extSub.file, shifted, 'utf8');
  const stats = srtStats(shifted);
  if (stats) {
    r.extSub.cues = stats.cues;
    r.extSub.lastCue = Math.round(stats.lastCue);
    if (item.duration > 0) r.extSub.coverage = Math.round((stats.lastCue / item.duration) * 100);
  }
  // The chosen state, exactly — not the product of the rounded steps that got
  // here, or the bookkeeping would drift away from the menu.
  r.extSub.stretched = want;
  saveNow();
  return r.extSub;
}

async function runSubJob(c, item) {
  subJob = { collectionId: c.id, rel: item.rel, title: item.title, running: true, note: 'identifying film', error: null };
  try {
    await fetchSubtitle(c, item);
    // Fetched while the film is on screen: hand it to the VLC that is already
    // playing. Waiting for the next sitting is no use to someone watching a film
    // they cannot follow.
    subJob.applied = applySubLive(c, item.rel, 'auto');
    subJob.note = 'done';
  } catch (e) {
    subJob.error = e.message || String(e);
  }
  subJob.running = false;
  subJob.finishedAt = Date.now();
}

// ---------------------------------------------------------------- artwork

const IMG_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
};
const GENERIC_ART = ['poster', 'folder', 'cover', 'movie', 'fanart', 'backdrop', 'thumb', 'banner', 'default'];
const ART_DIR = path.join(DATA_DIR, 'art');
const artCache = new Map(); // key -> { at, p }  (p = absolute image path, or '')
const ART_TTL = 60000;      // so art you drop in by hand is noticed without a restart

// One listing per folder, held as long as the art cache is. Looking for sixty
// candidate filenames used to mean sixty existsSync calls per video, and with
// a poster and a backdrop each that came to about a hundred and twenty. Across
// a real library on an external disk that was sixty-six thousand seeks and the
// better part of a minute staring at an empty page.
//
// Keyed on the lowercased name because Windows filesystems are not case
// sensitive and existsSync was matching Poster.JPG all along.
const dirCache = new Map();   // dir -> { at, index: Map(lowercase -> real name) }

function dirIndex(dir) {
  const now = Date.now();
  const hit = dirCache.get(dir);
  if (hit && now - hit.at < ART_TTL) return hit.index;

  const index = new Map();
  try {
    for (const name of fs.readdirSync(dir)) index.set(name.toLowerCase(), name);
  } catch (e) { /* folder gone or unreadable; an empty index is the right answer */ }
  dirCache.set(dir, { at: now, index: index });
  return index;
}

// The first candidate the folder actually holds, or empty.
function firstPresent(dir, names) {
  const index = dirIndex(dir);
  for (const n of names) {
    const real = index.get(n.toLowerCase());
    if (real) return path.join(dir, real);
  }
  return '';
}

function artCacheGet(key) {
  const hit = artCache.get(key);
  if (hit && Date.now() - hit.at < ART_TTL) return hit.p;
  return undefined;
}
function artCacheSet(key, p) {
  artCache.set(key, { at: Date.now(), p: p });
  return p;
}

// Downloaded artwork lives beside the state file, keyed by collection + filename,
// so it survives restarts and keeps working with no network. Two kinds: the
// portrait "poster" for rails, and the landscape "bg" for the billboard.
function cachedArtPath(c, rel, kind) {
  const h = crypto.createHash('sha1').update(c.id + '|' + rel).digest('hex');
  return path.join(ART_DIR, h + (kind === 'bg' ? '-bg' : '') + '.jpg');
}

// One poster for the whole show, rather than the same image copied per episode.
function showArtPath(c, kind) {
  const h = crypto.createHash('sha1').update(c.id + '|__show__').digest('hex');
  return path.join(ART_DIR, h + (kind === 'bg' ? '-bg' : '') + '.jpg');
}

const BACKDROP_ART = ['fanart', 'backdrop', 'background', 'banner'];

// A landscape image for the hero. Falls back to nothing — the UI then uses the
// poster, which is better than an empty billboard but crops badly.
function findBackdrop(c, rel) {
  const key = 'bg|' + c.id + '|' + rel;
  const memo = artCacheGet(key);
  if (memo !== undefined) return memo;

  const dir = path.dirname(path.join(c.path, rel));
  const base = path.basename(rel, path.extname(rel));
  const exts = Object.keys(IMG_MIME);
  const names = [];
  for (const suffix of ['-fanart', '-backdrop', '-background']) {
    for (const e of exts) names.push(base + suffix + e);
  }
  if (path.dirname(rel) !== '.') {
    for (const n of BACKDROP_ART) for (const e of exts) names.push(n + e);
  }

  let found = firstPresent(dir, names);
  if (!found) {
    const cached = cachedArtPath(c, rel, 'bg');
    try { if (fs.existsSync(cached)) found = cached; } catch (e) {}
  }
  if (!found && seriesShape(c)) {
    const showBg = showArtPath(c, 'bg');
    try { if (fs.existsSync(showBg)) found = showBg; } catch (e) {}
  }

  return artCacheSet(key, found);
}

function findArt(c, rel) {
  const key = c.id + '|' + rel;
  const memo = artCacheGet(key);
  if (memo !== undefined) return memo;

  const abs = path.join(c.path, rel);
  const dir = path.dirname(abs);
  const base = path.basename(rel, path.extname(rel));
  const exts = Object.keys(IMG_MIME);

  // An image named after the file is always safe.
  const names = exts.map((e) => base + e);

  // Generic names only count when the film sits in its own subfolder — in a flat
  // folder one poster.jpg would otherwise be used for every single film.
  if (path.dirname(rel) !== '.') {
    for (const n of GENERIC_ART) for (const e of exts) names.push(n + e);
  }

  let found = firstPresent(dir, names);

  // Files you supplied always beat anything downloaded.
  if (!found) {
    const cached = cachedArtPath(c, rel);
    try { if (fs.existsSync(cached)) found = cached; } catch (e) {}
  }
  // Episodes share the show's poster.
  if (!found && seriesShape(c)) {
    const showFile = showArtPath(c);
    try { if (fs.existsSync(showFile)) found = showFile; } catch (e) {}
  }

  return artCacheSet(key, found);
}

// findArt and findBackdrop both fall back to the show's own images, so for an
// episode they practically never come back empty. That makes them the wrong
// question to ask when deciding whether there is still artwork to fetch: a
// season added after the last fetch looked complete, because the show poster
// and show backdrop were standing in for all of it, and the Get artwork button
// never appeared.
//
// What counts as complete depends on the shape, and mirrors what the fetch job
// actually downloads. A film needs a poster and a backdrop of its own. An
// episode shares the show poster by design, so the only thing it needs of its
// own is its still — and the show backdrop filling that slot is exactly the
// case we must not count as done.
function artComplete(c, rel) {
  if (seriesShape(c)) {
    const bg = findBackdrop(c, rel);
    return !!bg && bg !== showArtPath(c, 'bg');
  }
  return !!findArt(c, rel) && !!findBackdrop(c, rel);
}

function serveArt(res, c, rel, kind) {
  if (!c) { res.writeHead(404); return res.end(); }
  // Keep the request inside the collection folder.
  const abs = path.resolve(c.path, rel);
  if (abs.indexOf(path.resolve(c.path)) !== 0) { res.writeHead(403); return res.end(); }

  const img = kind === 'bg' ? findBackdrop(c, rel) : findArt(c, rel);
  if (!img) { res.writeHead(404); return res.end(); }

  // Safe to cache hard: every address artUrl() hands out carries the mtime of
  // the file it resolved to, so the moment the picture changes the address does
  // too. Without that stamp this header was the bug — an episode served the
  // show's image as a stand-in kept showing it for a day after its own still
  // had arrived.
  res.writeHead(200, {
    'Content-Type': IMG_MIME[path.extname(img).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'public, max-age=86400',
  });
  return fs.createReadStream(img).pipe(res);
}

// ---------------------------------------------------------------- poster fetch
//
// Only ever runs when you press "Get posters". It sends the film's title and year
// to a public catalogue, downloads the artwork once, and caches it on disk — after
// that the app is fully offline again. iTunes needs no key; TMDB is used instead
// when you supply one, because its coverage is better.

let artJob = null; // { collectionId, total, done, found, failed, running, note }

// "01 Iron Man (2008)" -> { query: "Iron Man", year: "2008" }
function searchTerms(title) {
  let t = title;
  let year = '';
  const ym = t.match(/\((19|20)\d{2}\)\s*$/);
  if (ym) {
    year = ym[0].replace(/[()\s]/g, '');
    t = t.slice(0, ym.index);
  }
  const full = t.trim();
  // A leading "01 " is an ordering prefix, but "12 Angry Men" is a real title, so
  // the unstripped form is tried first and this is only the fallback.
  const stripped = full.replace(/^\d{1,3}[\s.\-)]+/, '').trim();
  const queries = [full];
  if (stripped && stripped !== full) queries.push(stripped);
  return { queries: queries.filter(Boolean), year: year };
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'NAVFLIX/1.0 (personal media library)' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// A search always returns *something*, so an unrecognised film would otherwise be
// given the poster of an unrelated one. Only accept a confident match: the title
// matches exactly, or the year matches and the title is at least a prefix.
function scoreMatch(candidateTitle, candidateYear, wantTitle, wantYear) {
  const a = norm(candidateTitle), b = norm(wantTitle);
  const titleExact = a === b;
  const titlePartial = !titleExact && (a.startsWith(b) || b.startsWith(a));
  const yearExact = !!wantYear && String(candidateYear || '').slice(0, 4) === wantYear;
  if (titleExact && (yearExact || !wantYear)) return 3;
  if (titleExact) return 2;
  if (yearExact && titlePartial) return 2;
  return 0;
}

// Stremio's public Cinemeta catalogue: no key, no signup, IMDb-backed.
async function lookupCinemeta(query, year) {
  const url = 'https://v3-cinemeta.strem.io/catalog/movie/top/search=' +
    encodeURIComponent(query) + '.json';
  const data = await getJson(url);
  const metas = (data && data.metas) || [];

  let best = null, bestScore = 0;
  for (const m of metas) {
    if (!m.poster) continue;
    const sc = scoreMatch(m.name, m.releaseInfo, query, year);
    if (sc > bestScore) { best = m; bestScore = sc; }
  }
  if (bestScore < 2 || !best) return null;
  return { poster: best.poster, background: best.background || null };
}

async function lookupTmdb(query, year, key) {
  let url = 'https://api.themoviedb.org/3/search/movie?api_key=' + encodeURIComponent(key) +
    '&query=' + encodeURIComponent(query);
  if (year) url += '&year=' + year;
  const data = await getJson(url);
  const hit = (data && data.results || []).find((r) => r.poster_path);
  if (!hit) return null;
  return {
    poster: 'https://image.tmdb.org/t/p/w500' + hit.poster_path,
    background: hit.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + hit.backdrop_path : null,
  };
}

// -> { poster, background } or null
async function lookupArtwork(title) {
  const { queries, year } = searchTerms(title);
  const key = (state.tmdbKey || '').trim();
  let answered = false;
  let failure = null;
  for (const q of queries) {
    try {
      const hit = key ? await lookupTmdb(q, year, key) : await lookupCinemeta(q, year);
      answered = true;
      if (hit && hit.poster) return hit;
    } catch (e) { failure = e; /* try the next phrasing */ }
  }
  // No search got an answer at all: that is the network, not the film. Throwing
  // keeps it from being filed as "looked for, nothing there" and never retried.
  if (!answered && failure) throw failure;
  return null;
}

async function downloadTo(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error('not an image');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024 || buf.length > 8 * 1024 * 1024) throw new Error('bad size');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  stampCache.delete(dest);   // the picture changed, so its address must too
}

// The unit of work, pulled out of the jobs below so that pressing the button
// and letting the background get on with it cannot drift apart. Each returns
// what happened rather than counting anything itself:
//
//   found  something was downloaded
//   kept   there was already a copy on disk
//   none   the catalogue has nothing for this one
//
// and each throws if the network fails, which the callers treat as an error.
async function episodeArtFor(c, item, force) {
  const ep = parseEpisode(item.rel);
  const meta = ep && c.seriesMeta && c.seriesMeta.episodes[ep.season + ':' + ep.episode];
  if (!meta || !meta.thumbnail) {
    // The show is identified and its episode list has no still for this one.
    if (c.seriesMeta) rec(c, item.rel).artTried = true;
    return 'none';
  }

  const dest = cachedArtPath(c, item.rel, 'bg');
  if (!force && fs.existsSync(dest)) { rec(c, item.rel).artTried = true; return 'kept'; }

  // Marked as tried only once there is an answer. It used to be marked before
  // the download, so a dropped connection filed the episode under "looked for,
  // nothing there" and it was never asked for again.
  try {
    await downloadTo(meta.thumbnail, dest);
  } catch (e) {
    if (/^HTTP 404|not an image|bad size/.test(e.message || '')) {
      rec(c, item.rel).artTried = true;
      return 'none';
    }
    throw e;
  }
  rec(c, item.rel).artTried = true;
  artCache.delete('bg|' + c.id + '|' + item.rel);
  return 'found';
}

async function filmArtFor(c, item, force) {
  const needPoster = force || !findArt(c, item.rel);
  const needBg = force || !findBackdrop(c, item.rel);
  if (!needPoster && !needBg) return 'kept';

  const hit = await lookupArtwork(item.title);
  if (!hit) {
    rec(c, item.rel).artTried = true;                        // don't keep retrying
    return 'none';
  }
  if (needPoster && hit.poster) {
    await downloadTo(hit.poster, cachedArtPath(c, item.rel));
    artCache.delete(c.id + '|' + item.rel);
  }
  if (needBg && hit.background) {
    await downloadTo(hit.background, cachedArtPath(c, item.rel, 'bg'));
    artCache.delete('bg|' + c.id + '|' + item.rel);
  }
  rec(c, item.rel).artTried = true;
  return 'found';
}

// A new season arrives with episodes the stored episode list has never heard of.
// The list is asked for again when that happens, but not more often than every
// few hours, so one special the catalogue simply does not have is not a reason
// to download the whole list again on every run.
const META_REFRESH = 6 * 60 * 60 * 1000;

// Five failures in a row with nothing found in between means the catalogue is
// out of reach, not that five titles have no artwork. Stop, rather than march
// through the rest of the library failing.
const ART_OFFLINE_AFTER = 5;

// How a finished job is filed on its folder, so the Artwork page can say what
// happened last time: complete, some not found, not identified, and so on.
function finishArtJob(job, c) {
  job.running = false;
  job.finishedAt = Date.now();
  if (!job.outcome) job.outcome = job.stopped ? 'stopped' : (job.failed ? 'partial' : 'complete');
  c.artLast = {
    at: new Date().toISOString(), outcome: job.outcome, name: c.name,
    found: job.found, failed: job.failed, error: job.error || '',
  };
  saveNow();
}

// A series is one lookup for the whole show plus a still per episode — quite
// unlike a film folder, where every entry is a separate title to identify.
//
// opts.skipTried leaves out anything already looked for without success. The
// Artwork page's "Get missing artwork" uses it, so a run is spent on what has
// never been tried; a folder's own button, and "try again", ask for everything.
async function runSeriesArtJob(c, force, opts) {
  opts = opts || {};
  const shape = seriesShape(c);
  const queue = buildQueue(c);
  const job = artJob = {
    collectionId: c.id, name: c.name, total: queue.length, done: 0, found: 0, failed: 0,
    skipped: 0, running: true, note: 'Cinemeta · series', phase: 'identifying',
  };

  const had = c.seriesMeta;
  const unheardOf = !!had && queue.some((m) =>
    m.needsArt && m.season != null && !had.episodes[m.season + ':' + m.episode]);
  const stale = unheardOf && Date.now() - (Date.parse(had.at) || 0) > META_REFRESH;
  try {
    if (!had || force || stale) {
      await fetchSeriesMeta(c, shape);
      // A fresh episode list must not cost the cast and crew already looked up.
      if (had && had.info && c.seriesMeta && c.seriesMeta !== had &&
          c.seriesMeta.imdb === had.imdb && !c.seriesMeta.info) {
        c.seriesMeta.info = had.info;
      }
    }
  } catch (e) { /* handled by the check below */ }

  if (!c.seriesMeta) {
    job.done = queue.length;
    job.failed = queue.length;
    job.outcome = 'unidentified';
    job.error = 'Could not identify the show from the name "' + (shape.show || c.name) + '".';
    return finishArtJob(job, c);
  }
  job.phase = 'images';

  // One poster and one backdrop for the show itself.
  for (const kind of ['', 'bg']) {
    if (!job.running) break;
    const url = kind === 'bg' ? c.seriesMeta.background : c.seriesMeta.poster;
    const dest = showArtPath(c, kind);
    if (!url) continue;
    if (!force && fs.existsSync(dest)) continue;
    try { await downloadTo(url, dest); } catch (e) { /* not fatal */ }
  }
  artCache.clear();

  // Then the per-episode still, which is what the billboard shows.
  let failedInARow = 0;
  for (const item of queue) {
    if (!job.running) { job.stopped = true; break; }
    job.done++;
    if (!force && !item.needsArt) continue;                              // has one already
    if (!force && opts.skipTried && item.artTried) { job.skipped++; continue; }

    let outcome;
    try { outcome = await episodeArtFor(c, item, force); }
    catch (e) { outcome = 'error'; }

    if (outcome === 'kept') continue;
    if (outcome === 'none') { job.failed++; continue; }                  // no still exists
    if (outcome === 'found') {
      job.found++;
      failedInARow = 0;
    } else {
      job.failed++;
      if (++failedInARow >= ART_OFFLINE_AFTER) {
        job.outcome = 'offline';
        job.error = 'Could not reach the image server. Check the connection and try again.';
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  return finishArtJob(job, c);
}

async function runArtJob(c, force, opts) {
  if (seriesShape(c)) return runSeriesArtJob(c, force, opts);
  opts = opts || {};

  const queue = buildQueue(c);
  const job = artJob = {
    collectionId: c.id, name: c.name, total: queue.length, done: 0, found: 0, failed: 0,
    skipped: 0, running: true, note: (state.tmdbKey || '').trim() ? 'TMDB' : 'Cinemeta',
    phase: 'images',
  };

  let failedInARow = 0;
  for (const item of queue) {
    if (!job.running) { job.stopped = true; break; }
    job.done++;
    if (!force && !item.needsArt) continue;                              // already covered
    if (!force && opts.skipTried && item.artTried) { job.skipped++; continue; }

    let outcome;
    try { outcome = await filmArtFor(c, item, force); }
    catch (e) { outcome = 'error'; }

    if (outcome === 'kept') continue;
    if (outcome === 'found') {
      job.found++;
      failedInARow = 0;
    } else {
      job.failed++;
      if (outcome === 'error' && ++failedInARow >= ART_OFFLINE_AFTER) {
        job.outcome = 'offline';
        job.error = 'Could not reach the catalogue. Check the connection and try again.';
        break;
      }
    }
    save();
    // Be a polite guest on a free public API.
    await new Promise((r) => setTimeout(r, 320));
  }
  return finishArtJob(job, c);
}

// ------------------------------------------------------------ the Artwork page
//
// Artwork used to be collected in the background as well, and that is exactly
// how it got stuck. A show the catalogue could not identify from its folder name
// was never marked as tried, so every fifteen seconds the sweep went straight
// back to it; and because the open folder always goes first, nothing behind it
// ever got a turn. Nobody could see that happening, or stop it.
//
// So artwork is now fetched only when you start it: one folder after another,
// with the folder, the count and the outcome on screen, and a Stop that works.
// A show that cannot be identified is reported, and left out of the next run
// until its name changes or you ask to try again. It is never retried in a loop.

let artRun = null;
// { running, stopping, stopped, ids, index, retry, results, error, startedAt, finishedAt }

function artReachable(c) {
  try { return !!c.path && fs.existsSync(c.path); } catch (e) { return false; }
}

// One folder, as the page lists it.
function artSummary(c) {
  const base = { id: c.id, name: c.name, last: c.artLast || null };
  if (!artReachable(c)) return Object.assign(base, { missing: true });
  const queue = buildQueue(c);
  const have = queue.filter((m) => !m.needsArt).length;
  const tried = queue.filter((m) => m.needsArt && m.artTried).length;
  const pick = queue.find((m) => m.art || m.backdrop);
  const series = !!seriesShape(c);
  return Object.assign(base, {
    missing: false,
    series: series,
    total: queue.length,
    have: have,
    tried: tried,                          // looked for, and nothing was found
    todo: queue.length - have - tried,     // never looked for
    matched: series && c.seriesMeta ? (c.seriesMeta.name || '') : '',
    cover: pick ? (pick.art || pick.backdrop) : null,
  });
}

// Searching the same wrong name twice finds the same nothing.
function artStuck(c) {
  return !!(c.artLast && c.artLast.outcome === 'unidentified' && c.artLast.name === c.name);
}

// What "Get missing artwork" works through.
function artCandidates(retry) {
  const out = [];
  for (const c of state.collections) {
    const s = artSummary(c);
    if (s.missing || !s.total) continue;
    if (retry ? s.todo + s.tried > 0 : (s.todo > 0 && !artStuck(c))) out.push(c.id);
  }
  return out;
}

async function runArtBatch(ids, retry) {
  const run = artRun = {
    running: true, stopping: false, stopped: false, ids: ids, index: 0, retry: retry,
    results: [], error: '', startedAt: Date.now(), finishedAt: 0,
  };
  try {
    for (let i = 0; i < ids.length; i++) {
      if (run.stopping) break;
      run.index = i;
      const c = findCollection(ids[i]);
      if (!c) continue;
      if (!artReachable(c)) {
        run.results.push({ id: c.id, name: c.name, outcome: 'unreachable', found: 0, failed: 0, error: '' });
        continue;
      }
      let job;
      try {
        await runArtJob(c, false, { skipTried: !retry });
        job = artJob;
      } catch (e) {
        job = { outcome: 'error', found: 0, failed: 0, error: (e && e.message) || String(e) };
        if (artJob && artJob.running) artJob.running = false;
      }
      run.results.push({
        id: c.id, name: c.name, outcome: job.outcome, found: job.found, failed: job.failed, error: job.error || '',
      });
      if (job.outcome === 'offline') { run.error = job.error; break; }
      if (job.outcome === 'stopped') break;
    }
  } finally {
    run.stopped = !run.error && (run.stopping || run.results.length < ids.length);
    run.running = false;
    run.finishedAt = Date.now();
    saveNow();
  }
}

function artStatus() {
  const r = artRun;
  const j = artJob;
  return {
    run: r ? {
      running: r.running, stopping: r.stopping, stopped: !!r.stopped, total: r.ids.length,
      index: r.index, retry: r.retry, results: r.results, error: r.error,
      startedAt: r.startedAt, finishedAt: r.finishedAt,
    } : null,
    job: j ? {
      collectionId: j.collectionId, name: j.name || '', total: j.total, done: j.done,
      found: j.found, failed: j.failed, skipped: j.skipped || 0, running: !!j.running,
      phase: j.phase || '', outcome: j.outcome || '', error: j.error || '',
    } : null,
    catalogue: (state.tmdbKey || '').trim() ? 'TMDB' : 'Cinemeta',
  };
}

// ------------------------------------------------------------ backup and restore
//
// state.json is the one thing here that cannot be rebuilt, and it lives on a
// removable disk. This writes it out as a single file you can put anywhere.
//
// Three things are deliberately left out, and the omissions are the reason a
// backup can be kept somewhere a copy of state.json could not.
//
//   remote.pin and remote.tokens  Working credentials for the phone remote.
//                                 Anyone holding a token can drive playback and
//                                 read the whole library. A backup that carries
//                                 them is a credential you have to guard; one
//                                 that does not is just a file. Re-pairing after
//                                 a restore is one QR scan.
//   tmdbKey                       Yours, and an API key besides.
//   The artwork and subtitle caches. Hundreds of megabytes, all re-fetchable,
//                                 and not ours to redistribute.
const BACKUP_FORMAT = 1;

function exportState() {
  const out = JSON.parse(JSON.stringify(onDisk(state)));
  delete out.tmdbKey;
  out.remote = { enabled: !!(state.remote && state.remote.enabled), pin: '', tokens: [] };
  return {
    navflix: BACKUP_FORMAT,
    exportedAt: new Date().toISOString(),
    collections: out.collections.length,
    files: out.collections.reduce((t, c) => t + Object.keys(c.progress || {}).length, 0),
    state: out,
  };
}

// What a file is worth before you agree to it: enough to tell a real backup from
// a wrong file, and enough to see it is the one you meant.
function describeBackup(body) {
  if (!body || body.navflix !== BACKUP_FORMAT) return null;
  const st = body.state;
  if (!st || !Array.isArray(st.collections)) return null;
  return {
    exportedAt: body.exportedAt || null,
    collections: st.collections.length,
    files: st.collections.reduce((t, c) => t + Object.keys(c.progress || {}).length, 0),
    watched: st.collections.reduce(
      (t, c) => t + Object.values(c.progress || {}).filter((r) => r && r.done).length, 0),
  };
}

// Restoring replaces your progress wholesale, so the state being replaced is
// written to the backups folder first under its own name. If the file turns out
// to be the wrong one, the thing it overwrote is still there.
function importState(body) {
  const info = describeBackup(body);
  if (!info) throw new Error('That is not a NAVFLIX backup file.');

  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.writeFileSync(
      path.join(BACKUP_DIR, 'before-import-' + stamp + '.json'),
      JSON.stringify(onDisk(state), null, 2)
    );
  } catch (e) { /* best effort; the import is still worth doing */ }

  const incoming = body.state;

  // Kept from this machine rather than taken from the file:
  //
  //   vlcPath / vlcPaths  Where VLC lives differs per machine, and this one is
  //                       handed to spawn(). A file that could set it is a file
  //                       that could run anything, which is not a property a
  //                       backup should have.
  //   remote              Your phone is paired with THIS server. Replacing the
  //                       pairing with an empty one from the backup would drop
  //                       every paired device for no reason.
  incoming.vlcPath = state.vlcPath;
  incoming.vlcPaths = state.vlcPaths;
  incoming.remote = state.remote;
  if (!incoming.tmdbKey) incoming.tmdbKey = state.tmdbKey;

  // Back through load()'s own migration, so an older backup is upgraded exactly
  // as an older state file would be rather than trusted as-is.
  fs.writeFileSync(STATE_FILE, JSON.stringify(incoming, null, 2));
  state = load();

  scanCache.clear();
  shapeCache.clear();
  artCache.clear();
  stampCache.clear();
  subCache.clear();
  saveNow();
  wakeSweep();
  return info;
}

// ---------------------------------------------------------------- tidying up
//
// Two kinds of litter accumulate, and neither was ever swept.
//
// A progress record outlives the file it describes: delete or rename a video and
// its record stays, holding a position for something that is not there. Harmless
// — the queue is built from the disk, not from records — but it accretes.
//
// Cached artwork and subtitles outlive the record they belong to. Remove a
// collection and its state goes, but the posters keyed to it stay on disk with
// nothing left to point at them, and nothing ever deletes them.
//
// The one thing this must never do is mistake an unplugged drive for a deleted
// folder. Every record in an unreachable collection looks stale — the files
// really are not there — and pruning on that basis would wipe the progress for a
// whole library because a cable was out. So a collection that cannot be read is
// skipped entirely, and its artwork counts as spoken for.
//
// It runs as a job, one question to the disk at a time, instead of in one go.
// Asked all at once, a few thousand "is this file still there?" checks held the
// whole server until the drive had answered every one, and on a slow or
// struggling drive that is minutes in which nothing else, Save included, could
// be answered. Awaiting each check leaves the server free in between.
//
// And only "no such file" counts as gone. existsSync says false for any failure
// at all, so a drive returning read errors made files sitting right there look
// deleted, and offered their positions up for removal.

let tidyJob = null;
// { kind: 'look' | 'apply', running, phase, done, total, current, startedAt,
//   phaseAt, finishedAt, cancel, error, plan, result }

const TIDY_FRESH = 15 * 60 * 1000;   // how long a finished look may still be acted on

// true: it is there. false: the disk says there is no such file. null: the disk
// could not say, which is treated as there.
async function tidyExists(p) {
  try { await fs.promises.access(p); return true; }
  catch (e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? false : null; }
}

async function tidyFolderReadable(dir) {
  if (!dir) return false;
  try { return (await fs.promises.stat(dir)).isDirectory(); }
  catch (e) { return false; }
}

// Everything cached under one record: its poster, its backdrop, its subtitle,
// and the untouched copy kept when a subtitle is re-timed.
function tidyKeep(keep, c, rel) {
  const k = crypto.createHash('sha1').update(c.id + '|' + rel).digest('hex');
  keep[k + '.jpg'] = true;
  keep[k + '-bg.jpg'] = true;
  keep[k + '.srt'] = true;
  keep[k + '.srt.orig'] = true;
}

function tidyAbs(c, rel) {
  return path.join(c.path, rel.split('/').join(path.sep));
}

function tidyPhase(j, phase, total) {
  j.phase = phase;
  j.done = 0;
  j.total = total;
  j.current = '';
  j.phaseAt = Date.now();
}

async function tidyLook(j) {
  const staleRecords = [];      // { id, collection, name, rel }
  const keep = {};              // basename -> true, for art and subs alike
  let skipped = 0;

  const collections = state.collections.slice();
  tidyPhase(j, 'records', collections.reduce((t, c) => t + Object.keys(c.progress || {}).length, 0));

  for (const c of collections) {
    if (j.cancel) return;
    j.current = c.name;
    tidyKeep(keep, c, '__show__');
    const rels = Object.keys(c.progress || {});

    if (!(await tidyFolderReadable(c.path))) {
      // Unreadable: keep every record and everything filed under it.
      skipped++;
      rels.forEach((rel) => tidyKeep(keep, c, rel));
      j.done += rels.length;
      continue;
    }

    // Asked of the disk directly, one record at a time, rather than by checking
    // against the scanned queue. The queue is not the same question: scanLibrary
    // skips anything under 20 MB as a sample or a featurette, so a real short
    // that is still sitting there does not appear in it. Pruning on that basis
    // would delete the progress for a file you can see in the folder.
    const gone = [];
    for (const rel of rels) {
      if (j.cancel) return;
      if ((await tidyExists(tidyAbs(c, rel))) === false) {
        // Addressed by id, not by name: two folders may be called the same
        // thing, and deleting from the wrong one would be silent.
        gone.push({ id: c.id, collection: c.name, rel: rel, name: rel.split('/').pop() });
      } else {
        tidyKeep(keep, c, rel);
      }
      j.done++;
    }

    // A drive that drops out halfway through a folder makes every file after
    // that point look deleted. So the folder has to still be there once its
    // files have been checked, or nothing found missing in it counts.
    if (gone.length && !(await tidyFolderReadable(c.path))) {
      skipped++;
      gone.forEach((r) => tidyKeep(keep, c, r.rel));
      continue;
    }
    staleRecords.push(...gone);
  }

  tidyPhase(j, 'files', 0);       // 0 until the listings are in: the bar just moves
  const listing = async (dir) => {
    try { return await fs.promises.readdir(dir); } catch (e) { return []; }
  };
  const candidates = [];
  for (const [dir, kind] of [[ART_DIR, 'art'], [SUB_DIR, 'subs']]) {
    for (const f of await listing(dir)) if (!keep[f]) candidates.push({ dir: dir, kind: kind, file: f });
  }
  j.total = candidates.length;

  const art = [];
  const subs = [];
  let bytes = 0;
  for (const f of candidates) {
    if (j.cancel) return;
    try {
      const st = await fs.promises.stat(path.join(f.dir, f.file));
      if (st.isFile()) {
        bytes += st.size;
        (f.kind === 'art' ? art : subs).push(f.file);
      }
    } catch (e) { /* gone already, or unreadable: leave it be */ }
    j.done++;
  }

  j.plan = {
    staleRecords: staleRecords,
    art: art.length,
    subs: subs.length,
    bytes: bytes,
    bytesText: niceSize(bytes),
    skipped: skipped,
    _artFiles: art,
    _subFiles: subs,
  };
}

// Acts on a look that may be minutes old, so nothing is taken on its word. A
// record goes only if its file is still missing and its folder still readable
// right now, and a cached file goes only if no record left in the state still
// claims it. A file put back in the meantime keeps its position and its poster.
async function tidyApply(j, plan) {
  tidyPhase(j, 'records', plan.staleRecords.length);
  let records = 0;
  for (const r of plan.staleRecords) {
    if (j.cancel) break;
    const c = state.collections.find((x) => x.id === r.id);
    j.current = r.collection;
    if (c && c.progress && c.progress[r.rel] &&
        (await tidyExists(tidyAbs(c, r.rel))) === false &&
        (await tidyFolderReadable(c.path))) {
      delete c.progress[r.rel];
      records++;
    }
    j.done++;
  }
  if (records) saveNow();

  let files = 0;
  if (!j.cancel) {
    const claimed = {};
    for (const c of state.collections) {
      tidyKeep(claimed, c, '__show__');
      Object.keys(c.progress || {}).forEach((rel) => tidyKeep(claimed, c, rel));
    }
    const doomed = plan._artFiles.map((f) => [ART_DIR, f])
      .concat(plan._subFiles.map((f) => [SUB_DIR, f]))
      .filter((pair) => !claimed[pair[1]]);
    tidyPhase(j, 'files', doomed.length);
    for (const [dir, f] of doomed) {
      if (j.cancel) break;
      try { await fs.promises.unlink(path.join(dir, f)); files++; } catch (e) { /* already gone */ }
      j.done++;
    }
  }

  artCache.clear();
  stampCache.clear();
  j.result = { records: records, files: files, bytesText: plan.bytesText, stopped: !!j.cancel };
}

function tidyStart(kind, work) {
  const j = {
    kind: kind, running: true, phase: '', done: 0, total: 0, current: '',
    startedAt: Date.now(), phaseAt: Date.now(), finishedAt: 0,
    cancel: false, error: '', plan: null, result: null,
  };
  tidyJob = j;
  Promise.resolve()
    .then(() => work(j))
    .catch((e) => { j.error = (e && e.message) || String(e); })
    .then(() => { j.running = false; j.finishedAt = Date.now(); });
}

// What the page is shown. The file lists stay here: they are only needed to
// act, and a few thousand names is a lot to send on every poll.
function tidyStatus() {
  const j = tidyJob;
  if (!j) return { job: null };
  const job = {
    kind: j.kind, running: j.running, phase: j.phase, done: j.done, total: j.total,
    current: j.current, phaseElapsed: Date.now() - j.phaseAt,
    cancelled: j.cancel, error: j.error,
  };
  if (!j.running && j.plan) {
    job.plan = Object.assign({}, j.plan);
    delete job.plan._artFiles;
    delete job.plan._subFiles;
  }
  if (j.result) job.result = j.result;
  return { job: job };
}

// ------------------------------------------------------------ background work
//
// Details is deliberate, per-collection, and started by pressing a button. With
// eighty folders that is eighty presses, which is why most of a library never
// gets it done. This performs the same work a little at a time, in the gaps
// when nothing else is going on.
//
// Two switches rather than one, because the halves are not alike:
//
//   Reading a file header touches nothing but your own disk.
//   Cast and crew come from a public catalogue, over the network.
//
// Artwork is no longer done here; see the Artwork page. Unattended, one folder
// the catalogue could not identify held the whole sweep up, and nobody could
// see it happening or stop it.
//
// Nothing here is allowed to compete with you. A slice is small, it stops the
// moment you press play, and the whole sweep goes quiet once there is nothing
// left to find.

const SWEEP_EVERY = 15000;      // between slices
const SWEEP_READS = 25;         // file headers per slice; roughly two seconds of disk
const SWEEP_CALLS = 6;          // catalogue requests per slice
const SWEEP_QUIET = 600000;     // how long to rest after a pass finds no work
const SWEEP_OFFLINE = 300000;   // how long to rest when the catalogue cannot be reached
const INFO_RETRY = 24 * 60 * 60 * 1000;   // before asking again for credits a show did not have

let sweeping = false;
let sweepQuietUntil = 0;
let sweepNote = null;           // { kind, collection, left } — what it is up to

// Anything you started yourself owns the disk, the network, and the drive's
// attention. Playback most of all: these are the same platters the film is
// streaming off, and a header read in the middle of it is a stutter.
function sweepIdle() {
  if (session) return false;
  if (artJob && artJob.running) return false;
  if (detailJob && detailJob.running) return false;
  if (subJob && subJob.running) return false;
  if (tidyJob && tidyJob.running) return false;
  if (artRun && artRun.running) return false;
  return true;
}

function sweepReachable() {
  const ok = state.collections.filter((c) => {
    try { return c.path && fs.existsSync(c.path); } catch (e) { return false; }
  });
  // Order matters more than it looks. Working through the list as it happens to
  // be stored means the folder you are staring at might be twentieth in line,
  // and a folder that is quietly twentieth is indistinguishable from a feature
  // that does not work. The one you have open goes first.
  const open = ok.findIndex((c) => c.id === state.activeId);
  if (open > 0) ok.unshift(ok.splice(open, 1)[0]);
  return ok;
}

// Reading headers. probeFile is synchronous and costs about 75ms on an external
// drive, so this hands control back between files exactly as the foreground
// scan does — otherwise a slice of twenty-five would freeze the page for two
// seconds at a time.
async function sweepScanOne(c) {
  const todo = orderedFiles(c).filter((f) => !storedMedia(c, f.rel, f.size));
  if (!todo.length) return false;

  sweepNote = { kind: 'scan', collection: c.name, left: todo.length };
  let n = 0;
  for (const f of todo) {
    if (!sweepIdle()) break;
    try {
      if (!probeInto(c, f.rel)) markUnreadable(c, f.rel, f.size);
    } catch (e) { markUnreadable(c, f.rel, f.size); }
    await new Promise((resolve) => setImmediate(resolve));
    if (++n >= SWEEP_READS) break;
  }
  saveNow();
  return true;
}

// Cast, crew, rating and plot — the half of Details that goes to the catalogue.
// A show is a single lookup for the whole folder; a film shelf is one per film.
async function sweepInfoOne(c) {
  const series = seriesShape(c);

  if (series) {
    // Nothing can be looked up until the show has been identified, which the
    // artwork sweep does. Until then this folder has no credits work to offer.
    if (!c.seriesMeta || !c.seriesMeta.imdb) return false;
    if (c.seriesMeta.info) return false;
    // The trap the artwork sweep fell into: a show the catalogue has no credits
    // for came straight back every fifteen seconds and, being the open folder,
    // went first every time. One attempt, then leave it for a day.
    if (Date.now() - (Number(c.seriesMeta.infoTriedAt) || 0) < INFO_RETRY) return false;
    sweepNote = { kind: 'info', collection: c.name, left: 1 };
    let offline = false;
    try { await fetchShowInfo(c); } catch (e) { offline = true; }
    if (offline) sweepQuietUntil = Date.now() + SWEEP_OFFLINE;
    else if (c.seriesMeta && !c.seriesMeta.info) c.seriesMeta.infoTriedAt = Date.now();
    saveNow();
    return true;
  }

  const todo = buildQueue(c).filter((m) => {
    const r = rec(c, m.rel);
    return !r.info && !r.infoTried;
  });
  if (!todo.length) return false;

  sweepNote = { kind: 'info', collection: c.name, left: todo.length };
  let n = 0;
  for (const item of todo) {
    if (!sweepIdle()) break;
    const r = rec(c, item.rel);
    try {
      // A film already looked up for artwork or subtitles knows its own id;
      // only the ones that do not cost a second request.
      const id = (r.info && r.info.imdb) || await imdbIdFor(item.title);
      if (id) r.info = await fetchTitleInfo('movie', id);
      // Either way the attempt is recorded. Unattended work must not return to
      // a title the catalogue cannot name every fifteen seconds forever.
      r.infoTried = true;
    } catch (e) {
      // Offline, most likely. Asking again every fifteen seconds changes nothing.
      sweepQuietUntil = Date.now() + SWEEP_OFFLINE;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (++n >= SWEEP_CALLS) break;
  }
  saveNow();
  return true;
}

// A pass that finds nothing puts the sweep to sleep for ten minutes, which is
// right up until something changes underneath it. Adding a folder, pointing one
// at a new drive, or turning a switch back on all mean there may be work now.
function wakeSweep() {
  sweepQuietUntil = 0;
}

// The order the three kinds of work are taken in, which decides what you see
// happen and when.
//
// The folder you have open is finished completely first, headers and then
// credits, because that is the one you are looking at, and a folder quietly
// twentieth in line is indistinguishable from a feature that does not work.
//
// After that, the cheapest kind across the whole library before the dearest.
// Reading headers is local and quick, so a whole shelf of runtimes and
// resolutions arrives in half an hour; credits are network-bound and take
// hours, and would otherwise hold the quick work up behind them.
async function sweepStep() {
  const scan = state.backgroundScan !== false;
  const net = state.backgroundFetch !== false;

  // One listing per slice: this stats eighty folders, and the answer cannot
  // change in the middle of one. It comes back with the open folder first.
  const folders = sweepReachable();
  const open = folders[0];
  if (open && open.id === state.activeId) {
    if (scan && await sweepScanOne(open)) return true;
    if (net && await sweepInfoOne(open)) return true;
  }

  if (scan) for (const c of folders) if (await sweepScanOne(c)) return true;
  if (net) for (const c of folders) if (await sweepInfoOne(c)) return true;
  return false;
}

async function sweepTick() {
  if (sweeping || Date.now() < sweepQuietUntil || !sweepIdle()) return;
  sweeping = true;
  try {
    if (await sweepStep()) return;
    // Nothing outstanding anywhere. Rebuilding every queue for eighty folders
    // every fifteen seconds to rediscover that would be the most expensive
    // thing this program does, so go quiet for a while instead.
    sweepNote = null;
    sweepQuietUntil = Date.now() + SWEEP_QUIET;
  } catch (e) {
    sweepNote = null;
    sweepQuietUntil = Date.now() + SWEEP_QUIET;
  } finally {
    sweeping = false;
  }
}

setInterval(sweepTick, SWEEP_EVERY);

// Every film in the library with its folder forgotten. A folder is the right
// unit for a marathon and the wrong one for "what have I actually got" — a shelf
// called "Watched" says nothing about the hundred films inside it, and a film you
// half-remember is somewhere among seventeen shelves.
//
// Shows are deliberately left out. Flattening sixty of them would be three
// thousand rows nobody browses, and the season lists are already the right shape
// for that. Search still reaches every episode.
function allFilms() {
  const out = [];
  for (const c of state.collections) {
    try { if (!c.path || !fs.existsSync(c.path)) continue; } catch (e) { continue; }
    if (seriesShape(c)) continue;

    orderedFiles(c).forEach((f, i) => {
      // Read the record without creating one — listing should not write.
      const r = (c.progress && c.progress[f.rel]) || null;
      out.push({
        collectionId: c.id,
        collection: c.name,
        index: i,
        rel: f.rel,
        title: displayTitle(c, f.rel, false),
        art: artUrl(c, f.rel, ''),
        backdrop: artUrl(c, f.rel, 'bg'),
        done: !!(r && r.done),
        position: (r && r.position) || 0,
        duration: (r && r.duration) || 0,
        lastPlayed: (r && r.lastPlayed) || '',
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------- search
//
// Finding a title across every folder at once. Deliberately not buildQueue: that
// resolves artwork, subtitles and progress for every file, and doing it for nine
// hundred files on each keystroke would be absurd. This walks the cached
// directory listing and compares names, nothing more.

const SEARCH_LIMIT = 60;

function searchTitles(q) {
  const needle = String(q || '').trim().toLowerCase();
  // One letter matches most of a library, which is neither useful nor cheap.
  if (needle.length < 2) return { q: needle, hits: [], total: 0, folders: 0 };

  const hits = [];
  let total = 0;
  let folders = 0;

  for (const c of state.collections) {
    if (!c.path || !fs.existsSync(c.path)) continue;
    const series = !!seriesShape(c);
    let matchedHere = false;

    orderedFiles(c).forEach((f, i) => {
      const title = displayTitle(c, f.rel, series);
      // The filename is searched too: a release name carries the year and the
      // original title, which is often what you half-remember.
      if ((title + ' ' + f.rel).toLowerCase().indexOf(needle) === -1) return;
      total++;
      matchedHere = true;
      if (hits.length >= SEARCH_LIMIT) return;

      // Read the record without creating one — searching should not write.
      const r = (c.progress && c.progress[f.rel]) || null;
      hits.push({
        collectionId: c.id,
        collection: c.name,
        index: i,
        rel: f.rel,
        title: title,
        file: f.rel.split('/').pop(),
        series: series,
        done: !!(r && r.done),
        position: r ? r.position : 0,
        duration: r ? r.duration : 0,
        art: artUrl(c, f.rel, ''),
        backdrop: artUrl(c, f.rel, 'bg'),
      });
    });
    if (matchedHere) folders++;
  }

  return { q: needle, hits: hits, total: total, folders: folders };
}

// ---------------------------------------------------------------- details
//
// Two very different kinds of fact about the same film, gathered by one job.
//
//   What is in the file   resolution, codecs, audio and subtitle tracks, real
//                         runtime. Read straight out of the container header by
//                         probe.js. Local, exact, and free.
//
//   What the film is      cast, director, writer, genres, IMDb rating, plot.
//                         One catalogue lookup per title, cached forever after.
//
// Both are kept on the file's own progress record, so they survive a restart and
// a drive being unplugged. Neither is ever gathered behind your back: the scan
// only runs when you press the button.

let detailJob = null; // { collectionId, total, done, phase, running, ... }

// The probe is cheap to repeat but not free — roughly 75ms a file on an external
// drive, which is a minute for a shelf of 800. Cache on size and mtime so a
// rescan only pays for what actually changed.
function storedMedia(c, rel, size) {
  const m = rec(c, rel).media;
  if (!m || !m.at) return null;
  if (size && m.size && m.size !== size) return null;   // the file was replaced
  return m;
}

// A file the probe cannot read would otherwise be tried again on every scan.
// That barely mattered while scanning only happened when you pressed a button;
// it matters a great deal now that it also happens on its own. Record the
// attempt the same way a success is recorded, so it counts as dealt with.
function markUnreadable(c, rel, size) {
  rec(c, rel).media = { at: new Date().toISOString(), size: size || 0, unreadable: true };
}

function probeInto(c, rel) {
  const file = path.join(c.path, rel.split('/').join(path.sep));
  const p = probe.probeFile(file);
  if (!p) return null;
  p.at = new Date().toISOString();
  const r = rec(c, rel);
  r.media = p;
  // Runtime used to arrive only after VLC had played a title once, which is why
  // an untouched shelf shows "Not started" with no length and no part strip.
  // The container knows it already. VLC still overwrites this on first play, so
  // the worst case is the estimate being replaced by the same number.
  if (!r.duration && p.duration > 0) r.duration = p.duration;
  return p;
}

// Cinemeta's catalogue search returns no people at all — only id, name, poster
// and year — so identifying a film and describing it are two separate requests.
async function fetchTitleInfo(kind, imdb) {
  const full = await getJson('https://v3-cinemeta.strem.io/meta/' + kind + '/' + imdb + '.json');
  const m = (full && full.meta) || {};
  const list = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : (v ? [String(v)] : []));
  return {
    imdb: imdb,
    name: m.name || '',
    year: String(m.year || m.releaseInfo || ''),
    rating: m.imdbRating ? String(m.imdbRating) : '',
    runtime: m.runtime || '',
    genres: list(m.genres || m.genre),
    cast: list(m.cast),
    director: list(m.director),
    writer: list(m.writer),
    country: m.country || '',
    awards: m.awards || '',
    description: m.description || '',
    at: new Date().toISOString(),
  };
}

// A show is one lookup for the whole collection; its people go on seriesMeta
// beside the episode list that is already there.
async function fetchShowInfo(c) {
  if (!c.seriesMeta || !c.seriesMeta.imdb) return null;
  const info = await fetchTitleInfo('series', c.seriesMeta.imdb);
  c.seriesMeta.info = info;
  saveNow();
  return info;
}

async function runDetailJob(c, force) {
  const queue = buildQueue(c);
  const series = !!seriesShape(c);
  detailJob = {
    collectionId: c.id, total: queue.length, done: 0,
    read: 0, found: 0, failed: 0, running: true,
    phase: 'files', note: 'reading file headers',
  };

  // Phase one: what is inside each file. No network, so this always works.
  //
  // Reading a header is synchronous and takes about 75ms on an external drive,
  // so a shelf of 100 films would hold the event loop for eight seconds — long
  // enough that the progress bar could never be drawn and the page would look
  // hung. Hand control back between files so the poll gets served.
  for (const item of queue) {
    if (!detailJob || !detailJob.running) break;
    detailJob.done++;
    if (!force && storedMedia(c, item.rel, item.size)) continue;
    try {
      if (probeInto(c, item.rel)) detailJob.read++;
      else markUnreadable(c, item.rel, item.size);
    } catch (e) { markUnreadable(c, item.rel, item.size); }
    await new Promise((resolve) => setImmediate(resolve));
  }
  saveNow();
  if (!detailJob || !detailJob.running) return;

  // Phase two: who made it. One request for a show, one per film otherwise.
  detailJob.phase = 'titles';
  detailJob.done = 0;
  detailJob.note = 'looking up cast and crew';

  if (series) {
    detailJob.total = 1;
    try {
      if (force || !(c.seriesMeta && c.seriesMeta.info)) await fetchShowInfo(c);
      if (c.seriesMeta && c.seriesMeta.info) detailJob.found++; else detailJob.failed++;
    } catch (e) {
      detailJob.failed++;
      detailJob.error = 'Could not reach the catalogue.';
    }
    detailJob.done = 1;
  } else {
    detailJob.total = queue.length;
    for (const item of queue) {
      if (!detailJob || !detailJob.running) break;
      detailJob.done++;
      const r = rec(c, item.rel);
      if (!force && r.info) { detailJob.found++; continue; }
      // A film that has already been looked up for artwork or subtitles knows
      // its own id; only the ones that do not cost a second request.
      try {
        const id = (r.info && r.info.imdb) || await imdbIdFor(item.title);
        if (!id) { r.info = null; detailJob.failed++; continue; }
        r.info = await fetchTitleInfo('movie', id);
        detailJob.found++;
      } catch (e) {
        detailJob.failed++;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    saveNow();
  }

  detailJob.running = false;
  detailJob.finishedAt = Date.now();
}

const KB = 1024, MB = KB * 1024, GB = MB * 1024;
function niceSize(n) {
  if (!n) return '';
  if (n >= GB) return (n / GB).toFixed(n >= 10 * GB ? 0 : 1) + ' GB';
  if (n >= MB) return Math.round(n / MB) + ' MB';
  return Math.round(n / KB) + ' KB';
}

// Everything the Details view draws, for one collection. Only what has already
// been gathered — this never reads a file or the network, so opening the page is
// instant whether or not you have run a scan.
function detailsFor(c) {
  const missing = !c.path || !fs.existsSync(c.path);
  const queue = missing ? [] : buildQueue(c);
  const series = !!seriesShape(c);
  const show = (c.seriesMeta && c.seriesMeta.info) || null;

  const items = queue.map((m) => {
    const r = rec(c, m.rel);
    const media = r.media || null;
    // The pixels are the fact and the label is an opinion about them, so the
    // label is worked out fresh every time. A cached "576p" would otherwise
    // outlive the day the bucketing was wrong about 4:3 video.
    if (media && media.width) media.quality = probe.qualityLabel(media.width, media.height) || media.quality;
    return {
      rel: m.rel,
      title: m.title,
      file: m.rel.split('/').pop(),
      season: m.season, episode: m.episode,
      done: m.done,
      size: m.size || (media && media.size) || 0,
      sizeText: niceSize(m.size || (media && media.size) || 0),
      art: m.art,
      backdrop: m.backdrop,
      media: media,
      info: series ? null : (r.info || null),
    };
  });

  // A shelf-level summary: what you actually own, in one line each.
  const tally = (key, pick) => {
    const counts = {};
    for (const it of items) {
      const v = pick(it);
      if (!v) continue;
      counts[v] = (counts[v] || 0) + 1;
    }
    return Object.keys(counts)
      .map((k) => ({ name: k, count: counts[k] }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  const scanned = items.filter((it) => it.media && !it.media.unreadable).length;
  const identified = series ? (show ? items.length : 0) : items.filter((it) => it.info).length;
  const bytes = items.reduce((n, it) => n + (it.size || 0), 0);
  const seconds = items.reduce((n, it) => n + ((it.media && it.media.duration) || 0), 0);

  // People, counted across the whole folder. For a show there is one credit
  // list, so this is really only interesting on a film shelf.
  const credit = (field) => {
    const counts = {};
    for (const it of items) {
      for (const who of ((it.info && it.info[field]) || [])) counts[who] = (counts[who] || 0) + 1;
    }
    return Object.keys(counts).map((k) => ({ name: k, count: counts[k] }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  return {
    id: c.id, name: c.name, series: series, missing: missing,
    show: show,
    items: items,
    summary: {
      files: items.length, scanned: scanned, identified: identified,
      bytes: bytes, bytesText: niceSize(bytes), seconds: Math.round(seconds),
      quality: tally('quality', (it) => it.media && it.media.quality),
      video: tally('video', (it) => it.media && it.media.video),
      container: tally('container', (it) => it.media && it.media.container),
      source: tally('source', (it) => it.media && it.media.source),
      genres: (function () {
        const counts = {};
        const lists = series
          ? [(show && show.genres) || []]
          : items.map((it) => (it.info && it.info.genres) || []);
        for (const g of lists) for (const name of g) counts[name] = (counts[name] || 0) + 1;
        return Object.keys(counts).map((k) => ({ name: k, count: counts[k] }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      })(),
      cast: series ? ((show && show.cast) || []).map((n) => ({ name: n, count: 1 })) : credit('cast'),
      directors: series ? ((show && show.director) || []).map((n) => ({ name: n, count: 1 })) : credit('director'),
    },
    job: detailJob && detailJob.collectionId === c.id ? detailJob : null,
  };
}

// The address of a piece of artwork, or null when there is none.
//
// The stamp on the end is the mtime of the file this actually resolved to, and
// it is the whole point of this function. An episode with no still yet is served
// the show's image as a stand-in; the browser then caches that under the
// episode's address, and when the real still arrives minutes later the address
// has not changed, so the stale picture stays. A whole season of identical
// frames, and no amount of reloading shifts it: these are fetched by script
// after the page has loaded, which a hard reload does not reach.
//
// Change the file, change the address.
// The stamp is what makes the address change when the picture does, so it has to
// be read off the file — but it is read once per file per request, and a library
// of three thousand asks for six thousand of them. Most resolve to the same few
// hundred paths, because a whole show falls back to one poster, so caching by
// path collapses nearly all of it. Same lifetime as the lookup above it.
const stampCache = new Map(); // absolute path -> { at, stamp }

function artStamp(file) {
  const hit = stampCache.get(file);
  const now = Date.now();
  if (hit && now - hit.at < ART_TTL) return hit.stamp;
  let stamp = 0;
  try { stamp = Math.round(fs.statSync(file).mtimeMs); } catch (e) { /* raced a download */ }
  stampCache.set(file, { at: now, stamp: stamp });
  return stamp;
}

function artUrl(c, rel, kind) {
  const found = kind === 'bg' ? findBackdrop(c, rel) : findArt(c, rel);
  if (!found) return null;
  const stamp = artStamp(found);
  return '/api/art?' + (kind === 'bg' ? 'kind=bg&' : '') +
    'c=' + encodeURIComponent(c.id) + '&rel=' + urlPart(rel) + '&v=' + stamp;
}

// encodeURIComponent leaves ( ) ' * ! alone, and those break CSS url() when the
// address is dropped into a background-image. Encode them too.
function urlPart(s) {
  return encodeURIComponent(s).replace(/[()'*!]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function rec(c, rel) {
  if (!c.progress[rel]) {
    c.progress[rel] = { position: 0, duration: 0, done: false, lastPlayed: null };
  }
  return c.progress[rel];
}

// The order the queue numbers files in. Search needs the same numbering to hand
// back an index that opens the film you clicked, so both go through here rather
// than each sorting for itself and drifting apart later.
function orderedFiles(c) {
  const files = scanLibrary(c.path).slice();

  // Filename order is usually right, but season/episode order is definitive —
  // it survives inconsistent naming across seasons.
  if (seriesShape(c)) {
    files.sort((a, b) => {
      const pa = parseEpisode(a.rel), pb = parseEpisode(b.rel);
      if (!pa || !pb) return collator.compare(a.rel, b.rel);
      return (pa.season - pb.season) || (pa.episode - pb.episode) || collator.compare(a.rel, b.rel);
    });
  }
  return files;
}

// Listing a video's subtitle tracks means opening the video: a megabyte off the
// disk per file, nine when the track table sits past the first one. It is by far
// the most expensive thing a queue does, and almost nothing needs it — only the
// collection you actually have open draws a subtitle dropdown.
//
// It used to happen for every collection on every /api/state, because the Library
// grid and the tab counts are built from queues too. Measured on a 23-folder
// library: 1,085 MB read to draw a list of folder names, of which 1,084 MB was
// for folders that were not even on screen. On an external drive that is the
// difference between a two-minute first load and an instant one. So `withSubs`
// is opt-in, and the two callers that genuinely need it ask.
function buildQueue(c, withSubs) {
  const files = orderedFiles(c);
  const series = seriesShape(c);

  return files.map((f, i) => {
    const r = rec(c, f.rel);
    const ep = series ? parseEpisode(f.rel) : null;
    return {
      index: i,
      rel: f.rel,
      size: f.size,
      title: displayTitle(c, f.rel, series),
      season: ep ? ep.season : null,
      episode: ep ? ep.episode : null,
      overview: (series && episodeMeta(c, f.rel) || {}).overview || null,
      position: r.position,
      duration: r.duration,
      done: r.done,
      lastPlayed: r.lastPlayed,
      art: artUrl(c, f.rel, ''),
      backdrop: artUrl(c, f.rel, 'bg'),
      artTried: !!r.artTried,
      needsArt: !artComplete(c, f.rel),
      subs: withSubs ? subsFor(c, f.rel) : null,
      audio: withSubs ? audioFor(c, f.rel) : null,
    };
  });
}

function currentIndex(queue) {
  return queue.findIndex((m) => !m.done);
}

// ---------------------------------------------------------------- vlc

let session = null;

// VLC lives somewhere different on each machine, so remember one path per
// platform. Sharing a single field meant the two laptops overwrote each other
// every time the disk moved.
function vlcSlot() {
  return process.platform;
}

function rememberVlc(p) {
  state.vlcPaths = state.vlcPaths || {};
  state.vlcPaths[vlcSlot()] = p;
  state.vlcPath = p;             // what this machine is using, for the UI
  save();
}

function findVlc() {
  const saved = (state.vlcPaths && state.vlcPaths[vlcSlot()]) || '';
  if (saved && fs.existsSync(saved)) { state.vlcPath = saved; return saved; }
  for (const cand of vlcCandidates()) {
    if (fs.existsSync(cand)) { rememberVlc(cand); return cand; }
  }
  const onPath = vlcOnPath();
  if (onPath) { rememberVlc(onPath); return onPath; }
  state.vlcPath = '';
  return null;
}

function play(c, index, extraSeconds) {
  if (session) throw new Error('An episode is already playing.');
  const vlc = findVlc();
  if (!vlc) throw new Error('VLC was not found. Set the VLC path in Settings.');

  const queue = buildQueue(c);
  const item = queue[index];
  if (!item) throw new Error('That episode is no longer in the collection.');

  const file = path.join(c.path, item.rel);
  if (!fs.existsSync(file)) throw new Error('File is missing: ' + item.rel);

  // Marking something watched parks its resume point at the very end, so asking
  // to play it again used to start at the last second and refuse outright with
  // "there is nothing left to watch in this file" — which is true of the resume
  // point and useless as an answer to "play this". Picking a finished title on
  // purpose can only mean watching it again, so it starts from the top.
  //
  // The resume point has to be cleared as well as the start time: while VLC is
  // running, progress is recorded as max(stored position, current time), and a
  // stored position still sitting at the end would swallow every update.
  //
  // What is deliberately not touched is `done`. Replaying one episode of a
  // finished show is not un-finishing the show, and quietly clearing the flag
  // would make the collection incomplete and then count a second time through
  // when the episode ended.
  const atEnd = item.duration > 0 && item.position >= item.duration - 5;
  if (item.done || atEnd) {
    rec(c, item.rel).position = 0;
    item.position = 0;
  }

  const start = Math.max(0, Math.floor(item.position));
  const budget = Math.floor(sittingLength(c)) + (Number(extraSeconds) || 0);
  const whole = !!c.fullMode;                  // watch it all in one go
  const leftInFilm = item.duration > 0 ? Math.max(0, Math.floor(item.duration) - start) : Infinity;

  // No short-sitting guard any more: every sitting is a full episode unless the
  // film itself runs out first, and finishing a film off is always worth doing.

  // In whole-film mode nothing is capped: VLC simply runs to the end.
  let stop = whole ? (item.duration > 0 ? Math.floor(item.duration) : 0) : start + budget;
  if (!whole && item.duration > 0) stop = Math.min(stop, Math.floor(item.duration));
  if (leftInFilm !== Infinity && leftInFilm < 5) {
    throw new Error('There is nothing left to watch in this file.');
  }
  if (!whole && stop - start < 5) throw new Error('There is nothing left to watch in this file.');

  const httpPort = 9911 + Math.floor(Math.random() * 60);
  const password = 'ep' + Math.random().toString(36).slice(2, 10);

  // Cinema mixes carry an enormous dynamic range: a whisper works because the
  // room is silent, and an explosion has headroom to be startling. A living room
  // has a fridge and speakers the size of a matchbox, so the dialogue disappears
  // and the explosion is punishing. Worse, on a stereo TV the centre channel —
  // where nearly all the dialogue lives — is attenuated as six channels are
  // folded into two, while the effects channels sum together. The gap widens
  // exactly where you needed it to close.
  //
  // VLC's compressor closes it: quiet parts up, loud parts down. Its own
  // defaults are far too mild to help, hence the values here.
  const EVEN = {
    gentle: { threshold: -18, ratio: 3, attack: 25, release: 250, makeup: 6 },
    strong: { threshold: -26, ratio: 8, attack: 15, release: 200, makeup: 12 },
  };
  const even = EVEN[state.audioEven];

  const args = [
    file,
    '--start-time=' + start,
    '--play-and-exit',
    '--no-one-instance',
    '--no-loop',
    '--no-repeat',
    '--no-random',
    '--no-video-title-show',
    '--extraintf=http',
    '--http-host=127.0.0.1',
    '--http-port=' + httpPort,
    '--http-password=' + password,
  ];
  // A VLC that has never been run, like the one the installer carries, opens with
  // a privacy question and can offer updates, both on top of the film. Settled
  // here instead. Windows only: these belong to the Qt interface VLC uses there.
  if (IS_WIN) args.push('--no-qt-privacy-ask', '--no-qt-updates-notif');
  // Subtitles: an embedded track, an external file, or none at all.
  const sub = subTarget(c, item.rel);
  if (sub.off) args.push('--no-spu');
  else if (sub.file) args.push('--sub-file=' + sub.file);
  else args.push('--sub-track-id=' + sub.track);


  // VLC forgets a hand-tuned delay the moment it closes, and NAVFLIX starts a
  // fresh VLC every sitting — so the offset is stored per film and reapplied.
  // --sub-delay counts in tenths of a second.
  const delayMs = Number(rec(c, item.rel).subDelay) || 0;
  if (!sub.off && delayMs) args.push('--sub-delay=' + Math.round(delayMs / 100));

  // Only cap the session when there is a daily limit to respect.
  if (!whole) args.push('--stop-time=' + stop);

  // Only when you have picked one. Auto stays out of the way entirely.
  const wantAudio = (rec(c, item.rel) || {}).audio;
  if (wantAudio !== undefined && audioTracks(c, item.rel).some((t) => t.id === wantAudio)) {
    args.push('--audio-track-id=' + wantAudio);
  }

  if (even) {
    args.push('--audio-filter=compressor');
    args.push('--compressor-rms-peak=0');            // 0 = RMS, which tracks speech
    args.push('--compressor-attack=' + even.attack);
    args.push('--compressor-release=' + even.release);
    args.push('--compressor-threshold=' + even.threshold);
    args.push('--compressor-ratio=' + even.ratio);
    args.push('--compressor-knee=2.5');
    args.push('--compressor-makeup-gain=' + even.makeup);
  }

  if (state.fullscreen) args.push('--fullscreen');

  const proc = spawn(vlc, args, { detached: false, stdio: 'ignore' });

  session = {
    proc: proc,
    collectionId: c.id,
    index: index,
    rel: item.rel,
    title: item.title,
    start: start,
    stop: stop,
    httpPort: httpPort,
    password: password,
    time: start,
    length: item.duration || 0,
    vlcState: 'starting',
    lastPoll: Date.now(),
    subDelaySeen: null,          // the subtitle delay VLC last reported, in ms
    subDelayHold: 0,             // ignore its reports until this time
    timer: null,
  };

  rec(c, item.rel).lastPlayed = new Date().toISOString();
  save();

  session.timer = setInterval(poll, 2000);
  proc.on('exit', finish);
  proc.on('error', finish);

  return session;
}

// Switch the subtitle on the VLC that is already playing, rather than only on
// the next sitting. VLC numbers its subtitle streams exactly as --sub-track-id
// does — verified by snapshotting the same frame with each track selected and
// getting three different pictures — and anything that is not a subtitle stream,
// 0 included, turns them off.
//
// An external .srt cannot be swapped in this way: it is handed to VLC as a
// launch flag. That choice is saved and takes effect on the next sitting, and
// the caller is told which of the two happened.
// The SYNC buttons stored an offset and did nothing else, so pressing them
// while the film was on screen appeared to do nothing at all — the number was
// only handed to VLC as --sub-delay on the next launch. VLC takes it live as
// well, in seconds: verified against a real VLC, which reads the value back
// exactly, fractions and negatives included.
function applyDelayLive(c, rel, ms) {
  if (!session || session.collectionId !== c.id || session.rel !== rel) return 'next sitting';
  vlcCommand('subdelay', { val: String(ms / 1000) });
  // A report already on its way still carries the old number, and reading it back
  // would undo this. Give VLC a moment before believing what it says again.
  session.subDelaySeen = ms;
  session.subDelayHold = Date.now() + 2500;
  return 'now';
}

// VLC has sync keys of its own (G and H), and while a film fills the screen they
// are the ones within reach. Only the SYNC buttons were ever saved, so a sync
// fixed in VLC was gone when the next part of the same film started. VLC reports
// its delay with everything else, so a change made there is kept as well.
function noteSubDelay(r, seconds) {
  if (typeof seconds !== 'number' || !isFinite(seconds)) return;
  if (Date.now() < session.subDelayHold) return;
  const ms = Math.round(seconds * 1000);
  const saved = Number(r.subDelay) || 0;

  // The first report is where this VLC started, not something anyone pressed.
  // --sub-delay only counts in tenths, so put right whatever that rounded away.
  if (session.subDelaySeen === null) {
    session.subDelaySeen = ms;
    if (ms !== saved) applyDelayLive(findCollection(session.collectionId), session.rel, saved);
    return;
  }
  if (ms === session.subDelaySeen) return;
  session.subDelaySeen = ms;
  if (ms === 0) delete r.subDelay; else r.subDelay = ms;
}

// Re-timing rewrites the subtitle file, and VLC read that file when it started.
// Nothing short of loading it again will do, so the sitting is restarted where
// it stands — which is the one thing NAVFLIX is already good at.
function restartHere(c, rel) {
  if (!session || session.collectionId !== c.id || session.rel !== rel) return 'next sitting';
  const index = session.index;
  const at = Math.max(0, Math.floor(session.time));
  rec(c, rel).position = at;
  saveNow();
  stopSession();
  // VLC takes a moment to go. Starting the replacement before it has would throw
  // "already playing", so wait for the session to clear rather than guess a delay.
  let tries = 0;
  const again = () => {
    if (session) {
      if (++tries > 12) return;                 // six seconds; something is stuck
      return setTimeout(again, 500);
    }
    try { play(c, index); } catch (e) { /* the Play button is still there */ }
  };
  setTimeout(again, 900);
  return 'restarting';
}

function applySubLive(c, rel, choice) {
  if (!session || session.collectionId !== c.id || session.rel !== rel) return 'not playing';
  if (choice === 'off') { vlcCommand('subtitle_track', { val: '0' }); return 'now'; }

  const target = subTarget(c, rel);
  if (target.off) { vlcCommand('subtitle_track', { val: '0' }); return 'now'; }
  // A file rather than a track inside the video: downloaded, or sitting next to
  // the film. VLC takes one while it is playing, and turns it on, which is the
  // whole point of fetching a subtitle in the middle of a film. This used to
  // answer "next sitting" and do nothing, so a download during a film looked
  // like it had failed.
  if (target.file) { vlcCommand('addsubtitle', { val: target.file }); return 'now'; }
  vlcCommand('subtitle_track', { val: String(target.track) });
  return 'now';
}

// Same interface, same numbering as the subtitle switch above — which was the
// one verified by experiment rather than assumed, so audio inherits a tested
// convention rather than a guessed one. Auto cannot be applied to a running
// VLC (there is no "go back to your default" command), so it waits.
function applyAudioLive(c, rel, choice) {
  if (!session || session.collectionId !== c.id || session.rel !== rel) return 'not playing';
  if (choice === 'auto') return 'next sitting';
  vlcCommand('audio_track', { val: String(choice) });
  return 'now';
}

// The same local interface poll() reads from also takes commands, so pausing
// and seeking from the phone need no extra machinery.
function vlcCommand(command, params) {
  if (!session) return false;
  const s = session;
  const qs = new URLSearchParams(Object.assign({ command: command }, params || {}));
  const req = http.request(
    {
      host: '127.0.0.1',
      port: s.httpPort,
      path: '/requests/status.json?' + qs.toString(),
      headers: {
        Authorization: 'Basic ' + Buffer.from(':' + s.password).toString('base64'),
      },
      timeout: 1800,
    },
    (res) => { res.resume(); }        // fire and forget; poll() reads the result
  );
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end();
  return true;
}

function poll() {
  if (!session) return;
  const s = session;
  const req = http.request(
    {
      host: '127.0.0.1',
      port: s.httpPort,
      path: '/requests/status.json',
      headers: {
        Authorization: 'Basic ' + Buffer.from(':' + s.password).toString('base64'),
      },
      timeout: 1800,
    },
    (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { apply(JSON.parse(body)); } catch (e) { /* vlc not ready yet */ }
      });
    }
  );
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end();
}

function apply(json) {
  if (!session) return;
  const c = findCollection(session.collectionId);
  if (!c) return;

  const now = Date.now();
  const elapsed = (now - session.lastPoll) / 1000;
  session.lastPoll = now;

  const time = Number(json.time) || 0;
  const length = Number(json.length) || 0;
  session.vlcState = json.state || 'unknown';
  // VLC's scale is 0-256 for 100%, and it will go above that. Measured, not
  // assumed: val=128 reads back 128, and +50 from 256 reads back 306.
  if (json.volume != null) session.volume = Number(json.volume) || 0;
  if (length > 0) session.length = length;
  if (time > 0) session.time = time;

  const r = rec(c, session.rel);
  if (length > 0) r.duration = length;
  if (time > 0) r.position = time;
  if (time > 0) noteSubDelay(r, json.subtitledelay);

  // Only real playing time is counted, so pausing to make tea is free. This is
  // now just a statistic — nothing is rationed by it.
  if (json.state === 'playing' && elapsed > 0 && elapsed < 15) {
    c.day.secondsWatched += elapsed;
  }
  save();
}

function finish() {
  finishSession();
  // The app window was closed while this was playing (see "stopping"): now the
  // position is saved, it is safe to stop.
  if (quitAfterPlayback && !session) quitNow();
}

function finishSession() {
  if (!session) return;
  const s = session;
  session = null;
  clearInterval(s.timer);

  const c = findCollection(s.collectionId);
  if (!c) return saveNow();

  const r = rec(c, s.rel);
  const reached = Math.max(r.position, s.time);
  r.position = reached;
  if (r.duration > 0 && reached >= r.duration - 30) {
    r.done = true;
    r.position = r.duration;
  }

  const seconds = Math.max(0, Math.round(reached - s.start));
  if (seconds > 20) {
    c.history.unshift({
      date: dayKey(),
      file: s.rel,
      title: s.title,
      from: Math.round(s.start),
      to: Math.round(reached),
      seconds: seconds,
    });
    c.history = c.history.slice(0, 300);
  }
  saveNow();
}

function stopSession() {
  if (!session) return;
  try { session.proc.kill(); } catch (e) {}
  setTimeout(() => { if (session) finish(); }, 800);
}

// ---------------------------------------------------------------- folder picker

function listRoots() {
  const out = [];
  const add = (name, p) => {
    try { if (p && fs.existsSync(p)) out.push({ name: name, path: p }); } catch (e) {}
  };

  if (IS_WIN) {
    for (let i = 67; i <= 90; i++) {
      add(String.fromCharCode(i) + ':\\', String.fromCharCode(i) + ':\\');
    }
    return out;
  }

  const home = os.homedir();
  add('Home', home);
  add('Movies', path.join(home, IS_MAC ? 'Movies' : 'Videos'));
  add('Downloads', path.join(home, 'Downloads'));

  const containers = IS_MAC
    ? ['/Volumes']
    : ['/media/' + (process.env.USER || ''), '/media', '/mnt', '/run/media/' + (process.env.USER || '')];
  for (const container of containers) {
    let kids = [];
    try { kids = fs.readdirSync(container, { withFileTypes: true }); } catch (e) { continue; }
    for (const k of kids) {
      if (k.isDirectory() && !k.name.startsWith('.')) add(k.name, path.join(container, k.name));
    }
  }

  add('/', '/');
  return out;
}

function browse(dir) {
  if (!dir) return { path: '', parent: '', dirs: listRoots(), videoCount: 0 };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { path: dir, parent: '', dirs: [], videoCount: 0, error: 'Cannot open that folder.' };
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$'))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => collator.compare(a.name, b.name));
  const videoCount = entries.filter(
    (e) => e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())
  ).length;
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? '' : parent, dirs: dirs, videoCount: videoCount };
}

// ---------------------------------------------------------------- api

// Is this collection a show, and how many seasons?
//
// Normally read straight off the folder. When the folder is unreachable — an
// external drive unplugged — fall back to the progress map, which still holds
// every filename the app has ever scanned. Running the same episode test over
// those names separates shows from film shelves cleanly (measured on a real
// library: 99-100% of names parse as episodes for shows, 0% for film folders),
// so the Library can sort itself without asking you to plug the drive in.
// A folder that has just become complete has been through once more than it had
// a moment ago. Worked out here rather than at the four separate places a title
// can be marked done, because those are four chances to forget one — and because
// finishing the last episode by watching it should count exactly like finishing
// it by pressing a button.
//
// The stored flag is the whole trick: without it every poll after the last
// episode would look like a fresh completion and the count would run away. It
// goes false again the moment anything is put back to unwatched, which is what
// makes Start it over the beginning of a second time through.
function noteCompletion(c, queue, missing) {
  if (missing || !queue.length) return;
  const complete = queue.every((m) => m.done);
  if (complete === !!c.complete) return;
  if (complete) c.timesWatched = (Number(c.timesWatched) || 0) + 1;
  c.complete = complete;
  save();
}

function shapeOf(c, queue, missing) {
  if (!missing) {
    const series = !!seriesShape(c);
    const seen = {};
    queue.forEach((m) => { if (m.season != null) seen[m.season] = true; });
    const seasons = Object.keys(seen).length;

    if (c.isSeries !== series || c.seasonCount !== seasons) {
      c.isSeries = series;
      c.seasonCount = seasons;
      save();
    }
    return { series: series, seasons: seasons };
  }

  const rels = Object.keys(c.progress || {});
  if (!rels.length) return { series: !!c.isSeries, seasons: c.seasonCount || 0 };

  const seen = {};
  let eps = 0;
  for (const rel of rels) {
    const p = parseEpisode(rel);
    if (!p) continue;
    eps++;
    seen[p.season] = true;
  }
  // Same 60% bar seriesShape uses. Shows clear it easily even with a stray
  // Extras folder or a double-episode file the pattern cannot read.
  const series = eps / rels.length >= 0.6;
  return { series: series, seasons: series ? Object.keys(seen).length : 0 };
}

function collectionCard(c) {
  rollDay(c);
  const missing = !c.path || !fs.existsSync(c.path);
  const queue = missing ? [] : buildQueue(c);
  const cur = currentIndex(queue);
  // Worked out once. It writes back to the collection when it changes, so
  // calling it three times was three chances to save the same thing.
  const shape = shapeOf(c, queue, missing);
  noteCompletion(c, queue, missing);
  return {
    id: c.id,
    name: c.name,
    path: c.path,
    missing: missing,
    episodeMinutes: c.episodeMinutes,
    total: queue.length,
    done: queue.filter((m) => m.done).length,
    currentTitle: cur >= 0 ? queue[cur].title : null,
    timesWatched: Number(c.timesWatched) || 0,
    shape: c.shape || 'auto',
    tags: Array.isArray(c.tags) ? c.tags : [],
    noArt: queue.filter((m) => m.needsArt && !m.artTried).length,
    // The other two kinds of outstanding work, so the Library can say how far
    // along the whole shelf is rather than making you open each folder to find
    // out. A show's credits are one lookup for the folder, not one per episode.
    noScan: queue.filter((m) => !storedMedia(c, m.rel, m.size)).length,
    noInfo: shape.series
      ? ((c.seriesMeta && c.seriesMeta.info) ? 0 : 1)
      : queue.filter((m) => { const r = rec(c, m.rel); return !r.info && !r.infoTried; }).length,
    infoUnit: shape.series ? 'show' : 'films',
    series: shape.series,
    // A cover for the library grid: whatever the collection is up to next.
    art: (function () {
      const pick = queue[cur >= 0 ? cur : 0];
      if (!pick) return null;
      return pick.backdrop || pick.art || null;
    })(),
    // The one thing this collection would play next, described well enough for
    // Continue watching to draw it without asking for the whole queue.
    resume: (function () {
      const pick = queue[cur >= 0 ? cur : 0];
      if (!pick) return null;
      return {
        index: pick.index,
        rel: pick.rel,
        title: pick.title,
        season: pick.season,
        episode: pick.episode,
        position: pick.position,
        duration: pick.duration,
        // "Started" means part-way through, which is a different offer from
        // "here is the next one" and the two are labelled differently.
        started: pick.position > 0 && !pick.done,
        art: pick.backdrop || pick.art || null,
      };
    })(),
    seasons: shape.seasons,
    fullMode: !!c.fullMode,
    sittingLength: Math.round(sittingLength(c)),
    watchedToday: Math.round(c.day.secondsWatched),
    playing: !!(session && session.collectionId === c.id),
    // Newest play anywhere in the collection. The tab row uses it to show the
    // two or three marathons you are mid-way through instead of every folder
    // you have ever added. ISO timestamps sort correctly as plain strings.
    lastPlayed: (function () {
      let best = null;
      for (const rel of Object.keys(c.progress || {})) {
        const t = c.progress[rel].lastPlayed;
        if (t && (!best || t > best)) best = t;
      }
      return best;
    })(),
  };
}

function snapshot(local) {
  const c = activeCollection();
  const cards = state.collections.map(collectionCard);

  const base = {
    collections: cards,
    activeId: c ? c.id : '',
    vlcPath: findVlc() || '',
    fullscreen: state.fullscreen,
    tmdbKey: state.tmdbKey || '',
    openOnStart: state.openOnStart !== false,
    audioEven: state.audioEven || 'off',
    background: {
      scan: state.backgroundScan !== false,
      fetch: state.backgroundFetch !== false,
      note: sweepNote,
    },
    // Where this copy is listening, for the address at the foot of the page.
    // Only for this machine, like the pairing code below.
    // `lan` is whether this process is really listening on the network. Switching
    // the remote on only takes effect at the next start, and until then the
    // phone address would lead nowhere.
    server: local
      ? { url: 'http://localhost:' + PORT, port: PORT, preferred: PORT_PREFERRED, lan: HOST !== '127.0.0.1', version: VERSION }
      : null,
    remote: {
      enabled: !!state.remote.enabled,
      // The code and the addresses are only ever sent to this machine. A paired
      // phone has no business reading the credential it paired with.
      pin: local ? state.remote.pin : '',
      addresses: local ? lanAddresses().map((a) => 'http://' + a + ':' + PORT + '/remote') : [],
      paired: (state.remote.tokens || []).length,
    },
    artJob: artJob,
    subJob: subJob,
    playing: session
      ? {
          collectionId: session.collectionId,
          rel: session.rel,
          title: session.title,
          index: session.index,
          time: session.time,
          length: session.length,
          start: session.start,
          stop: session.stop,
          vlcState: session.vlcState,
          volume: session.volume == null ? null : Math.round((session.volume / 256) * 100),
        }
      : null,
  };

  if (!c) return Object.assign(base, { active: null });

  const missing = !c.path || !fs.existsSync(c.path);
  // The one queue that is actually looked at, so the one that pays for subtitles.
  const queue = missing ? [] : buildQueue(c, true);
  const totalDuration = queue.reduce((a, m) => a + (m.duration || 0), 0);
  const watched = queue.reduce((a, m) => a + (m.done ? (m.duration || m.position) : m.position), 0);
  const days = new Set(c.history.map((h) => h.date));

  return Object.assign(base, {
    active: {
      id: c.id,
      name: c.name,
      path: c.path,
      missing: missing,
      episodeMinutes: c.episodeMinutes,
      fullMode: !!c.fullMode,
      series: (function () { const sh = seriesShape(c); return sh ? { show: (c.seriesMeta && c.seriesMeta.name) || sh.show } : null; })(),
      queue: queue,
      currentIndex: currentIndex(queue),
      sittingLength: Math.round(sittingLength(c)),
      watchedToday: Math.round(c.day.secondsWatched),
      totalDuration: totalDuration,
      watched: watched,
      daysWatched: days.size,
      timesWatched: Number(c.timesWatched) || 0,
      history: c.history.slice(0, 40),
    },
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (chunk) => { b += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); }
    });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Resolve the collection a request targets: explicit id, else the active one.
function target(body) {
  const c = body && body.collectionId ? findCollection(body.collectionId) : activeCollection();
  if (!c) throw new Error('No collection selected. Add a folder first.');
  return c;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  // The typeface ships with the app (public/fonts), so every machine draws the
  // same letters instead of whatever its system happens to have.
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Requests from this machine are trusted exactly as before. Anything arriving
// over the network is a paired phone, and gets a much smaller surface: it can
// drive playback, but not reconfigure the app or read the filesystem.
//
// That distinction is not cosmetic. /api/settings takes a vlcPath that ends up
// in spawn(), and /api/browse lists any directory, so both stay local-only.
const REMOTE_ALLOWED = new Set([
  '/api/state', '/api/art', '/api/play', '/api/stop', '/api/mark',
  '/api/collections/select', '/api/subs', '/api/subs/next', '/api/subs/delay',
  '/api/audio',
  '/api/vlc/pause', '/api/vlc/seek', '/api/vlc/volume', '/api/remote/unpair',
]);

// ---- requests from other websites
//
// "Local" used to mean trusted, and a browser breaks that assumption: any page
// open in any tab runs on this machine, so its requests arrive from 127.0.0.1
// like the dashboard's own. Nothing stopped such a page from posting to
// /api/settings to set the VLC path and then /api/play to run it. Two separate
// attacks, two separate defences.
//
// DNS rebinding. A hostile site points its own domain at 127.0.0.1 after the page
// loads, and from then on the browser treats this server as that site — reads
// included. The one thing it cannot fake is the Host header, which still names
// its domain. So a dotted hostname is refused unless it is an IP literal or a
// .local name. Bare names — localhost, a machine name — cannot be registered on
// the public internet, so they cannot be rebound, and they stay allowed.
function hostnameOf(header) {
  const h = String(header || '').trim().toLowerCase();
  if (!h) return '';
  if (h[0] === '[') { const end = h.indexOf(']'); return end > 0 ? h.slice(1, end) : ''; }
  const colon = h.lastIndexOf(':');
  return colon > -1 ? h.slice(0, colon) : h;
}

function trustedHost(req) {
  const name = hostnameOf(req.headers.host);
  if (!name) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true;   // the LAN address the QR hands out
  if (name.indexOf(':') !== -1) return true;                   // an IPv6 literal
  if (name.indexOf('.') === -1) return true;                   // localhost, a machine name
  if (/\.local$/.test(name)) return true;                     // mDNS, only resolvable at home
  return false;
}

// Cross-site request forgery. The page cannot read the reply, but it does not
// need to — the request alone does the damage. Three checks, any one of which
// would stop it, because browsers differ in which headers they send:
//
//   Sec-Fetch-Site   Modern browsers say outright where a request came from.
//                    Our own pages are always same-origin; "same-site" is
//                    refused too, since another app on localhost:3000 is
//                    exactly as foreign as one on the internet.
//   Origin           Must name this same host and port.
//   Content-Type     Must be application/json. A page may only send three
//                    content types without asking permission first, and JSON
//                    is not one of them — so the browser has to send a CORS
//                    preflight, which this server never approves.
//
// A request carrying neither Origin nor Sec-Fetch-Site did not come from a web
// page. Anything else on this machine able to send one already has the machine.
function crossSiteReason(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return 'it came from another site';

  if (req.headers.origin !== undefined) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch (e) { return 'its origin is unreadable'; }
    if (origin.host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
      return 'it came from another site';
    }
  }

  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!type.startsWith('application/json')) return 'it is not JSON';
  return null;
}

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function bearer(req, url) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return url.searchParams.get('t') || '';
}

function validToken(tok) {
  if (!tok) return false;
  const list = (state.remote && state.remote.tokens) || [];
  // Constant-time compare so a token cannot be guessed a byte at a time.
  const a = Buffer.from(tok);
  return list.some((t) => {
    const b = Buffer.from(t);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

// Pairing is the one thing an unpaired phone may call, so it is the one thing
// worth brute-forcing. Five wrong guesses buys a five minute wait.
const pairFails = new Map();
const PAIR_MAX = 5;
const PAIR_LOCK = 5 * 60 * 1000;

function pairBlocked(ip) {
  const f = pairFails.get(ip);
  if (!f) return false;
  if (Date.now() - f.at > PAIR_LOCK) { pairFails.delete(ip); return false; }
  return f.n >= PAIR_MAX;
}

function pairFailed(ip) {
  const f = pairFails.get(ip);
  if (f && Date.now() - f.at <= PAIR_LOCK) { f.n++; f.at = Date.now(); }
  else pairFails.set(ip, { n: 1, at: Date.now() });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const local = isLocal(req);

  try {
    // Ahead of the local/remote split on purpose: both halves need it, and the
    // hole this closes was precisely that local was taken to mean safe.
    if (!trustedHost(req)) {
      return json(res, 403, { error: 'Refused: that address is not this server.' });
    }

    // Asked by a copy of NAVFLIX that is starting up (see startServer), to tell
    // "another program has this port" from "NAVFLIX from this folder is already
    // here". A hash of the folder, not the folder itself.
    if (p === '/api/whoami') {
      return json(res, 200, { app: 'navflix', root: ROOT_TAG, instance: INSTANCE });
    }
    // An open window asks for this every few seconds, which is how the server
    // knows someone is still using it (see "stopping").
    if (p === '/api/state') markSeen();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const why = crossSiteReason(req);
      if (why) return json(res, 403, { error: 'Refused because ' + why + '.' });
    }

    if (!local) {
      if (!state.remote.enabled) return json(res, 403, { error: 'The remote is switched off.' });

      // The remote page and its assets load before there is a token to send.
      // The fonts too: a stylesheet request never carries the token, so even a
      // paired phone would be refused them and fall back to its own typeface.
      const isPublic = p === '/remote' || p === '/remote.html' ||
        p === '/manifest.webmanifest' || p.startsWith('/icon-') || p.startsWith('/favicon') ||
        p.startsWith('/fonts/');

      if (p === '/api/remote/pair' && req.method === 'POST') {
        const ip = req.socket.remoteAddress || '?';
        if (pairBlocked(ip)) return json(res, 429, { error: 'Too many attempts. Wait five minutes.' });
        const b = await readBody(req);
        if (String(b.pin || '').trim() !== state.remote.pin) {
          pairFailed(ip);
          return json(res, 401, { error: 'Wrong code.' });
        }
        pairFails.delete(ip);
        const tok = crypto.randomBytes(24).toString('hex');
        state.remote.tokens.push(tok);
        // Keep the list from growing without bound as phones re-pair.
        state.remote.tokens = state.remote.tokens.slice(-10);
        saveNow();
        return json(res, 200, { token: tok });
      }

      if (!isPublic) {
        if (!validToken(bearer(req, url))) return json(res, 401, { error: 'Pair this device first.' });
        if (p.startsWith('/api/') && !REMOTE_ALLOWED.has(p)) {
          return json(res, 403, { error: 'That is not available from the remote.' });
        }
      }
    }
    if (p === '/api/state') return json(res, 200, snapshot(local));

    // The pairing QR carries the address and the code together, so the phone
    // is one scan from paired. Local-only, deliberately: it contains the code,
    // and a device that already has it has no use for a picture of it.
    if (p === '/api/remote/qr') {
      if (!local) return json(res, 403, { error: 'Not available remotely.' });
      if (!state.remote.enabled || !state.remote.pin) {
        return json(res, 400, { error: 'The remote is off.' });
      }
      const addrs = lanAddresses();
      if (!addrs.length) return json(res, 400, { error: 'No network address.' });
      const pick = Math.min(addrs.length - 1, Math.max(0, Number(url.searchParams.get('a')) || 0));
      // The code rides in the fragment, which browsers never send to a server,
      // so it stays out of logs and proxies on the way.
      const target = 'http://' + addrs[pick] + ':' + PORT + '/remote#' + state.remote.pin;
      const svg = qr.toSvg(target, { scale: 4, quiet: 3, dark: '#0a0a0c', light: '#ffffff' });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }

    if (p === '/remote') {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'remote.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (p === '/api/browse') return json(res, 200, browse(url.searchParams.get('path') || ''));

    if (p === '/api/art') {
      return serveArt(res, findCollection(url.searchParams.get('c')), url.searchParams.get('rel') || '', url.searchParams.get('kind') || '');
    }

    if (p === '/api/collections/add' && req.method === 'POST') {
      const b = await readBody(req);
      // One folder, or a batch of them: the picker can tick several at once, which
      // is what you want the first time you point NAVFLIX at a shelf of shows.
      const batch = Array.isArray(b.paths) && b.paths.length > 0;
      const wanted = batch
        ? b.paths.map((x) => String(x || '').trim())
        : [String(b.path || '').trim()];

      let firstAdded = null;
      let added = 0;
      const skipped = [];

      for (const dir of wanted) {
        if (!dir || !fs.existsSync(dir)) { skipped.push({ name: path.basename(dir) || dir, why: 'gone' }); continue; }
        const existing = state.collections.find((c) => c.path === dir);
        if (existing) {
          if (!firstAdded) state.activeId = existing.id;
          skipped.push({ name: existing.name, why: 'already' });
          continue;
        }
        // Only when several were ticked. Adding one empty folder on purpose —
        // before copying files into it — has always been allowed and still is.
        // The scan costs nothing here: the snapshot below walks every collection
        // anyway, and scanLibrary caches what it just read.
        if (batch && wanted.length > 1 && !scanLibrary(dir).length) {
          skipped.push({ name: path.basename(dir), why: 'empty' });
          continue;
        }
        const c = blankCollection(dir, batch ? '' : String(b.name || '').trim());
        state.collections.push(c);
        added++;
        if (!firstAdded) { firstAdded = c.id; state.activeId = c.id; }
      }

      if (!added && !skipped.length) return json(res, 400, { error: 'That folder does not exist.' });
      if (!added && skipped.every((s) => s.why === 'gone')) {
        return json(res, 400, { error: 'That folder does not exist.' });
      }
      saveNow();
      wakeSweep();     // there is new work; do not sit out the rest of the rest
      return json(res, 200, Object.assign(snapshot(local), { added: added, skipped: skipped }));
    }

    if (p === '/api/collections/select' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      state.activeId = c.id;
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/collections/rename' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      const name = String(b.name || '').trim();
      if (!name) return json(res, 400, { error: 'Give it a name.' });
      c.name = name.slice(0, 60);
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/collections/repath' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      const dir = String(b.path || '').trim();
      if (!dir || !fs.existsSync(dir)) return json(res, 400, { error: 'That folder does not exist.' });
      c.path = dir;   // progress is keyed on relative paths, so it survives the move
      scanCache.clear();
      shapeCache.clear();
      artCache.clear();
      saveNow();
      wakeSweep();     // a folder that was unreachable may now have work in it
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/collections/tags' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      c.tags = cleanTags(b.tags);
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/collections/shape' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      const want = String(b.shape || 'auto');
      if (['auto', 'series', 'films'].indexOf(want) === -1) {
        return json(res, 400, { error: 'Not a shape.' });
      }
      c.shape = want;
      // Nearly everything downstream reads the shape: what a title is called,
      // whether artwork falls back to the show's, how subtitles are looked up.
      // All of it has to be worked out again.
      shapeCache.clear();
      artCache.clear();
      saveNow();
      wakeSweep();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/collections/remove' && req.method === 'POST') {
      const b = await readBody(req);
      const c = findCollection(b.id);
      if (!c) return json(res, 400, { error: 'Unknown collection.' });
      if (session && session.collectionId === c.id) stopSession();
      state.collections = state.collections.filter((x) => x.id !== c.id);
      if (state.activeId === c.id) {
        state.activeId = state.collections.length ? state.collections[0].id : '';
      }
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.episodeMinutes != null) {
        const c = target(b);
        c.episodeMinutes = Math.min(600, Math.max(5, Number(b.episodeMinutes) || 60));
      }
      if (b.fullMode != null) target(b).fullMode = !!b.fullMode;
      if (b.fullscreen != null) state.fullscreen = !!b.fullscreen;
      if (b.vlcPath != null) rememberVlc(String(b.vlcPath).trim());
      if (b.tmdbKey != null) state.tmdbKey = String(b.tmdbKey).trim();
      if (b.openOnStart != null) state.openOnStart = !!b.openOnStart;
      if (b.audioEven != null) {
        const want = String(b.audioEven);
        state.audioEven = ['gentle', 'strong'].indexOf(want) >= 0 ? want : 'off';
      }
      if (b.backgroundScan != null) { state.backgroundScan = !!b.backgroundScan; wakeSweep(); }
      if (b.backgroundFetch != null) { state.backgroundFetch = !!b.backgroundFetch; wakeSweep(); }
      if (b.remoteEnabled != null) {
        state.remote.enabled = !!b.remoteEnabled;
        // First time on, mint a code. Turning it off drops every paired phone,
        // so re-enabling it later cannot be silently walked back into.
        if (state.remote.enabled && !state.remote.pin) state.remote.pin = newPin();
        if (!state.remote.enabled) state.remote.tokens = [];
      }
      if (b.newRemotePin) { state.remote.pin = newPin(); state.remote.tokens = []; }
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/play' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const q = buildQueue(c);
      const idx = b.index != null ? Number(b.index) : currentIndex(q);
      if (idx == null || idx < 0) {
        return json(res, 400, { error: c.name + ' is complete. Nothing left to watch.' });
      }
      play(c, idx, b.extraSeconds);
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/search') {
      return json(res, 200, searchTitles(url.searchParams.get('q') || ''));
    }

    // Asked for when you open the film list, not folded into /api/state: three
    // hundred titles on every two-second poll would be paid for constantly by
    // everyone, to be looked at occasionally by one person.
    if (p === '/api/films') {
      return json(res, 200, { films: allFilms() });
    }

    if (p === '/api/details') {
      const c = state.collections.find((x) => x.id === url.searchParams.get('c')) || activeCollection();
      if (!c) return json(res, 404, { error: 'no collection' });
      return json(res, 200, detailsFor(c));
    }

    if (p === '/api/details/scan' && req.method === 'POST') {
      const body = await readBody(req);
      const c = state.collections.find((x) => x.id === body.id) || activeCollection();
      if (!c) return json(res, 404, { error: 'no collection' });
      if (detailJob && detailJob.running) return json(res, 409, { error: 'a scan is already running' });
      runDetailJob(c, !!body.force).catch((e) => {
        if (detailJob) { detailJob.running = false; detailJob.error = String(e.message || e); }
      });
      return json(res, 200, { ok: true });
    }

    if (p === '/api/details/cancel' && req.method === 'POST') {
      if (detailJob) detailJob.running = false;
      return json(res, 200, { ok: true });
    }

    if (p === '/api/art/fetch' && req.method === 'POST') {
      const b = await readBody(req);
      if (artRun && artRun.running) {
        return json(res, 409, { error: 'Artwork is already being fetched from the Artwork page.' });
      }
      if (artJob && artJob.running) return json(res, 400, { error: 'Already fetching posters.' });
      const c = target(b);
      if (!c.path || !fs.existsSync(c.path)) return json(res, 400, { error: 'That folder is not reachable.' });
      runArtJob(c, !!b.force).catch(() => { if (artJob) artJob.running = false; });
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/art/cancel' && req.method === 'POST') {
      if (artJob && artJob.running) { artJob.running = false; artJob.stopped = true; }
      return json(res, 200, snapshot(local));
    }

    // The Artwork page. Local only, like everything that goes to the network on
    // your behalf: none of these are in REMOTE_ALLOWED.
    if (p === '/api/artwork' && req.method === 'GET') {
      const out = artStatus();
      if (url.searchParams.get('list')) out.folders = state.collections.map(artSummary);
      return json(res, 200, out);
    }

    if (p === '/api/artwork/start' && req.method === 'POST') {
      const b = await readBody(req);
      if ((artRun && artRun.running) || (artJob && artJob.running)) {
        return json(res, 409, { error: 'Artwork is already being fetched. Stop it first, or let it finish.' });
      }
      const retry = b.retry === true;
      const ids = Array.isArray(b.ids)
        ? b.ids.map(String).filter((id) => findCollection(id))
        : artCandidates(retry);
      if (!ids.length) {
        return json(res, 400, {
          error: retry
            ? 'No folder is missing artwork.'
            : 'Nothing new to look for. Tick "try again" to retry titles that found nothing before.',
        });
      }
      runArtBatch(ids, retry);
      return json(res, 200, artStatus());
    }

    if (p === '/api/artwork/stop' && req.method === 'POST') {
      if (artRun && artRun.running) artRun.stopping = true;
      if (artJob && artJob.running) { artJob.running = false; artJob.stopped = true; }
      return json(res, 200, artStatus());
    }

    // Hands the token back. Doing this only on the phone would leave a working
    // credential on the server for anyone who had copied it.
    if (p === '/api/remote/unpair' && req.method === 'POST') {
      const tok = bearer(req, url);
      state.remote.tokens = (state.remote.tokens || []).filter((t) => t !== tok);
      saveNow();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/vlc/pause' && req.method === 'POST') {
      if (!session) return json(res, 400, { error: 'Nothing is playing.' });
      vlcCommand('pl_pause');
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/vlc/volume' && req.method === 'POST') {
      const b = await readBody(req);
      if (!session) return json(res, 400, { error: 'Nothing is playing.' });
      // Percentages here, VLC's 0-256 on the wire. Above 100% is VLC amplifying,
      // which it will do but which sounds bad, so this stops at 100.
      let val;
      if (b.percent != null) {
        val = Math.round((Math.max(0, Math.min(100, Number(b.percent) || 0)) / 100) * 256);
      } else {
        const now = session.volume == null ? 256 : session.volume;
        const step = Math.round(((Number(b.delta) || 0) / 100) * 256);
        val = Math.max(0, Math.min(256, now + step));
      }
      vlcCommand('volume', { val: String(val) });
      session.volume = val;
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/vlc/seek' && req.method === 'POST') {
      const b = await readBody(req);
      if (!session) return json(res, 400, { error: 'Nothing is playing.' });
      const d = Math.max(-600, Math.min(600, Number(b.delta) || 0));
      if (!d) return json(res, 400, { error: 'No seek amount given.' });
      vlcCommand('seek', { val: (d > 0 ? '+' : '') + d });
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/stop' && req.method === 'POST') {
      stopSession();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/subs/download' && req.method === 'POST') {
      const b = await readBody(req);
      if (subJob && subJob.running) return json(res, 400, { error: 'Already fetching subtitles.' });
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      runSubJob(c, item);
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/subs/delay' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      const r = rec(c, item.rel);
      const now = Number(r.subDelay) || 0;
      let next = b.reset ? 0 : now + (Number(b.deltaMs) || 0);
      next = Math.max(-60000, Math.min(60000, Math.round(next / 10) * 10));
      if (next === 0) delete r.subDelay; else r.subDelay = next;
      saveNow();
      const when = applyDelayLive(c, item.rel, next);
      return json(res, 200, Object.assign(snapshot(local), { applied: when }));
    }

    if (p === '/api/subs/next' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      const r = rec(c, item.rel);
      const pool = (r.extSub && r.extSub.pool) || [];
      if (pool.length < 2) return json(res, 400, { error: 'No other subtitles were found for this one.' });
      try {
        await fetchCandidate(c, item, (r.extSub.pick || 0) + 1);
      } catch (e) {
        return json(res, 400, { error: e.message || String(e) });
      }
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/subs/stretch' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      try {
        // 1 is "as it downloaded", which is just another state to select.
        stretchSubtitle(c, item, b.reset ? 1 : Number(b.target));
      } catch (e) {
        return json(res, 400, { error: e.message || String(e) });
      }
      const when = restartHere(c, item.rel);
      return json(res, 200, Object.assign(snapshot(local), { applied: when }));
    }

    if (p === '/api/audio' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      const r = rec(c, item.rel);
      if (b.choice === 'auto') delete r.audio;
      else {
        const want = Number(b.choice);
        if (!audioTracks(c, item.rel).some((t) => t.id === want)) {
          return json(res, 400, { error: 'That audio track is not in this file.' });
        }
        r.audio = want;
      }
      saveNow();
      const when = applyAudioLive(c, item.rel, b.choice === 'auto' ? 'auto' : Number(b.choice));
      return json(res, 200, Object.assign(snapshot(local), { applied: when }));
    }

    if (p === '/api/subs' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      const r = rec(c, item.rel);
      if (b.choice === 'auto') delete r.sub;
      else if (b.choice === 'off') r.sub = 'off';
      else {
        const raw = String(b.choice);
        const want = /^x\d+$/.test(raw) ? raw : Number(raw);
        // One file's tracks, not the whole shelf's.
        if (!subsFor(c, item.rel).tracks.some((t) => t.id === want)) {
          return json(res, 400, { error: 'That subtitle track is not available for this film.' });
        }
        r.sub = want;
      }
      saveNow();
      const when = applySubLive(c, item.rel, b.choice);
      return json(res, 200, Object.assign(snapshot(local), { applied: when }));
    }

    if (p === '/api/mark' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);

      // The whole folder at once, in both directions. Marking it all watched is
      // for a show you already saw before NAVFLIX ever met it; putting it all back
      // is what starting a rewatch means.
      //
      // Note what this deliberately does NOT touch. A progress record also holds
      // everything the background has learned about the file — its resolution and
      // tracks, its cast and crew, the subtitle offset you tuned by hand. Erase
      // this collection's progress throws all of that away and it has to be read
      // and fetched again. Watching something twice should not cost you that.
      if (b.all === true) {
        const done = b.done !== false;
        let n = 0;
        for (const m of buildQueue(c)) {
          const r = rec(c, m.rel);
          if (done) {
            r.done = true;
            if (r.duration) r.position = r.duration;
          } else {
            r.done = false;
            r.position = 0;
          }
          n++;
        }
        if (!n) return json(res, 400, { error: 'Nothing playable in this folder.' });
        saveNow();
        return json(res, 200, Object.assign(snapshot(local), { changed: n }));
      }

      // A whole season at once. Addressed by season number rather than by a list
      // of indexes, so it cannot act on a stale idea of what is in the folder.
      if (b.season != null) {
        const want = Number(b.season);
        const done = b.done !== false;
        let n = 0;
        for (const m of buildQueue(c)) {
          if (m.season !== want) continue;
          const r = rec(c, m.rel);
          if (done) {
            r.done = true;
            if (r.duration) r.position = r.duration;
          } else {
            // The inverse people expect is "put the season back as if unseen",
            // which means clearing the resume points too.
            r.done = false;
            r.position = 0;
          }
          n++;
        }
        if (!n) return json(res, 400, { error: 'No episodes in that season.' });
        saveNow();
        return json(res, 200, Object.assign(snapshot(local), { changed: n }));
      }

      const item = buildQueue(c)[Number(b.index)];
      if (!item) return json(res, 400, { error: 'Unknown episode.' });
      const r = rec(c, item.rel);
      if (b.done === true) {
        r.done = true;
        if (r.duration) r.position = r.duration;
      } else if (b.done === false) {
        r.done = false;
      }
      if (b.rewind === true) {
        r.position = 0;
        r.done = false;
      }
      // Clicking a part on the strip moves the resume point to that sitting.
      if (b.seekTo != null) {
        const to = Math.max(0, Math.floor(Number(b.seekTo) || 0));
        r.position = r.duration > 0 ? Math.min(to, Math.floor(r.duration)) : to;
        r.done = false;
      }
      saveNow();
      return json(res, 200, snapshot(local));
    }

    if (p === '/api/reset-day' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      c.day = { key: dayKey(), secondsWatched: 0 };
      saveNow();
      return json(res, 200, snapshot(local));
    }

    // Two calls on purpose. The first only looks and reports; nothing is removed
    // until you have seen the list and asked for it, because "tidy up" is the
    // sort of button people press without reading.
    // Local only, like every other endpoint that can rewrite the library — it
    // is not in REMOTE_ALLOWED, so a paired phone gets 403.
    if (p === '/api/export') {
      const body = JSON.stringify(exportState(), null, 2);
      const name = 'navflix-' + dayKey() + '.json';
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="' + name + '"',
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }

    if (p === '/api/import' && req.method === 'POST') {
      const b = await readBody(req);
      // Looking and applying are separate, so the dialog can say what the file
      // holds before anything is replaced.
      if (b.apply !== true) {
        const info = describeBackup(b.backup);
        if (!info) return json(res, 400, { error: 'That is not a NAVFLIX backup file.' });
        return json(res, 200, info);
      }
      let info;
      try { info = importState(b.backup); }
      catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, Object.assign(snapshot(local), { imported: info }));
    }

    // A job rather than a request that waits for its answer (see tidyLook). GET
    // says how it is going; POST starts a look, acts on a finished one, or stops.
    // Local only: not in REMOTE_ALLOWED, so a paired phone gets 403.
    if (p === '/api/cleanup' && req.method === 'GET') return json(res, 200, tidyStatus());
    if (p === '/api/cleanup' && req.method === 'POST') {
      const b = await readBody(req);
      const busy = !!(tidyJob && tidyJob.running);
      if (b.cancel === true) {
        if (busy) tidyJob.cancel = true;
        return json(res, 200, tidyStatus());
      }
      if (b.apply === true) {
        if (busy) return json(res, 409, { error: 'Still working. Wait for it to finish first.' });
        const prev = tidyJob;
        const usable = prev && prev.kind === 'look' && prev.plan && !prev.cancel && !prev.error &&
          Date.now() - prev.finishedAt < TIDY_FRESH;
        if (!usable) return json(res, 409, { error: 'That list is out of date. Look for leftovers again.' });
        tidyStart('apply', (j) => tidyApply(j, prev.plan));
        return json(res, 200, tidyStatus());
      }
      // Already looking, from this page or another: report that one, never start a second.
      if (!busy) tidyStart('look', tidyLook);
      return json(res, 200, tidyStatus());
    }

    // Sent by the desktop launcher once the app window has closed (see
    // "stopping"). Local only: not in REMOTE_ALLOWED, so a paired phone gets 403,
    // and like every POST it has to pass the cross-site checks above.
    //
    //   {}               stop, but let a film that is playing finish first
    //   { cancel: true } NAVFLIX was opened again while waiting: stay
    //   { force: true }  stop now, VLC included (the uninstaller)
    if (p === '/api/quit' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.cancel === true) {
        quitAfterPlayback = false;
        markSeen();
        return json(res, 200, { quitting: false });
      }
      if (b.force === true) {
        json(res, 200, { quitting: true, waitingForPlayback: false });
        if (session) { stopSession(); setTimeout(quitNow, 1500); } else setTimeout(quitNow, 250);
        return;
      }
      if (session) {
        quitAfterPlayback = true;
        return json(res, 200, { quitting: true, waitingForPlayback: true });
      }
      json(res, 200, { quitting: true, waitingForPlayback: false });
      setTimeout(quitNow, 250);
      return;
    }

    if (p === '/api/reset-all' && req.method === 'POST') {
      const b = await readBody(req);
      const c = target(b);
      c.progress = {};
      c.history = [];
      c.day = { key: dayKey(), secondsWatched: 0 };
      saveNow();
      return json(res, 200, snapshot(local));
    }

    const file = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const abs = path.join(PUBLIC_DIR, file);
    if (abs.indexOf(PUBLIC_DIR) !== 0 || !fs.existsSync(abs)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(abs);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // The pages are the app. Serving a stale one against a newer API is how
      // you get a screen full of blanks, so they are never cached. Icons and
      // the manifest barely change and are cheap to keep.
      'Cache-Control': ext === '.html' ? 'no-store' : 'max-age=3600',
    });
    return fs.createReadStream(abs).pipe(res);
  } catch (err) {
    return json(res, 400, { error: err.message || String(err) });
  }
});

function openBrowser(url) {
  let cmd, args;
  if (IS_WIN) { cmd = 'cmd'; args = ['/c', 'start', '', url]; }
  else if (IS_MAC) { cmd = 'open'; args = [url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try {
    const proc = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    proc.on('error', () => {});   // headless box, or no xdg-open: the URL above still works
    proc.unref();
  } catch (e) { /* ignore */ }
}

// Loopback only unless you have deliberately switched the remote on.
const HOST = state.remote.enabled ? '0.0.0.0' : '127.0.0.1';

// ---- finding a port
//
// The default used to be 8787, which is also where JBoss and WildFly put their
// debugger, so on a machine used for work the two kept colliding. 6280 is not the
// default of any server, debugger or media tool likely to be on the same machine.
// It can still be taken, so rather than refuse to start, NAVFLIX works up from it
// to the first port that is really free, and the foot of the app shows the
// address it ended up on.
//
// "Really free" takes more than a listen that succeeds. Windows lets one program
// hold 0.0.0.0:6280 while another holds 127.0.0.1:6280, and then quietly hands
// every local connection to the other one; and a browser may try "localhost" as
// ::1 first, which another program can own while NAVFLIX owns 127.0.0.1. So once
// listening, NAVFLIX calls itself on both loopback addresses, and keeps the port
// only if nobody else answers there.
//
// And the program holding the port may be NAVFLIX itself, from a second
// double-click. Two servers writing one state file would corrupt it, so if the
// port belongs to this same copy of NAVFLIX, this one opens a window onto that
// one and bows out.
const PORT_TRIES = 20;

// What is on a loopback port: 'nobody' (refused), 'answered' along with who it
// says it is, or 'silent' (it accepted, or hung, and said nothing useful).
function askPort(host, port) {
  return new Promise((resolve) => {
    const req = http.get({
      host: host, port: port, path: '/api/whoami', timeout: 1500, agent: false,
      headers: { Host: (host.indexOf(':') !== -1 ? '[' + host + ']' : host) + ':' + port },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
      res.on('end', () => {
        let who = null;
        try { who = JSON.parse(body); } catch (e) { /* not NAVFLIX */ }
        resolve({ status: 'answered', who: who });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 'silent', who: null }); });
    req.on('error', (e) => {
      const nobody = ['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EAFNOSUPPORT', 'EHOSTUNREACH'];
      resolve({ status: nobody.indexOf(e.code) !== -1 ? 'nobody' : 'silent', who: null });
    });
  });
}

function listenOn(port) {
  return new Promise((resolve) => {
    const failed = (e) => { server.removeListener('listening', ok); resolve(e.code || 'failed'); };
    const ok = () => { server.removeListener('error', failed); resolve('ok'); };
    server.once('error', failed);
    server.once('listening', ok);
    server.listen(port, HOST);
  });
}

const sameCopy = (r) => !!(r.who && r.who.app === 'navflix' && r.who.root === ROOT_TAG);

// -> { port } once listening somewhere nobody else answers, or { already: port }
// when this same copy of NAVFLIX is running there.
async function startServer() {
  const ports = [];
  for (let i = 0; i < PORT_TRIES && PORT_PREFERRED + i <= 65535; i++) ports.push(PORT_PREFERRED + i);
  ports.push(0);                                   // whatever the system has spare

  for (const port of ports) {
    const got = await listenOn(port);
    if (got !== 'ok') {
      // Taken, or reserved: Windows keeps whole port ranges for Hyper-V and
      // answers EACCES for them. Anything else is not about this port.
      if (got !== 'EADDRINUSE' && got !== 'EACCES') throw new Error('cannot listen (' + got + ')');
      if (port && sameCopy(await askPort('127.0.0.1', port))) return { already: port };
      continue;
    }

    const actual = server.address().port;
    const v4 = await askPort('127.0.0.1', actual);
    const v6 = await askPort('::1', actual);
    const mine = (r) => !!(r.who && r.who.instance === INSTANCE);
    // ::1 may simply not be in use, or not exist; only someone else answering
    // there is a problem, because a browser may go to them first.
    if (mine(v4) && !(v6.status === 'answered' && !mine(v6))) return { port: actual };

    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    if ((sameCopy(v4) && !mine(v4)) || (sameCopy(v6) && !mine(v6))) return { already: actual };
  }
  throw new Error('no free port');
}

startServer().then((r) => {
  if (r.already) {
    const there = 'http://localhost:' + r.already;
    console.log('');
    console.log('   NAVFLIX is already running from this folder, at ' + there);
    console.log('   Using that one rather than starting a second copy.');
    if (!process.env.NO_OPEN && state.openOnStart !== false) openBrowser(there);
    // A moment for the browser to be handed the address before this exits.
    setTimeout(() => process.exit(0), 1500);
    return;
  }

  PORT = r.port;
  noteRunning();
  const url = 'http://localhost:' + PORT;
  console.log('');
  console.log('   NAVFLIX ' + VERSION + ' is running');
  console.log('   ' + url);
  if (PORT !== PORT_PREFERRED) {
    console.log('   (' + PORT_PREFERRED + ' is in use by another program, so NAVFLIX took ' + PORT + '.)');
  }
  console.log('');
  console.log('   ' + state.collections.length + ' collection(s) tracked.');
  console.log('   Keep this window open while you watch. Close it to shut the app down.');
  if (state.remote.enabled) {
    console.log('');
    console.log('   Phone remote is ON. On a device on the same network, open:');
    const addrs = lanAddresses();
    if (addrs.length) addrs.forEach((a) => console.log('     http://' + a + ':' + PORT + '/remote'));
    else console.log('     (no network address found - is this machine online?)');
    console.log('   Pairing code: ' + state.remote.pin);
  }
  if (!findVlc()) {
    console.log('');
    console.log('   ! VLC was not found. Install it, or set the path under Settings.');
  }
  if (process.env.NO_OPEN || state.openOnStart === false) {
    console.log('');
    console.log('   Not opening a window (Settings \u2192 Open a window when NAVFLIX starts).');
  } else {
    openBrowser(url);
  }
}).catch((e) => {
  console.log('');
  console.log('   NAVFLIX could not start: ' + e.message + '.');
  console.log('   Tried every port from ' + PORT_PREFERRED + ' to ' + (PORT_PREFERRED + PORT_TRIES - 1) +
    ', and asked the system for any free one.');
  console.log('');
  process.exit(1);
});

process.on('SIGINT', () => {
  stopSession();
  saveNow();
  process.exit(0);
});

// ---------------------------------------------------------------- stopping
//
// Started from the desktop icon, NAVFLIX has no console window to close. The
// launcher (installer/launcher/NAVFLIX.cs) opens the app window, waits for it to
// be closed, and then asks the server to stop through /api/quit. Two rules:
//
//   A film that is still playing is not cut off. VLC is a window of its own and
//   outlives the app window, and stopping now would lose the position. So the
//   server waits for VLC to close, saves, and stops then.
//
//   Opening NAVFLIX again in the meantime calls that off.
//
// data/running.json says which port this run is on, so a second double-click
// finds it without scanning. The launcher does not trust it blindly: a file
// left by a crash is checked against /api/whoami first.

const RUNNING_FILE = path.join(DATA_DIR, 'running.json');
let quitAfterPlayback = false;

function noteRunning() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(RUNNING_FILE, JSON.stringify({
      port: PORT, pid: process.pid, instance: INSTANCE, url: 'http://localhost:' + PORT,
    }));
  } catch (e) { /* the launcher will simply start another one, which finds this */ }
}

function forgetRunning() {
  try {
    const cur = JSON.parse(fs.readFileSync(RUNNING_FILE, 'utf8'));
    if (cur && cur.instance === INSTANCE) fs.unlinkSync(RUNNING_FILE);
  } catch (e) { /* someone else's, or already gone */ }
}

function quitNow() {
  try { saveNow(); } catch (e) { /* stopping regardless */ }
  process.exit(0);
}

// Synchronous, so it runs however the process ends.
process.on('exit', forgetRunning);

// A safety net for when the launcher cannot tell that the window closed: there
// was no Edge or Chrome, so the address opened in an ordinary browser tab, or the
// launcher itself was ended. Nothing asking for the state for a while, nothing
// playing and nothing being fetched means nobody is using it. Only when started
// by the launcher; NAVFLIX.bat and start.sh keep running until you close them.
const IDLE_EXIT = Number(process.env.NAVFLIX_IDLE_EXIT_MS) || 10 * 60 * 1000;
const IDLE_CHECK = Math.min(30000, Math.max(250, Math.floor(IDLE_EXIT / 4)));
let lastSeen = Date.now();

function markSeen() {
  lastSeen = Date.now();
}

function anyJobRunning() {
  return [artRun, artJob, tidyJob, detailJob, subJob].some((j) => j && j.running);
}

if (process.env.NAVFLIX_LAUNCHER === '1') {
  let lastCheck = Date.now();
  setInterval(() => {
    const now = Date.now();
    // Woken from sleep: the timer is late by the length of the nap, and the
    // window has had no chance to ask for anything. Start counting again.
    if (now - lastCheck > IDLE_CHECK * 3) lastSeen = now;
    lastCheck = now;
    if (!session && !anyJobRunning() && now - lastSeen > IDLE_EXIT) {
      console.log('   Nothing has used NAVFLIX for a while, so it is stopping.');
      quitNow();
    }
  }, IDLE_CHECK);
}
