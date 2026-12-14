// Cue front end. Plain JS, no build step. Talks to the Rust core through Tauri.
(() => {
'use strict';
const T = window.__TAURI__;
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args) : Promise.reject(new Error('Not running inside the app'));
const fileUrl = p => T ? T.core.convertFileSrc(p) : p;
const $ = id => document.getElementById(id);
// The same app runs on Linux; only paths, media loading and a few words differ there.
const LINUX = /Linux/.test(navigator.userAgent);
const SEP = LINUX ? '/' : '\\';
const osText = t => LINUX ? t.replace(/Explorer/g, 'the file manager').replace(/the Recycle Bin/g, 'the trash').replace(/Recycle Bin/g, 'trash').replace(/Cue\.exe/g, 'Cue').replace(/Start menu/g, 'App menu') : t;
const app = $('app');

// Formats the WebView (Chromium) plays itself; other audio is decoded to a WAV preview by the Rust core.
const NATIVE = new Set(['wav', 'wave', 'bwf', 'mp3', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'mp4', 'aac', 'webm']);
const IMG_PREVIEW = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'ico']);
const VID_PREVIEW = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv']);
// The switch above the tree picks one of these; Discovery and Archived are always listed below it.
const MODES = { sfx: 'SFX', vfx: 'VFX', music: 'Music' };
const SECTIONS = ['SFX', 'VFX', 'Music', 'Discovery', 'Archived'];
const DEFAULTS = { theme: 'light', hover: true, loop: false, tree: 'auto', cell: 188, delay: 120, vol: 0.8, closed: {}, favs: {}, mode: 'sfx', aiIndex: true, last: {}, favFirst: true };
const GROUPS = [
  ['tree', 'FOLDER TREE', [['auto', 'Auto'], ['show', 'Show'], ['hide', 'Hide']]],
  ['delay', 'HOVER DELAY', [[0, '0 ms'], [120, '120 ms'], [250, '250 ms']]],
  ['favFirst', 'FAVOURITES FIRST', [[true, 'On'], [false, 'Off']]],
  ['aiIndex', 'INDEX FILES FOR AI', [[true, 'On'], [false, 'Off']]],
];
const TIPS = {
  hover: ['Autoplay on Hover', () => S.set.hover ? 'ON' : 'OFF', 'Sounds and videos start as soon as the mouse is over them (videos muted). Turn off to play only on click.'],
  loop: ['Repeat', () => S.set.loop ? 'ON' : 'OFF', 'A playing sound or video starts again from the top until you stop it.'],
  theme: ['Light or dark', () => S.set.theme === 'dark' ? 'DARK' : 'LIGHT', 'Switch the whole app between light and dark mode.'],
  layout: ['Layout and library', () => '', 'Grid size, folder tree, hover delay, volume, the library folder, linked folders and index files.'],
  sfx: ['SFX', () => S.set.mode === 'sfx' ? 'ON' : '', 'Sound effects.'],
  vfx: ['VFX', () => S.set.mode === 'vfx' ? 'ON' : '', 'Images and videos: overlays, textures, stock clips, graphics.'],
  music: ['Music', () => S.set.mode === 'music' ? 'ON' : '', 'Songs and music beds.'],
  playall: ['Play all', () => S.playAll ? 'ON' : 'OFF', 'Plays everything in this list, one after another. Drag the playing row onto a folder (or press M) and the next one starts.'],
  cell: ['Grid size', () => S.set.cell + ' PX', 'Smaller squares fit more on screen. Ctrl + mouse wheel over the grid does the same.'],
  openhere: [osText('Open in Explorer'), () => '', osText('Show this folder in Explorer.')],
};

const S = {
  set: { ...DEFAULTS }, bases: [], library: '', dirs: [], items: [], list: [], folder: 'SFX', query: '',
  selected: null, playing: null, byHover: false, hovered: null, gen: 0, playAll: false,
  analysed: 0, pending: 0, scanning: false, tier: 'wide', cols: 1, cellH: 188, cellW: 188, listView: false,
  dragPaths: null, dropOwn: false,
};

// ---------- helpers ----------
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = s => { const t = Math.round(Math.max(0, s || 0) * 100), m = Math.floor(t / 6000), r = Math.floor(t / 100) % 60, cs = t % 100; return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0') + '.' + String(cs).padStart(2, '0'); };
const short = s => s == null ? '--' : s < 60 ? s.toFixed(s < 10 ? 2 : 1) + ' s' : Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');
const sectionOf = k => (k || '').split('/')[0];
const inKey = (folder, k) => folder === k || folder.startsWith(k + '/');
const isDisc = k => inKey(k || '', 'Discovery');
const modeSection = () => MODES[S.set.mode] || 'SFX';
const FAV = 'Favorites';
const isFav = it => !!S.set.favs[it.path];
// The title shown everywhere: the one given in Cue, or the file name.
const titleOf = it => it.title || it.name;
const searching = () => S.query.trim().length > 0;
const keyLabel = k => k.split('/').join(' / ');
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const fmt = it => {
  const parts = [it.ext.toUpperCase()];
  const w = it.w || it._w, h = it.h || it._h;
  if (w) parts.push(w + '×' + h);
  if (it.sr) parts.push((it.sr / 1000).toFixed(it.sr % 1000 ? 1 : 0) + 'K');
  if (it.ch) parts.push(it.ch === 1 ? 'MONO' : it.ch === 2 ? 'ST' : it.ch + 'CH');
  return parts.join(' ');
};
function wavePath(peaks) {
  if (!peaks || !peaks.length) return 'M0 20H' + 120;
  let d = '';
  for (let i = 0; i < peaks.length; i++) { const y = Math.max(0.5, peaks[i] / 255 * 18.4); d += 'M' + (i + 0.5) + ' ' + (20 - y).toFixed(1) + 'V' + (20 + y).toFixed(1); }
  return d;
}
let saveT = 0;
function saveSettings() { clearTimeout(saveT); saveT = setTimeout(() => invoke('set_settings', { settings: S.set }).catch(() => {}), 300); }
// Tree key ("SFX/Whooshes", "VFX/<linked folder>/Sub") to a real folder path: the longest base key that fits.
function folderPath(key) {
  if (!key) return null;
  let best = null;
  for (const b of S.bases) if (inKey(key, b.key) && (!best || b.key.length > best.key.length)) best = b;
  if (!best) return null;
  const rest = key.slice(best.key.length).split('/').filter(Boolean);
  return rest.length ? best.path.replace(/[\\/]+$/, '') + SEP + rest.join(SEP) : best.path;
}

// ---------- media addresses ----------
// WebKit on Linux hands sound and video to GStreamer, which can't read the app's own file addresses.
// There the file is read first and played from memory; the most recent ones are kept.
const BLOBS = new Map(), BLOB_MAX = 400e6;
async function mediaUrl(path, stamp) {
  if (!LINUX) return fileUrl(path);
  const key = path + '|' + (stamp || '');
  let b = BLOBS.get(key);
  if (b) { BLOBS.delete(key); BLOBS.set(key, b); return b.url; }
  const r = await fetch(fileUrl(path));
  if (!r.ok) throw new Error('cannot read the file');
  const data = await r.blob();
  b = { url: URL.createObjectURL(data), size: data.size };
  BLOBS.set(key, b);
  let sum = 0; for (const x of BLOBS.values()) sum += x.size;
  for (const [k, x] of BLOBS) {
    if (sum <= BLOB_MAX) break;
    if (k === key || document.querySelector(`video[src^="${x.url}"]`)) continue;
    URL.revokeObjectURL(x.url); BLOBS.delete(k); sum -= x.size;
  }
  return b.url;
}

// WebKit's own player can freeze on Linux: it says it plays, but its position stands still, and loading
// another file into it doesn't help. A new one does. `renew` puts one in its place and resolves once it
// plays. Only videos still need this.
function thaw(m, renew, live, left = 3) {
  const at = m.currentTime;
  setTimeout(async () => {
    if (!live(m) || m.paused || m.ended) return;
    if (m.currentTime !== at) { thaw(m, renew, live); return; }
    if (!left) return;
    try { thaw(await renew(m), renew, live, left - 1); } catch (e) { /* stopped meanwhile */ }
  }, 700 * (4 - left)); // patient: a sleeping sound device needs a moment too
}
// The Linux sound system remembers "muted" from a silent video and starts the next sound that way. Undo
// that, but only as a sound starts: later on it's the user, muting Cue in the system's mixer.
function unmute(m, live = () => true) {
  const f = () => { if (m.muted && live()) m.muted = false; };
  f(); m.addEventListener('volumechange', f);
  setTimeout(() => m.removeEventListener('volumechange', f), 1000);
}
const drain = m => { m.pause(); m.removeAttribute('src'); m.load(); };
// Sounds don't use WebKit's player on Linux at all: the Rust side plays them (player.rs). This stands
// in for the parts of an <audio> element that Cue uses. `n` is 0 for the grid and 1 for the editor.
function soundPlayer(n) {
  let run = Date.now(), src = '', at = 0, since = 0, dur = NaN, on = false, vol = 1, loop = false, moved = false;
  const heard = { play: [], pause: [], ended: [] }, tell = k => heard[k].forEach(f => f());
  const here = () => { const t = on && since ? at + (performance.now() - since) / 1000 : at; return dur > 0 ? Math.min(t, dur) : t; };
  const stopped = () => Object.assign(new Error('stopped'), { name: 'AbortError' });
  const el = {
    preload: 'auto', muted: false,
    get src() { return src; },
    set src(v) { el.pause(); src = v || ''; at = 0; dur = NaN; },
    get paused() { return !on; },
    get duration() { return dur; },
    get volume() { return vol; },
    set volume(v) { vol = v; invoke('sound_set', { player: n, volume: vol, looped: loop }).catch(() => {}); },
    get loop() { return loop; },
    set loop(v) { loop = !!v; invoke('sound_set', { player: n, volume: vol, looped: loop }).catch(() => {}); },
    get currentTime() { return here(); },
    set currentTime(v) {
      at = Math.max(0, v || 0); since = 0;
      // while it plays: jump, unless play() follows right away and does it
      if (on) { moved = true; queueMicrotask(() => { if (moved && on) el.play().catch(() => {}); }); }
    },
    async play() {
      const mine = ++run, from = here(), was = on;
      moved = false; on = true; since = 0; at = from;
      if (!was) tell('play');
      let r;
      try { r = await invoke('sound_play', { player: n, path: src, at: from, volume: vol, looped: loop, run: mine }); }
      catch (e) {
        if (mine !== run) throw stopped();
        on = false; tell('pause');
        throw Object.assign(new Error(String(e)), { name: 'NotSupportedError' });
      }
      if (mine !== run) throw stopped();
      at = r.pos; since = performance.now(); if (r.dur) dur = r.dur;
    },
    pause() {
      if (!on) return;
      at = here(); on = false; since = 0;
      invoke('sound_pause', { player: n, run: ++run, unload: false }).catch(() => {});
      tell('pause');
    },
    removeAttribute() { el.src = ''; },
    load() { invoke('sound_pause', { player: n, run: ++run, unload: true }).catch(() => {}); },
    addEventListener(k, f) { (heard[k] = heard[k] || []).push(f); },
  };
  if (T) T.event.listen('sound', ({ payload: p }) => {
    if (p.player !== n || p.run !== run || !on) return;
    if (p.what === 'pos') { at = p.pos; since = performance.now(); return; }
    on = false; since = 0; at = p.what === 'ended' ? 0 : p.pos;
    tell('pause'); if (p.what === 'ended') tell('ended');
  });
  return el;
}
const newPlayer = n => LINUX ? soundPlayer(n) : new Audio();

// ---------- playback (audio element for sounds, the cell's own <video> for videos) ----------
const A = newPlayer(0);
A.preload = 'auto';
let media = A, raf = 0, hoverT = 0, imgT = 0;
function itemOf(id) { return S.items[id]; }
function halt() {
  A.pause(); cancelAnimationFrame(raf); clearTimeout(imgT);
  if (media !== A) { media.pause(); media.muted = true; try { media.currentTime = 0.1; } catch (e) {} }
  media = A;
}
async function play(id, from = 0, byHover = false) {
  const it = itemOf(id); if (!it) return;
  if (byHover && (S.playing === id || it.kind === 'image')) return;
  if (it.kind === 'image') {
    halt(); S.selected = id; S.playing = S.playAll ? id : null; markCells(); footer();
    if (S.playAll) imgT = setTimeout(() => { if (S.playing === id) next(); }, 2500);
    return;
  }
  if (it.kind === 'video') {
    const el = cellEls.get(id), v = el && el._vid;
    halt();
    if (!v || el.classList.contains('nopv')) { S.playing = null; S.selected = id; markCells(); status("Can't preview " + it.name + ' here: drag it into your editor to see it', true); if (S.playAll) imgT = setTimeout(next, 600); return; }
    S.selected = id; S.playing = id; S.byHover = byHover; media = v;
    v.muted = byHover; v.volume = S.set.vol; v.loop = S.set.loop;
    try { v.currentTime = from || 0; } catch (e) {}
    markCells();
    if (LINUX && !byHover) unmute(v, () => media === v && !S.byHover);
    try { await v.play(); } catch (e) { if (e && e.name === 'AbortError') return; status("Can't play " + it.name, true); S.playing = null; markCells(); return; }
    if (LINUX) thaw(v, old => renewVideo(el, it, old, byHover), m => S.playing === id && media === m);
    cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); footer();
    return;
  }
  let src = it._preview ? fileUrl(it._preview) : (NATIVE.has(it.ext) ? fileUrl(it.path) : null);
  if (media !== A) halt();
  S.selected = id; S.playing = id; S.byHover = byHover;
  markCells();
  try {
    if (!src) throw new Error('needs preview');
    if (LINUX) src = it._preview || it.path;
    if (A.src !== src) A.src = src;
    A.loop = S.set.loop; A.volume = S.set.vol;
    if (from) A.currentTime = from;
    else if (A.currentTime) A.currentTime = 0;
    await A.play();
  } catch (e) {
    if (S.playing !== id) return;
    if (!it._preview && !it._previewFailed) {
      status('Preparing a preview of ' + it.name + '…');
      try { it._preview = await invoke('preview_wav', { path: it.path }); } catch (err) { it._previewFailed = String(err); }
      if (S.playing === id && it._preview) return play(id, from, byHover);
    }
    if (e && e.name === 'AbortError') return;
    status("Can't play " + it.name + (it._previewFailed ? ': ' + it._previewFailed : ''), true);
    S.playing = null; markCells(); return;
  }
  cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
  footer();
}
function stop() { halt(); S.playing = null; S.byHover = false; S.playAll = false; markCells(); tools(); footer(); }
function next() {
  const i = S.list.indexOf(S.playing != null ? S.playing : S.selected);
  if (i < 0 || i + 1 >= S.list.length) { stop(); status('Played to the end of the list'); return; }
  scrollTo(i + 1); renderGrid(false); play(S.list[i + 1]);
}
function ended() { if (S.playAll) next(); else stop(); }
A.addEventListener('ended', () => { if (!A.loop) ended(); });
function tick() {
  const id = S.playing; if (id == null) return;
  const it = itemOf(id), el = cellEls.get(id), m = media;
  const dur = it.dur || it._dur || m.duration || 0, pos = dur ? Math.min(1, m.currentTime / dur) : 0;
  if (el) {
    if (el._clip) el._clip.setAttribute('width', (pos * 120).toFixed(2));
    if (el._head) el._head.style.left = (pos * 100).toFixed(2) + '%';
    if (el._prog) el._prog.style.width = (pos * 100).toFixed(2) + '%';
    el._t.textContent = clock(m.currentTime); el._tot.textContent = '/ ' + clock(dur);
  }
  raf = requestAnimationFrame(tick);
}

// ---------- data ----------
function folderKeys(folder) { const parts = folder.split('/'); const out = []; for (let k = 1; k <= parts.length; k++) out.push(parts.slice(0, k).join('/')); return out; }
function computeList() {
  const f = S.folder, q = S.query.trim().toLowerCase().split(/\s+/).filter(Boolean), sec = modeSection();
  S.list = S.items.filter(it => {
    if (q.length) { // search looks through every section, not only the open folder
      const hay = it._hay || (it._hay = (titleOf(it) + ' ' + it.name + ' ' + it.folder + ' ' + it.ext + ' ' + (it.comment || '')).toLowerCase());
      return q.every(t => hay.includes(t));
    }
    if (f === FAV) return it.section === sec && isFav(it);
    return inKey(it.folder, f);
  }).map(it => it.id);
  if (S.set.favFirst && f !== FAV) { const a = S.list.filter(id => isFav(S.items[id])); if (a.length) S.list = a.concat(S.list.filter(id => !isFav(S.items[id]))); }
}
// soft: a live refresh after files changed on disk. Keeps a playing sound playing and the
// selection selected, and redraws nothing when the folders hold exactly what they did.
const scanSig = res => res.dirs.join('|') + '#' + res.items.map(i => i.path + '|' + i.size + '|' + i.mtime + '|' + (i.title || '') + '|' + (i.comment || '')).join('\n');
async function rescan(keep, soft) {
  S.scanning = true; if (!soft) status('Reading folders…');
  const y = $('tray').scrollTop;
  const cur = id => id != null && S.items[id] ? S.items[id].path : null;
  const playPath = soft && media === A ? cur(S.playing) : null, selPath = soft ? cur(S.selected) : null;
  try {
    const [res, gen] = await invoke('scan');
    const sig = scanSig(res);
    if (soft && sig === S.sig) { // same files: only the analysis run is new
      S.gen = gen; S.pending = res.pending; S.analysed = 0; S.scanning = false;
      if (!S.pending) footer();
      return;
    }
    S.sig = sig;
    if (!playPath) { halt(); S.playing = null; S.byHover = false; }
    S.gen = gen; S.items = res.items; S.bases = res.bases; S.library = res.library; S.dirs = res.dirs; S.pending = res.pending; S.analysed = 0; S.scanning = false;
    const order = k => SECTIONS.indexOf(sectionOf(k));
    S.items.sort((a, b) => (order(a.folder) - order(b.folder)) || a.folder.localeCompare(b.folder, undefined, { numeric: true }) || titleOf(a).localeCompare(titleOf(b), undefined, { numeric: true }));
    S.items.forEach((it, i) => { it._sid = it.id; it.id = i; });
    S.byScanId = new Map(S.items.map(it => [it._sid, it.id]));
    if (S.folder !== FAV && !S.dirs.includes(S.folder)) S.folder = modeSection();
    S.selected = null;
    if (soft) {
      const byPath = new Map(S.items.map(it => [it.path, it.id]));
      if (playPath) { const id = byPath.get(playPath); if (id != null) S.playing = id; else { halt(); S.playing = null; S.byHover = false; } }
      if (selPath && byPath.has(selPath)) S.selected = byPath.get(selPath);
    }
    clearCells(); renderAll();
    if (keep) { $('tray').scrollTop = y; renderGrid(false); }
    if (!S.pending) queueIndex();
  } catch (e) { S.scanning = false; status('Scan failed: ' + e, true); }
}
// Files or folders changed outside Cue (Explorer, downloads, other apps): read the folders again.
let liveT = 0;
function liveRescan() {
  clearTimeout(liveT);
  liveT = setTimeout(async () => {
    if (S.scanning || S.dragPaths || !$('setup').hidden) { liveRescan(); return; }
    await rescan(true, true);
  }, 150);
}
function onAnalysis(p) {
  if (p.gen !== S.gen) return;
  S.analysed = p.done;
  for (const a of p.batch) {
    const id = S.byScanId && S.byScanId.get(a.id); if (id == null) continue;
    const it = S.items[id]; Object.assign(it, { dur: a.dur, sr: a.sr, ch: a.ch, peaks: a.peaks, err: a.err, loud: a.loud, peak_db: a.peak_db, w: a.w, h: a.h });
    const el = cellEls.get(id); if (el) fillCell(el, it);
  }
  if (p.done >= p.total) { S.pending = 0; queueIndex(); }
  footer();
}
let ixT = 0;
function queueIndex() {
  if (!S.set.aiIndex || !T) return;
  clearTimeout(ixT);
  ixT = setTimeout(() => invoke('write_index').then(n => { $('index-note').dataset.last = 'Index files updated in ' + plural(n, 'folder', 'folders') + ' at ' + new Date().toLocaleTimeString(); if (!$('dlg-wrap').hidden) renderDlg(); }).catch(e => status('Index files: ' + e, true)), 1500);
}

// ---------- moving, recycling ----------
function setFav(paths, on) {
  const f = { ...S.set.favs };
  for (const p of paths) { if (on) f[p] = 1; else delete f[p]; }
  S.set.favs = f; saveSettings(); queueIndex();
  computeList(); renderTree(); crumb(); renderGrid(false);
  for (const [id, el] of cellEls) el.querySelector('.star').classList.toggle('on', isFav(S.items[id]));
}
async function moveTo(paths, key) {
  if (key === FAV) { setFav(paths, true); status(paths.length === 1 ? 'Added to Favorites' : `Added ${paths.length} to Favorites`); return; }
  const dest = folderPath(key); if (!dest || !paths.length) return;
  const playingPath = S.playing != null ? itemOf(S.playing).path : null;
  const cont = S.playAll && paths.includes(playingPath);
  const idx = S.list.indexOf(S.playing != null ? S.playing : S.selected);
  if (paths.includes(playingPath)) { halt(); A.removeAttribute('src'); A.load(); }
  try {
    const r = await invoke('move_items', { paths, dest });
    status(r.errors.length ? 'Could not move: ' + r.errors[0] : `Moved ${r.done} to ${keyLabel(key)}`, !!r.errors.length);
  } catch (e) { status('Move failed: ' + e, true); return; }
  await afterChange(cont, idx);
}
async function recycle(paths) {
  if (!paths.length) return;
  const playingPath = S.playing != null ? itemOf(S.playing).path : null;
  const cont = S.playAll && paths.includes(playingPath);
  const idx = S.list.indexOf(S.playing != null ? S.playing : S.selected);
  if (paths.includes(playingPath)) { halt(); A.removeAttribute('src'); A.load(); }
  try { const r = await invoke('recycle_items', { paths }); status(osText(`Moved ${r.done} to the Recycle Bin`)); } catch (e) { status('Could not remove: ' + e, true); return; }
  await afterChange(cont, idx);
}
async function afterChange(cont, idx) {
  const all = S.playAll;
  await rescan(true);
  if (idx >= 0 && S.list.length) {
    const id = S.list[Math.min(idx, S.list.length - 1)];
    S.selected = id; markCells();
    if (cont && all) { S.playAll = true; tools(); scrollTo(S.list.indexOf(id)); renderGrid(false); play(id); }
  }
}

// ---------- layout ----------
function applyLayout() {
  const w = app.clientWidth;
  const tier = w >= 1100 ? 'wide' : w >= 760 ? 'medium' : w >= 480 ? 'narrow' : 'strip';
  S.tier = tier;
  const tree = S.set.tree === 'auto' ? (tier === 'wide' || tier === 'medium') : S.set.tree === 'show';
  S.listView = isDisc(S.folder);
  document.body.className = ['tier-' + tier, tree ? 'tree-on' : 'tree-off', 'mode-' + S.set.mode, S.listView ? 'view-list' : 'view-grid', S.maxed ? 'maxed' : ''].join(' ');
  document.documentElement.dataset.theme = S.set.theme;
}

// ---------- tree ----------
const CHEV = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';
const ICON = {
  Discovery: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5l1 3h6l1-3h5"/></svg>',
  Archived: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9M10 13h4"/></svg>',
};
const LINK = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>';
function counts() {
  const n = new Map();
  for (const it of S.items) for (const k of folderKeys(it.folder)) n.set(k, (n.get(k) || 0) + 1);
  return n;
}
const STAR_ROW = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.8l6.1-.9z"/></svg>';
function renderTree() {
  const n = counts(), all = new Set([...S.dirs, ...SECTIONS]), sec = modeSection();
  const nFav = S.items.filter(it => it.section === sec && isFav(it)).length;
  const sorted = s => [...all].filter(k => sectionOf(k) === s).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const disc = sorted('Discovery'), main = sorted(sec), arch = sorted('Archived');
  const keys = [...disc, FAV, ...main, ...arch];
  const hasKids = new Set(keys.filter(k => k.includes('/')).map(k => k.slice(0, k.lastIndexOf('/'))));
  const hidden = k => { const p = k.split('/'); for (let i = 1; i < p.length; i++) if (S.set.closed[p.slice(0, i).join('/')]) return true; return false; };
  const links = new Map(S.bases.filter(b => b.link).map(b => [b.key, b]));
  const rows = list => list.filter(k => !hidden(k)).map(k => {
    if (k === FAV) return row(FAV, 'FAVORITES', nFav, 1, false, ' top fav gap-after', null);
    const depth = k.split('/').length, top = depth === 1;
    const label = top ? k.toUpperCase() : k.slice(k.lastIndexOf('/') + 1);
    const lb = links.get(k);
    return row(k, label, n.get(k) || 0, depth, hasKids.has(k), (top ? ' top' : '') + (k === 'Discovery' ? ' disc' : '') + (lb && lb.missing ? ' missing' : ''), lb);
  }).join('');
  $('tree-rows').innerHTML = rows([...disc, FAV, ...main]);
  $('tree-foot').innerHTML = rows(arch);
  function row(key, label, cnt, depth, kids, extra, lb) {
    const on = S.folder === key, open = !S.set.closed[key];
    let rails = '';
    for (let d = 1; d < depth; d++) rails += `<span class="rail" style="left:${6 + (d - 1) * 16 + 9}px"></span>`;
    const lead = kids ? `<button class="chev" data-toggle="${esc(key)}" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(label)}">${CHEV}</button>`
      : key === FAV ? `<span class="dotcell">${STAR_ROW}</span>` : ICON[key] ? `<span class="dotcell">${ICON[key]}</span>` : '<span class="dotcell"><i class="led"></i></span>';
    const title = key === FAV ? 'Favourites in ' + sec : lb ? (lb.missing ? 'Linked folder not found: ' : 'Linked folder: ') + lb.path : folderPath(key) || '';
    return `<div class="trow${on && !searching() ? ' on' : ''}${extra}" style="padding-left:${6 + Math.max(0, depth - 1) * 16}px">${rails}${lead}<button class="pick" data-folder="${esc(key)}" aria-current="${on}" title="${esc(title)}"><span class="lbl">${esc(label)}</span>${lb ? `<span class="lnk">${LINK}</span>` : ''}<span class="chipn${key === 'Discovery' && cnt ? ' has' : ''}">${cnt}</span></button></div>`;
  }
  $('picker').innerHTML = keys.map(k => `<option value="${esc(k)}"${k === S.folder ? ' selected' : ''}>${'   '.repeat(k.split('/').length - 1)}${esc(k === FAV ? 'Favorites' : k.includes('/') ? k.split('/').pop() : k)}</option>`).join('');
  $('picker').value = S.folder;
  for (const b of document.querySelectorAll('.modes [data-mode]')) b.setAttribute('aria-pressed', b.dataset.mode === S.set.mode);
}
for (const box of [$('tree-rows'), $('tree-foot')]) box.addEventListener('click', e => {
  const t = e.target.closest('[data-toggle]');
  if (t) { e.stopPropagation(); const k = t.dataset.toggle; S.set.closed = { ...S.set.closed, [k]: !S.set.closed[k] }; saveSettings(); renderTree(); return; }
  const p = e.target.closest('[data-folder]');
  if (p) { if (searching()) { $('q').value = ''; S.query = ''; } setFolder(p.dataset.folder); }
});
$('picker').addEventListener('change', e => setFolder(e.target.value));
function setFolder(f) {
  const wasList = S.listView;
  S.folder = f; computeList(); renderTree(); $('tray').scrollTop = 0;
  const sec = sectionOf(f);
  if (MODES[S.set.mode] === sec) { S.set.last = { ...S.set.last, [S.set.mode]: f }; saveSettings(); }
  if (isDisc(f) !== wasList) { if (S.playing != null) stop(); }
  applyLayout(); renderGrid(true); crumb(); tools(); footer();
}
function setMode(m) {
  if (S.set.mode === m) { if (S.folder !== MODES[m] && S.folder !== FAV) setFolder(MODES[m]); return; }
  stop(); S.set.mode = m; saveSettings();
  if (S.folder === FAV) { setFolder(FAV); return; } // Favorites follows the switch
  const last = S.set.last[m];
  setFolder(last && S.dirs.includes(last) ? last : MODES[m]);
}
for (const seg of document.querySelectorAll('.modes')) seg.addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });

// ---------- grid: square cells cut by lines; only visible cells are in the DOM ----------
const cellEls = new Map();
const STAR = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.8l6.1-.9z"/></svg>';
const PLAY = '<svg class="i-play" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg><svg class="i-pause" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1"/><rect x="14" y="4" width="5" height="16" rx="1"/></svg>';
const MOVE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M10 13h6M13 10l3 3-3 3"/></svg>';
const CMT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>';
const BIN = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
function makeCell(id) {
  const it = S.items[id], kind = it.kind;
  const el = document.createElement('div');
  el.className = 'cell k-' + kind; el.dataset.id = id;
  const body = kind === 'audio'
    ? `<span class="wave"><svg viewBox="0 0 120 40" preserveAspectRatio="none" aria-hidden="true"><defs><clipPath id="c${id}"><rect x="0" y="0" width="0" height="40"/></clipPath></defs><path class="rest"/><path class="played" clip-path="url(#c${id})"/></svg><span class="head"></span></span>`
    : `<span class="thumb"><span class="prog"><i></i></span></span>`;
  el.innerHTML = `<div class="in"><div class="c-top"><span class="name"></span><span class="file"></span><span class="path"></span><span class="cmt"></span></div>`
    + `<button class="screen" tabindex="-1">${body}<span class="msg"></span><span class="fmt"></span></button>`
    + `<div class="c-bot"><span class="time"><span class="t">00:00.00</span><span class="tot"></span></span><button class="ck mv" aria-label="Move to folder" title="Move to folder (M)">${MOVE}</button><button class="ck bin" aria-label="${osText('Move to Recycle Bin')}" title="${osText('Move to Recycle Bin (Delete)')}">${BIN}</button><button class="ck cm" aria-label="Comment" title="Comment (C)">${CMT}</button><button class="ck star" aria-label="Favourite" title="Favourite">${STAR}</button><button class="ck pkey" aria-label="Play">${PLAY}</button></div></div>`;
  el._clip = el.querySelector('rect'); el._head = el.querySelector('.head'); el._prog = el.querySelector('.prog i');
  el._t = el.querySelector('.t'); el._tot = el.querySelector('.tot');
  if (kind !== 'audio') attachMedia(el, it);
  fillCell(el, it);
  return el;
}
// a new <video> in the tile for a frozen one (see thaw)
async function renewVideo(el, it, old, byHover) {
  old.remove(); attachMedia(el, it); drain(old);
  const v = media = el._vid;
  v.preload = 'auto'; v.volume = S.set.vol; v.loop = S.set.loop;
  await new Promise(r => v.addEventListener('loadeddata', r, { once: true }));
  if (media !== v) throw new Error('stopped');
  v.muted = byHover;
  if (!byHover) unmute(v, () => media === v && !S.byHover);
  await v.play();
  return v;
}
function attachMedia(el, it) {
  const box = el.querySelector('.thumb'), msg = el.querySelector('.msg');
  const none = () => { el.classList.add('nopv'); msg.textContent = it.ext.toUpperCase() + ' · NO PREVIEW'; };
  if (it.cloud) { msg.textContent = 'ONLINE ONLY'; el.classList.add('nopv'); return; }
  if (it.kind === 'image') {
    if (!IMG_PREVIEW.has(it.ext)) return none();
    const img = new Image(); img.loading = 'lazy'; img.decoding = 'async'; img.draggable = false; img.alt = '';
    img.onload = () => { it._w = img.naturalWidth; it._h = img.naturalHeight; fillCell(el, it); };
    img.onerror = none; img.src = fileUrl(it.path); box.prepend(img);
  } else {
    if (!VID_PREVIEW.has(it.ext)) return none();
    const v = document.createElement('video');
    v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.disablePictureInPicture = true; v.draggable = false;
    v.addEventListener('loadedmetadata', () => { it._dur = v.duration; it._w = v.videoWidth; it._h = v.videoHeight; if (!it._w) none(); fillCell(el, it); });
    v.addEventListener('error', () => { none(); if (S.playing === it.id) { halt(); S.playing = null; markCells(); } });
    v.addEventListener('ended', () => { if (S.playing === it.id && !v.loop) ended(); });
    if (!LINUX) v.src = fileUrl(it.path) + '#t=0.1';
    else if (it.size > BLOB_MAX) { none(); return; }
    else mediaUrl(it.path, it.mtime).then(u => { v.src = u + '#t=0.1'; }, none);
    box.prepend(v); el._vid = v;
  }
}
function fillCell(el, it) {
  const msg = el.querySelector('.msg');
  if (it.kind === 'audio') {
    const d = wavePath(it.peaks);
    el.querySelector('.rest').setAttribute('d', d);
    el.querySelector('.played').setAttribute('d', d);
    msg.textContent = it.cloud ? 'ONLINE ONLY' : it.err ? 'NO WAVEFORM' : !it.peaks ? 'READING…' : '';
  }
  el.querySelector('.fmt').textContent = fmt(it);
  el.querySelector('.name').textContent = titleOf(it);
  el.querySelector('.file').textContent = it.title ? it.name + '.' + it.ext : '';
  const whole = S.listView || searching() || S.folder === FAV || !inKey(it.folder, S.folder);
  const rel = whole ? it.folder : it.folder === S.folder ? '' : it.folder.slice(S.folder.length + 1);
  el.querySelector('.path').textContent = rel ? keyLabel(rel) : '\u00a0';
  el.querySelector('.cmt').textContent = it.comment || '';
  el.querySelector('.cm').classList.toggle('on', !!it.comment);
  el.querySelector('.cm').title = it.comment ? 'Comment: ' + it.comment : 'Title and comment (C)';
  el.querySelector('.star').classList.toggle('on', isFav(it));
  if (S.playing !== it.id) idleTime(el, it);
  el.title = (it.title ? it.title + '\n' : '') + it.path + (it.comment ? '\n“' + it.comment + '”' : '') + (it.loud != null ? `\nLoudness ${it.loud.toFixed(1)} LUFS · peak ${it.peak_db.toFixed(1)} dBFS` : '') + (it.err && it.kind === 'audio' ? '\nNo waveform: ' + it.err : '') + (it.cloud ? '\nOnline-only file: opening it downloads it.' : '');
}
function idleTime(el, it) {
  if (it.kind === 'image') { const w = it.w || it._w, h = it.h || it._h; el._t.textContent = w ? w + '×' + h : '--'; el._tot.textContent = ''; return; }
  const d = it.dur || it._dur;
  el._t.textContent = clock(d); el._tot.textContent = d ? short(d) : '';
  if (el._clip) el._clip.setAttribute('width', '0');
  if (el._prog) el._prog.style.width = '0';
}
function clearCells() { for (const el of cellEls.values()) el.remove(); cellEls.clear(); }
const GUTTER = 14;
function renderGrid(reset) {
  const tray = $('tray'), grid = $('grid');
  if (reset) clearCells();
  const full = tray.clientWidth, avail = tray.clientHeight - grid.offsetTop;
  const fit = W => {
    if (S.listView) { const ch = S.tier === 'strip' ? 56 : 64; return { cols: 1, cw: W, ch }; }
    const cols = Math.max(1, Math.floor(W / S.set.cell)), cw = W / cols; return { cols, cw, ch: cw };
  };
  // the scroll bar gets its own strip only when there is something to scroll
  let L = fit(full), scrolls = Math.ceil(S.list.length / L.cols) * L.ch > avail + 1;
  if (scrolls) L = fit(full - GUTTER);
  grid.style.marginRight = scrolls ? GUTTER + 'px' : '0';
  const { cols, cw, ch } = L;
  S.cols = cols; S.cellW = cw; S.cellH = ch;
  const rows = Math.ceil(S.list.length / cols);
  grid.style.height = rows * ch + 'px';
  const top = tray.scrollTop - grid.offsetTop, vh = tray.clientHeight;
  const r0 = Math.max(0, Math.floor(top / ch) - 2), r1 = Math.min(rows, Math.ceil((top + vh) / ch) + 2);
  const want = new Set();
  for (let r = r0; r < r1; r++) for (let c = 0; c < cols; c++) {
    const i = r * cols + c; if (i >= S.list.length) break;
    const id = S.list[i]; want.add(id);
    let el = cellEls.get(id);
    if (!el) { el = makeCell(id); cellEls.set(id, el); grid.appendChild(el); }
    // whole pixels, so neighbouring lines never blur or double up
    const x0 = Math.round(c * cw), x1 = Math.round((c + 1) * cw);
    el.style.transform = `translate(${x0}px,${Math.round(r * ch)}px)`;
    el.style.width = (x1 - x0) + 'px'; el.style.height = (Math.round((r + 1) * ch) - Math.round(r * ch)) + 'px';
  }
  for (const [id, el] of cellEls) if (!want.has(id)) {
    if (S.playing === id && media === el._vid) { halt(); S.playing = null; }
    el.remove(); cellEls.delete(id);
  }
  markCells(); bar(); empty();
}
function empty() {
  const f = S.folder, sec = sectionOf(f);
  const show = S.list.length === 0;
  $('empty').hidden = !show; if (!show) return;
  const btn = $('empty-btn'); btn.hidden = true;
  let title, text;
  if (S.scanning) { title = 'Reading folders…'; text = ''; }
  else if (searching()) { title = 'Nothing found'; text = `Nothing in any section matches "${S.query.trim()}". Search looks at names, folders, formats and comments.`; }
  else if (f === FAV) { title = 'No favourites in ' + modeSection() + ' yet'; text = 'Click the star on any ' + modeSection() + ' asset, or drag it onto Favorites in the tree.'; }
  else if (sec === 'Discovery') { title = 'Discovery is empty'; text = 'Drop files on this window: they are copied here and wait, as long as you like, until you sort them into folders.'; }
  else if (sec === 'Archived') { title = 'Archived is empty'; text = 'Move assets you want to keep but not see every day here: drag them onto Archived in the tree, or use Move.'; }
  else if (f === sec) { title = sec + ' is empty'; text = `Drop files on this window to copy them into ${sec}, or link a folder you already have: Cue lists it where it is.`; btn.hidden = false; btn.textContent = 'Link a folder into ' + sec; }
  else { title = 'Nothing here'; text = 'This folder is empty. Drop files on the window to copy them in.'; }
  $('empty-title').textContent = title; $('empty-text').textContent = text;
}
function markCells() {
  for (const [id, el] of cellEls) {
    const it = S.items[id];
    el.classList.toggle('play', S.playing === id);
    el.classList.toggle('sel', S.selected === id && S.playing !== id);
    el.classList.toggle('hov', S.hovered === id);
    el.querySelector('.pkey').setAttribute('aria-label', (S.playing === id ? 'Pause ' : 'Play ') + it.name);
    if (S.playing !== id) idleTime(el, it);
  }
}
function noun(n) {
  const its = S.list.map(id => S.items[id]), a = its.filter(i => i.kind === 'audio').length;
  if (a === n) return plural(n, sectionOf(S.folder) === 'Music' ? 'TRACK' : 'SOUND', sectionOf(S.folder) === 'Music' ? 'TRACKS' : 'SOUNDS');
  if (a === 0) return plural(n, 'VISUAL', 'VISUALS');
  return plural(n, 'ASSET', 'ASSETS');
}
function crumb() {
  $('crumb').textContent = searching() ? 'SEARCH · ALL SECTIONS' : S.folder === FAV ? 'FAVORITES · ' + modeSection().toUpperCase() : keyLabel(S.folder).toUpperCase();
  $('count').textContent = noun(S.list.length);
  $('zoom').value = S.set.cell; $('zoom-wrap').hidden = S.listView;
}
function tools() {
  $('disc-tools').hidden = !S.listView;
  $('play-all').setAttribute('aria-pressed', S.playAll);
  $('play-all').querySelector('span').textContent = S.playAll ? 'STOP' : 'PLAY ALL';
}
$('play-all').onclick = () => {
  if (S.playAll) { stop(); return; }
  if (!S.list.length) return;
  S.playAll = true; tools();
  const i = Math.max(0, S.list.indexOf(S.selected));
  scrollTo(i); renderGrid(false); play(S.list[i]);
};
$('open-here').onclick = () => { const p = folderPath(S.folder); if (p) invoke('open_folder', { path: p }); };
function setCell(px) {
  px = Math.max(96, Math.min(360, Math.round(px / 4) * 4));
  if (px === S.set.cell) return;
  S.set.cell = px; saveSettings();
  $('zoom').value = px; $('cell').value = px; $('cell-px').textContent = px + ' PX';
  renderGrid(true); footer(); refreshTip();
}
$('zoom').addEventListener('input', e => setCell(+e.target.value));
$('cell').addEventListener('input', e => setCell(+e.target.value));
$('tray').addEventListener('wheel', e => { if (!e.ctrlKey || S.listView) return; e.preventDefault(); setCell(S.set.cell + (e.deltaY < 0 ? 12 : -12)); }, { passive: false });

// cell interaction: click screen = play from point, play key, star, move, recycle, hover play, drag out
const grid = $('grid');
let down = null;
grid.addEventListener('pointerdown', e => {
  const el = e.target.closest('.cell'); if (!el || e.button !== 0 || e.target.closest('.mv,.bin,.star,.cm')) return;
  down = { id: +el.dataset.id, x: e.clientX, y: e.clientY, dragged: false };
});
window.addEventListener('pointermove', e => {
  if (!down || down.dragged || !(e.buttons & 1)) return;
  if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) < 6) return;
  down.dragged = true;
  const it = S.items[down.id]; hideTip(); clearTimeout(hoverT);
  if (S.playing != null) stop(); // nothing keeps playing (or repeating) during a drag
  S.dragPaths = [it.path];
  invoke('start_drag', { paths: [it.path] }).then(() => status($('tree').offsetParent ? 'Dragging ' + it.name + ': drop on a folder in the tree to move it, or into another app' : 'Dragging ' + it.name)).catch(err => { S.dragPaths = null; status('Drag failed: ' + err, true); });
});
window.addEventListener('pointerup', () => { setTimeout(() => { down = null; }, 0); });
grid.addEventListener('click', e => {
  if (down && down.dragged) return;
  const el = e.target.closest('.cell'); if (!el) return;
  const id = +el.dataset.id, it = S.items[id];
  if (e.target.closest('.star')) { setFav([it.path], !isFav(it)); return; }
  if (e.target.closest('.cm')) { S.selected = id; markCells(); openNote(e.target.closest('.cm'), it); return; }
  if (e.target.closest('.mv')) { S.selected = id; markCells(); openMenu(e.target.closest('.mv'), [it.path]); return; }
  if (e.target.closest('.bin')) { S.selected = id; recycle([it.path]); return; }
  if (e.target.closest('.pkey')) { if (S.playing === id) stop(); else play(id); return; }
  const scr = e.target.closest('.screen');
  if (scr) {
    if (it.kind === 'image') { S.selected = id; markCells(); return; }
    const r = scr.getBoundingClientRect(), x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    play(id, x * (it.dur || it._dur || 0)); return;
  }
  S.selected = id; markCells();
});
grid.addEventListener('dblclick', e => {
  const el = e.target.closest('.cell'); if (!el || e.target.closest('.ck')) return;
  const it = S.items[+el.dataset.id];
  if (it.kind === 'audio') play(it.id); else viewer(it);
});
grid.addEventListener('contextmenu', e => { const el = e.target.closest('.cell'); if (!el) return; e.preventDefault(); openCtx(e.clientX, e.clientY, S.items[+el.dataset.id]); });
// no browser menu anywhere else either (text fields keep theirs: cut, copy, paste)
document.addEventListener('contextmenu', e => { if (!e.target.closest('input, textarea')) e.preventDefault(); });
grid.addEventListener('mouseover', e => {
  const el = e.target.closest('.cell'); if (!el) return;
  const id = +el.dataset.id; if (S.hovered === id) return;
  S.hovered = id; markCells();
  clearTimeout(hoverT);
  if (S.set.hover && !S.playAll && !(down && down.dragged) && !S.dragPaths) hoverT = setTimeout(() => play(id, 0, true), S.set.delay);
});
grid.addEventListener('mouseleave', () => { S.hovered = null; markCells(); });
grid.addEventListener('pointermove', () => { if (grid.classList.contains('kbd')) grid.classList.remove('kbd'); });
$('tray').addEventListener('mouseleave', () => { clearTimeout(hoverT); S.hovered = null; if (S.byHover && S.playing != null) stop(); else markCells(); });
$('tray').addEventListener('scroll', () => { closeMenu(); closeCtx(); renderGrid(false); }, { passive: true });
$('tray').addEventListener('keydown', e => {
  const L = S.list; if (!L.length) return;
  let n = L.indexOf(S.selected);
  const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: S.cols, ArrowUp: -S.cols }[e.key];
  if (step) { e.preventDefault(); grid.classList.add('kbd'); n = n < 0 ? 0 : Math.max(0, Math.min(L.length - 1, n + step)); scrollTo(n); renderGrid(false); play(L[n]); return; }
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); const id = n < 0 ? L[0] : L[n]; if (S.playing === id) stop(); else play(id); return; }
  const cur = S.playing != null ? S.playing : S.selected; if (cur == null) return;
  if (e.key.toLowerCase() === 'm') { e.preventDefault(); const el = cellEls.get(cur); openMenu(el ? el.querySelector('.mv') : $('crumb'), [S.items[cur].path]); }
  if (e.key === 'Delete' && S.listView) { e.preventDefault(); recycle([S.items[cur].path]); }
  if (e.key.toLowerCase() === 'c' && !e.ctrlKey) { e.preventDefault(); const el = cellEls.get(cur); openNote(anchorIn(el, '.cm'), S.items[cur]); }
  if (e.key === 'F2') { e.preventDefault(); const el = cellEls.get(cur); openNote(anchorIn(el, '.cm'), S.items[cur], true); }
  if (e.key.toLowerCase() === 'e' && !e.ctrlKey && S.items[cur].kind === 'audio') { e.preventDefault(); openEditor(S.items[cur]); }
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const el = cellEls.get(cur), r = (el || $('crumb')).getBoundingClientRect(); openCtx(r.left + r.width / 2, r.top + r.height / 2, S.items[cur]); }
});
// a button can be hidden in small cells: then the cell itself is the anchor
function anchorIn(el, sel) { const b = el && el.querySelector(sel); return b && b.offsetWidth ? b : el || $('crumb'); }

// ---------- right-click menu ----------
let ctxItem = null;
const ctxBtn = (a, label, k, cls) => `<button data-a="${a}" role="menuitem"${cls ? ` class="${cls}"` : ''}>${esc(label)}${k ? `<kbd>${k}</kbd>` : ''}</button>`;
function openCtx(x, y, it) {
  if (!it) return;
  ctxItem = it; hideTip(); closeMenu(); closeNote();
  S.selected = it.id; markCells();
  const m = $('ctx'), playing = S.playing === it.id;
  m.innerHTML = [
    `<div class="ctx-h">${esc(titleOf(it))}</div>`,
    it.kind !== 'image' ? ctxBtn('play', playing ? 'Stop' : 'Play', 'SPACE') : '',
    it.kind !== 'audio' ? ctxBtn('view', 'View', 'DOUBLE-CLICK') : '',
    it.kind === 'audio' ? ctxBtn('edit', 'Edit: cut and split…', 'E') : '',
    it.kind === 'video' ? ctxBtn('xa', 'Extract audio to Discovery', '') : '',
    it.kind === 'video' ? ctxBtn('xa-to', 'Extract audio to folder…', '') : '',
    '<hr>',
    ctxBtn('note', 'Title and comment…', 'C'),
    ctxBtn('fav', isFav(it) ? 'Remove from favourites' : 'Add to favourites', ''),
    ctxBtn('move', 'Move to folder…', 'M'),
    '<hr>',
    ctxBtn('reveal', osText('Show in Explorer'), ''),
    ctxBtn('copy', 'Copy path', ''),
    '<hr>',
    ctxBtn('bin', osText('Move to Recycle Bin'), '', 'bad'),
  ].join('');
  m.hidden = false;
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, x)) + 'px';
  m.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, y)) + 'px';
  const first = m.querySelector('button'); if (first) first.focus();
}
// The sound of a video as its own WAV file; the video stays as it is.
async function extractAudio(it, key) {
  const where = key ? keyLabel(key) : 'Discovery';
  status('Extracting the sound of ' + titleOf(it) + '…');
  try {
    const out = await invoke('extract_audio', { path: it.path, dest: key ? folderPath(key) : null });
    status('Saved ' + out.split(/[\\/]/).pop() + ' in ' + where);
    liveRescan();
  } catch (e) { status('Could not extract the sound of ' + titleOf(it) + ': ' + e, true); }
}
function closeCtx() { $('ctx').hidden = true; ctxItem = null; }
$('ctx').addEventListener('click', e => {
  const b = e.target.closest('[data-a]'); if (!b || !ctxItem) return;
  const it = S.items.find(x => x.path === ctxItem.path) || ctxItem, a = b.dataset.a, el = cellEls.get(it.id);
  closeCtx();
  if (a === 'play') { if (S.playing === it.id) stop(); else play(it.id); }
  else if (a === 'view') viewer(it);
  else if (a === 'edit') openEditor(it);
  else if (a === 'xa') extractAudio(it, null);
  else if (a === 'xa-to') openMenu(anchorIn(el, '.mv'), [it.path], (paths, key) => extractAudio(it, key), 'Save the sound in…');
  else if (a === 'note') openNote(anchorIn(el, '.cm'), it);
  else if (a === 'fav') setFav([it.path], !isFav(it));
  else if (a === 'move') openMenu(anchorIn(el, '.mv'), [it.path]);
  else if (a === 'reveal') invoke('reveal', { path: it.path }).catch(err => status(osText('Could not open Explorer: ') + err, true));
  else if (a === 'copy') navigator.clipboard.writeText(it.path).then(() => status('Copied the path of ' + titleOf(it))).catch(() => status('Could not copy the path', true));
  else if (a === 'bin') recycle([it.path]);
});
$('ctx').addEventListener('keydown', e => {
  const bs = [...$('ctx').querySelectorAll('button')], i = bs.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); const j = (i + (e.key === 'ArrowDown' ? 1 : -1) + bs.length) % bs.length; bs[j].focus(); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCtx(); $('tray').focus(); }
});
document.addEventListener('pointerdown', e => { if (!$('ctx').hidden && !e.target.closest('#ctx')) closeCtx(); });
window.addEventListener('blur', () => { if (!$('ctx').hidden) closeCtx(); });
function scrollTo(n) {
  const tray = $('tray'), y = Math.floor(n / S.cols) * S.cellH + $('grid').offsetTop;
  if (y < tray.scrollTop + 40) tray.scrollTop = y - 40; else if (y + S.cellH > tray.scrollTop + tray.clientHeight) tray.scrollTop = y + S.cellH - tray.clientHeight;
}

// ---------- move-to menu ----------
let menuPaths = [], menuAct = null;
// act(paths, key): what picking a folder does (default: move the files there)
function openMenu(anchor, paths, act, placeholder) {
  menuPaths = paths; menuAct = act || null; hideTip();
  $('menu-q').placeholder = placeholder || 'Move to folder…';
  const m = $('menu'); m.hidden = false; $('menu-q').value = ''; renderMenu();
  const r = anchor.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw)) + 'px';
  m.style.top = (r.bottom + 6 + mh > window.innerHeight ? Math.max(8, r.top - mh - 6) : r.bottom + 6) + 'px';
  $('menu-q').focus();
}
function closeMenu() { $('menu').hidden = true; menuPaths = []; menuAct = null; }
const menuGo = (paths, key, act) => (act || moveTo)(paths, key);
function renderMenu() {
  const q = $('menu-q').value.trim().toLowerCase();
  const from = new Set(menuAct ? [] : menuPaths.map(p => (S.items.find(it => it.path === p) || {}).folder));
  const order = k => SECTIONS.indexOf(sectionOf(k));
  const keys = [...new Set([...S.dirs, ...SECTIONS])].filter(k => !from.has(k) && (!q || k.toLowerCase().includes(q)))
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  $('menu-opts').innerHTML = keys.length ? keys.slice(0, 300).map((k, i) => `<div class="opt${i === 0 ? ' act' : ''}"><button class="go" data-key="${esc(k)}" title="${esc(folderPath(k) || '')}">${esc(keyLabel(k))}</button><button class="add" data-add="${esc(k)}" title="New folder inside ${esc(keyLabel(k))}">+</button></div>`).join('') : '<div class="none">No folder matches</div>';
}
$('menu-q').addEventListener('input', renderMenu);
$('menu-q').addEventListener('keydown', e => {
  const opts = [...$('menu-opts').querySelectorAll('.opt')], i = opts.findIndex(o => o.classList.contains('act'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const j = Math.max(0, Math.min(opts.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))); opts.forEach((o, k) => o.classList.toggle('act', k === j)); opts[j] && opts[j].scrollIntoView({ block: 'nearest' }); }
  if (e.key === 'Enter' && opts[i]) { e.preventDefault(); const k = opts[i].querySelector('.go').dataset.key, p = menuPaths, act = menuAct; closeMenu(); menuGo(p, k, act); $('tray').focus(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); $('tray').focus(); }
});
$('menu-opts').addEventListener('click', async e => {
  const go = e.target.closest('[data-key]');
  if (go) { const p = menuPaths, act = menuAct; closeMenu(); menuGo(p, go.dataset.key, act); return; }
  const add = e.target.closest('[data-add]');
  if (add) {
    const parent = add.dataset.add, opt = add.parentElement;
    opt.innerHTML = `<input class="newname" placeholder="New folder in ${esc(parent.split('/').pop())}" spellcheck="false">`;
    const inp = opt.querySelector('input'); inp.focus();
    inp.addEventListener('keydown', async ev => {
      ev.stopPropagation();
      if (ev.key === 'Escape') { renderMenu(); $('menu-q').focus(); }
      if (ev.key === 'Enter' && inp.value.trim()) {
        try { await invoke('make_dir', { parent: folderPath(parent), name: inp.value }); } catch (err) { status('Could not create the folder: ' + err, true); return; }
        const key = parent + '/' + inp.value.trim().replace(/[\\/:*?"<>|]/g, '').replace(/\.+$/, ''), p = menuPaths, act = menuAct;
        closeMenu(); await menuGo(p, key, act);
      }
    });
  }
});
document.addEventListener('pointerdown', e => { if (!$('menu').hidden && !e.target.closest('#menu')) closeMenu(); });

// ---------- viewer: double-click an image or video; it fills the app, and a key makes it true full screen ----------
let wentFull = false;
const FS_ON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
const FS_OFF = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
async function toggleTrueFull() {
  if (!win) return;
  try {
    const now = await win.isFullscreen();
    await win.setFullscreen(!now); wentFull = !now;
    const b = $('lb').querySelector('.lb-fs'); if (b) { b.innerHTML = now ? FS_ON : FS_OFF; b.setAttribute('aria-label', now ? 'Full screen' : 'Exit full screen'); }
  } catch (e) { status('Full screen failed: ' + e, true); }
}
async function viewer(it) {
  const ok = it.kind === 'image' ? IMG_PREVIEW.has(it.ext) : VID_PREVIEW.has(it.ext);
  if (!ok || it.cloud) { status('No preview for ' + it.ext.toUpperCase() + ' files here: drag it into your editor', true); return; }
  stop(); hideTip();
  const size = (it.w || it._w) ? ' · ' + (it.w || it._w) + '×' + (it.h || it._h) : '';
  const media = it.kind === 'image' ? `<img src="${esc(fileUrl(it.path))}" alt="">` : `<video src="${esc(LINUX ? await mediaUrl(it.path, it.mtime).catch(() => '') : fileUrl(it.path))}" controls autoplay ${S.set.loop ? 'loop' : ''}></video>`;
  const lb = $('lb');
  lb.innerHTML = `${media}<div class="lb-cap print">${esc(it.name)}${size} · F FULL SCREEN · ESC CLOSE</div><div class="lb-keys"><button class="key lb-fs" aria-label="Full screen" title="Full screen (F)">${FS_ON}</button><button class="key lb-x" aria-label="Close" title="Close (Esc)"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`;
  lb.hidden = false; wentFull = false;
  const v = lb.querySelector('video'); if (v) v.volume = S.set.vol;
  if (v && LINUX) {
    const plays = m => new Promise(r => m.addEventListener('playing', () => r(m), { once: true }));
    const renew = old => { const n = old.cloneNode(); n.volume = old.volume; old.replaceWith(n); drain(old); return plays(n); };
    plays(v).then(m => { unmute(m); thaw(m, renew, x => x.isConnected); });
  }
}
async function closeViewer() {
  const lb = $('lb'); if (lb.hidden) return;
  const v = lb.querySelector('video'); if (v) v.pause();
  lb.hidden = true; lb.innerHTML = '';
  if (win && wentFull) { wentFull = false; try { await win.setFullscreen(false); } catch (e) {} }
}
$('lb').addEventListener('click', e => {
  if (e.target.closest('.lb-fs')) { toggleTrueFull(); return; }
  if (e.target === $('lb') || e.target.closest('.lb-x')) closeViewer();
});
document.addEventListener('keydown', e => { if (!$('lb').hidden && e.key.toLowerCase() === 'f' && !e.ctrlKey) { e.preventDefault(); toggleTrueFull(); } });

// ---------- title and comment ----------
let noteItem = null;
function openNote(anchor, it, focusTitle) {
  noteItem = it; hideTip(); closeMenu(); closeCtx();
  const n = $('note'); n.hidden = false;
  $('note-name').textContent = it.name + '.' + it.ext;
  $('note-title').value = titleOf(it); $('note-title').placeholder = it.name;
  $('note-text').value = it.comment || '';
  $('note-del').hidden = !it.comment && !it.title;
  const r = anchor.getBoundingClientRect(), w = n.offsetWidth, h = n.offsetHeight;
  n.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
  n.style.top = (r.bottom + 6 + h > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  if (focusTitle) { $('note-title').focus(); $('note-title').select(); } else $('note-text').focus();
}
function closeNote() { $('note').hidden = true; noteItem = null; }
async function saveNote(title, text) {
  if (!noteItem) return;
  const it = S.items.find(x => x.path === noteItem.path) || noteItem; // a live refresh may have replaced the item
  const t = title.trim(), c = text.trim(), newTitle = t && t !== it.name ? t : null;
  try {
    if ((it.title || null) !== newTitle) await invoke('set_title', { path: it.path, text: newTitle || '' });
    if ((it.comment || '') !== c) await invoke('set_comment', { path: it.path, text: c });
  } catch (e) { status('Could not save: ' + e, true); return; }
  it.title = newTitle; it.comment = c || null; it._hay = null;
  closeNote(); $('tray').focus();
  const el = cellEls.get(it.id); if (el) fillCell(el, it);
  status('Saved ' + titleOf(it));
  queueIndex();
}
$('note-save').onclick = () => saveNote($('note-title').value, $('note-text').value);
$('note-del').onclick = () => saveNote('', '');
for (const f of [$('note-title'), $('note-text')]) f.addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || f === $('note-title'))) { e.preventDefault(); saveNote($('note-title').value, $('note-text').value); }
  if (e.key === 'Escape') { closeNote(); $('tray').focus(); }
});
document.addEventListener('pointerdown', e => { if (!$('note').hidden && !e.target.closest('#note') && !e.target.closest('.cm') && !e.target.closest('#ctx')) closeNote(); });

// ---------- custom scroll bar ----------
function bar() {
  const tray = $('tray'), b = $('bar'), th = $('thumb');
  const h = tray.scrollHeight, c = tray.clientHeight, track = c - 56;
  const show = h > c + 2 && track > 40; b.hidden = !show; if (!show) return;
  const tH = Math.max(32, Math.round(track * c / h)), tTop = Math.round((track - tH) * tray.scrollTop / (h - c));
  th.style.height = tH + 'px'; th.style.top = tTop + 'px';
}
$('thumb').addEventListener('pointerdown', e => {
  e.preventDefault(); e.stopPropagation();
  const tray = $('tray'), y0 = e.clientY, t0 = tray.scrollTop, track = tray.clientHeight - 56, tH = $('thumb').offsetHeight;
  const ratio = (tray.scrollHeight - tray.clientHeight) / Math.max(1, track - tH);
  const mv = ev => { tray.scrollTop = t0 + (ev.clientY - y0) * ratio; };
  const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
});
$('bar').addEventListener('pointerdown', e => {
  if (e.target !== $('bar')) return;
  const tray = $('tray'), r = $('bar').getBoundingClientRect(), th = $('thumb');
  tray.scrollBy({ top: (e.clientY - r.top < th.offsetTop ? -1 : 1) * tray.clientHeight * 0.85, behavior: 'smooth' });
});

// ---------- window keys (the system title bar is off; the deck is the title bar) ----------
const win = T && (T.window ? T.window.getCurrentWindow() : null);
if (win) {
  $('w-min').onclick = () => win.minimize();
  $('w-max').onclick = () => win.toggleMaximize();
  $('w-close').onclick = () => win.close();
  const syncMax = () => win.isMaximized().then(m => { S.maxed = m; document.body.classList.toggle('maxed', m); $('w-max').setAttribute('aria-label', m ? 'Restore' : 'Maximize'); }).catch(() => {});
  win.onResized(syncMax); syncMax();
}

// ---------- keys, settings, tooltips ----------
function keys() {
  $('k-hover').setAttribute('aria-pressed', S.set.hover); $('k-hover').querySelector('.led').classList.toggle('on', S.set.hover);
  $('k-loop').setAttribute('aria-pressed', S.set.loop); $('k-loop').querySelector('.led').classList.toggle('on', S.set.loop);
  for (const b of document.querySelectorAll('[data-theme-set]')) b.setAttribute('aria-pressed', b.dataset.themeSet === S.set.theme);
  const open = !$('dlg-wrap').hidden;
  $('k-layout').setAttribute('aria-expanded', open); $('k-layout').querySelector('.led').classList.toggle('on', open);
}
$('k-hover').onclick = () => { S.set.hover = !S.set.hover; if (!S.set.hover && S.byHover) stop(); saveSettings(); keys(); refreshTip(); };
$('k-loop').onclick = () => { S.set.loop = !S.set.loop; A.loop = S.set.loop; if (media !== A) media.loop = S.set.loop; saveSettings(); keys(); refreshTip(); };
document.querySelector('.theme').addEventListener('click', e => {
  const b = e.target.closest('[data-theme-set]'); if (!b || b.dataset.themeSet === S.set.theme) return;
  const apply = () => { S.set.theme = b.dataset.themeSet; applyLayout(); keys(); };
  if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(apply); else apply();
  saveSettings(); refreshTip();
});
$('k-layout').onclick = () => toggleDlg();
$('dlg-close').onclick = () => toggleDlg(false);
$('dlg-wrap').addEventListener('pointerdown', e => { if (e.target === $('dlg-wrap')) toggleDlg(false); });
function toggleDlg(force) {
  const open = force ?? $('dlg-wrap').hidden;
  $('dlg-wrap').hidden = !open; hideTip(); if (open) renderDlg(); keys();
}
function renderDlg() {
  $('groups').innerHTML = GROUPS.map(([k, label, opts]) => `<div class="group"><span class="print">${label}</span><div class="seg">${opts.map(([v, l]) => `<button data-k="${k}" data-v="${v}" aria-pressed="${String(S.set[k]) === String(v)}">${l}</button>`).join('')}</div></div>`).join('');
  $('cell').value = S.set.cell; $('cell-px').textContent = S.set.cell + ' PX';
  $('vol').value = S.set.vol; $('vol-pct').textContent = Math.round(S.set.vol * 100) + '%';
  $('lib-path').textContent = S.library; $('lib-path').parentElement.title = S.library;
  const links = S.bases.filter(b => b.link);
  $('links').innerHTML = links.length ? links.map(b => `<div class="root${b.missing ? ' missing' : ''}" title="${esc(b.path)}${b.missing ? ' (not found)' : ''}"><span class="sec">${esc(b.section.toUpperCase())}</span><span class="p">${esc(b.path)}</span><button data-remove="${esc(b.path)}" aria-label="Unlink ${esc(b.key)}">✕</button></div>`).join('') : '<div class="none">No linked folders. Link one to show a folder you already have inside a section, without copying it.</div>';
  $('add-link').textContent = 'Link folder into ' + modeSection() + '…';
  $('index-note').textContent = (S.set.aiIndex ? 'Index files are on: every section folder and linked folder gets a _cue folder with INDEX.md (every asset with length, size, loudness, format) and index.json, plus a GUIDE.md you can fill in. LIBRARY.md in the library folder points at all of them, so an AI assistant can find the right asset. ' : 'Index files are off. ') + ($('index-note').dataset.last || '');
  invoke('data_folder').then(d => { $('data-note').textContent = 'Unlinking only takes a folder out of Cue; the files stay where they are. Settings and waveforms are kept in ' + d; }).catch(() => {});
}
$('groups').addEventListener('click', e => {
  const b = e.target.closest('button[data-k]'); if (!b) return;
  const k = b.dataset.k, v = k === 'delay' ? +b.dataset.v : k === 'aiIndex' ? b.dataset.v === 'true' : b.dataset.v;
  S.set[k] = v; saveSettings(); renderDlg(); applyLayout(); renderTree(); renderGrid(true);
  if (k === 'aiIndex' && v) queueIndex();
});
$('vol').addEventListener('input', e => { S.set.vol = +e.target.value; A.volume = S.set.vol; if (media !== A) media.volume = S.set.vol; $('vol-pct').textContent = Math.round(S.set.vol * 100) + '%'; saveSettings(); });
$('links').addEventListener('click', async e => {
  const b = e.target.closest('[data-remove]'); if (!b) return;
  await invoke('remove_link', { path: b.dataset.remove }); await rescan(); renderDlg();
});
async function pickDir(title, multiple) {
  const sel = T.dialog ? await T.dialog.open({ directory: true, multiple, title }) : await invoke('plugin:dialog|open', { options: { directory: true, multiple, title } });
  return sel == null ? [] : Array.isArray(sel) ? sel : [sel];
}
async function pickLinks(section) {
  try { const paths = await pickDir('Link folders into ' + section, true); if (paths.length) await linkFolders(paths, section); }
  catch (e) { status('Could not open the folder picker: ' + e, true); }
}
async function linkFolders(paths, section) {
  const before = S.bases.filter(b => b.link).length;
  await invoke('add_links', { paths, section }); await rescan();
  const added = S.bases.filter(b => b.link).length - before;
  status(added ? `Linked ${plural(added, 'folder', 'folders')} into ${section}` : 'Nothing linked: that folder is already in the library', !added);
  if (!$('dlg-wrap').hidden) renderDlg();
}
$('add-link').onclick = () => pickLinks(modeSection());
$('empty-btn').onclick = () => pickLinks(sectionOf(S.folder));
$('rescan').onclick = () => rescan();
$('lib-open').onclick = () => S.library && invoke('open_folder', { path: S.library });
$('lib-move').onclick = async () => {
  try { const [p] = await pickDir('Choose the library folder', false); if (!p) return; await invoke('set_library', { path: p }); await rescan(); renderDlg(); status('Library folder is now ' + p); }
  catch (e) { status('Could not change the library folder: ' + e, true); }
};
$('lib-reset').onclick = async () => { await invoke('set_library', { path: null }); await rescan(); renderDlg(); };

// tooltips: one floating element, shown after a short pause
const tip = $('tip'); let tipT = 0, tipFor = null;
function showTip(el) {
  const k = el.dataset.tip, d = TIPS[k]; if (!d) return;
  tipFor = el; const state = d[1]();
  tip.innerHTML = `<span class="ar"></span><span class="tt"><b>${d[0]}</b>${state ? `<span>${state}</span>` : ''}</span>${d[2]}`;
  tip.hidden = false;
  const r = el.getBoundingClientRect(), tw = tip.offsetWidth;
  const left = Math.max(8, Math.min(window.innerWidth - tw - 8, r.right - tw));
  tip.style.left = left + 'px'; tip.style.top = (r.bottom + 10) + 'px';
  tip.querySelector('.ar').style.left = Math.max(8, Math.min(tw - 16, r.left + r.width / 2 - left - 4)) + 'px';
}
function hideTip() { clearTimeout(tipT); tip.hidden = true; tipFor = null; }
function refreshTip() { if (tipFor && !tip.hidden) showTip(tipFor); }
document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-tip]');
  if (el === tipFor) return;
  hideTip(); if (!el) return;
  tipFor = el; tipT = setTimeout(() => showTip(el), 350);
});
document.addEventListener('focusin', e => { const el = e.target.closest && e.target.closest('[data-tip]'); if (el && e.target.matches(':focus-visible')) showTip(el); });
document.addEventListener('focusout', hideTip);
document.addEventListener('pointerdown', e => { if (e.target.closest('[data-tip]') && !e.target.closest('.zoom')) hideTip(); });

// search
let qT = 0;
$('q').addEventListener('input', e => { clearTimeout(qT); qT = setTimeout(() => { S.query = e.target.value; computeList(); applyLayout(); renderTree(); $('tray').scrollTop = 0; renderGrid(true); crumb(); tools(); }, 80); });
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('q').focus(); $('q').select(); }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+' || e.key === '-')) { e.preventDefault(); setCell(S.set.cell + (e.key === '-' ? -16 : 16)); }
  if (e.key === 'Escape') {
    if (!$('lb').hidden) closeViewer();
    else if (!$('ctx').hidden) closeCtx();
    else if (!$('note').hidden) closeNote();
    else if (!$('menu').hidden) closeMenu();
    else if (!$('dlg-wrap').hidden) toggleDlg(false);
    else if (S.playing != null || S.playAll) stop();
  }
});

// footer
function status(msg, warn) { $('status').textContent = msg.toUpperCase(); $('foot-led').classList.toggle('on', !!warn); }
function footer() {
  const it = S.playing != null ? S.items[S.playing] : null;
  $('foot-led').classList.toggle('on', !!it);
  let s;
  if (it) s = (S.playAll ? 'Playing all · ' : 'Playing · ') + it.name;
  else if (S.pending && S.analysed < S.pending) s = `Reading files ${S.analysed} / ${S.pending}`;
  else {
    const a = S.items.filter(i => i.kind === 'audio').length, v = S.items.length - a;
    const folders = S.dirs.filter(k => k.includes('/')).length;
    const nDisc = S.items.filter(i => i.section === 'Discovery').length;
    s = [plural(a, 'sound', 'sounds'), plural(v, 'visual', 'visuals'), plural(folders, 'folder', 'folders')].join(' · ') + (nDisc ? ` · ${nDisc} in Discovery` : '');
  }
  $('status').textContent = s.toUpperCase();
  $('tier').textContent = ({ wide: 'WIDE', medium: 'MEDIUM', narrow: 'NARROW', strip: 'STRIP' })[S.tier] + ' · ' + (S.listView ? 'LIST' : S.cols + (S.cols === 1 ? ' COLUMN' : ' COLUMNS'));
}

function renderAll() { applyLayout(); keys(); computeList(); renderTree(); crumb(); tools(); renderGrid(true); footer(); }

// ---------- drops: files from other apps (copy into a folder / link a folder), and our own cells (move) ----------
const samePaths = (a, b) => a && b && a.length === b.length && a.every((p, i) => p.toLowerCase() === b[i].toLowerCase());
function at(pos) { if (!pos) return null; const d = window.devicePixelRatio || 1; return document.elementFromPoint(pos.x / d, pos.y / d); }
// While one of our own files is dragged: passing over SFX / VFX / MUSIC opens that section's
// folders in the tree (the list you are dragging from stays open); dropping on the switch
// itself moves the file into that section's top folder.
let peekT = 0, peekFor = null;
function peekMode(btn) {
  const m = btn && btn.dataset.mode;
  if (m === peekFor) return;
  clearTimeout(peekT); peekFor = m;
  if (!m || m === S.set.mode) return;
  S.set.mode = m; saveSettings(); renderTree();
}
function hiTarget(el) {
  const mb = el && el.closest('.modes [data-mode]');
  for (const b of document.querySelectorAll('.modes .drop-on')) if (b !== mb) b.classList.remove('drop-on');
  peekMode(mb);
  if (mb) { mb.classList.add('drop-on'); for (const r of document.querySelectorAll('.trow.drop-on')) r.classList.remove('drop-on'); return MODES[mb.dataset.mode]; }
  const row = el && el.closest('#tree .trow');
  const key = row && row.querySelector('[data-folder]').dataset.folder;
  for (const r of document.querySelectorAll('.trow.drop-on')) if (r !== row) r.classList.remove('drop-on');
  if (row && key) row.classList.add('drop-on');
  return key || null;
}
function hiZone(el) {
  const z = el && el.closest('.dz');
  for (const d of document.querySelectorAll('.dz')) d.classList.toggle('on', d === z);
  return z ? z.dataset.zone : null;
}
function dropZones() {
  const f = S.folder, sec = sectionOf(f), zones = [['disc', 'Copy into Discovery', 'Copies wait in Discovery until you sort them. The originals stay where they are.']];
  if (!isDisc(f)) zones.push(['here', 'Copy into ' + keyLabel(f), 'Copies go straight into this folder. The originals stay where they are.']);
  if (MODES[S.set.mode] === sec || !isDisc(f)) { const ls = MODES[S.set.mode]; zones.push(['link', 'Link folder into ' + ls, 'Cue lists the folder where it is. Nothing is copied or moved.']); }
  if ($('tree').offsetParent) zones[zones.length - 1][2] += ' Or drop on any folder in the tree to copy straight into it.';
  $('drop').innerHTML = zones.map(([z, b, s]) => `<div class="dz" data-zone="${z}"><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join('');
}
async function copyIn(paths, key) {
  const dest = key ? folderPath(key) : null;
  const name = key ? keyLabel(key) : 'Discovery';
  status('Copying into ' + name + '…');
  try {
    const r = await invoke('import_files', { paths, dest });
    await rescan();
    setFolder(key || 'Discovery');
    status(`Copied ${r.done} into ${name}` + (r.skipped ? ` · ${r.skipped} skipped` : '') + (r.errors.length ? ` · ${r.errors.length} failed: ${r.errors[0]}` : ''), !!r.errors.length);
  } catch (e) { status('Copy failed: ' + e, true); }
}
// the drop boxes cover the grid only, so the folder tree next to it stays a drop target
function placeDrop() {
  const r = $('tray').getBoundingClientRect(), d = $('drop').style;
  d.left = r.left + 'px'; d.top = r.top + 'px'; d.width = r.width + 'px'; d.height = r.height + 'px'; d.right = 'auto'; d.bottom = 'auto';
}
async function listenDrops() {
  if (!T) return;
  const w = T.webviewWindow ? T.webviewWindow.getCurrentWebviewWindow() : T.window.getCurrentWindow();
  await w.onDragDropEvent(async ev => {
    const p = ev.payload;
    if (p.type === 'enter') S.dropOwn = !!S.dragPaths && samePaths(p.paths, S.dragPaths);
    if (S.dropOwn) {
      if (p.type === 'enter' || p.type === 'over') hiTarget(at(p.position));
      else if (p.type === 'leave') hiTarget(null);
      else if (p.type === 'drop') { const key = hiTarget(at(p.position)); hiTarget(null); const paths = S.dragPaths; S.dropOwn = false; if (key) await moveTo(paths, key); }
      return;
    }
    // over the tree (or the SFX / VFX / MUSIC switch): copy straight into that folder
    const treeKey = el => el && (el.closest('#tree') || el.closest('.modes')) ? hiTarget(el) : (hiTarget(null), null);
    if (p.type === 'enter') { dropZones(); placeDrop(); }
    if (p.type === 'enter' || p.type === 'over') { $('drop').hidden = false; const el = at(p.position); hiZone(treeKey(el) ? null : el); }
    else if (p.type === 'leave') { $('drop').hidden = true; hiZone(null); hiTarget(null); }
    else if (p.type === 'drop') {
      const el = at(p.position);
      let key = treeKey(el);
      const zone = key ? null : hiZone(el);
      $('drop').hidden = true; hiZone(null); hiTarget(null);
      if (!p.paths || !p.paths.length) return;
      if (key === FAV) key = MODES[S.set.mode];
      if (key) { await copyIn(p.paths, key); return; }
      if (zone === 'link') { await linkFolders(p.paths, MODES[S.set.mode]); return; }
      // dropped between the boxes: the open folder, unless that is Discovery, Favorites or a search
      const here = S.folder === FAV || searching() || isDisc(S.folder) ? null : S.folder;
      await copyIn(p.paths, zone === 'disc' ? null : here);
    }
  });
  await T.event.listen('drag-end', () => setTimeout(() => { S.dragPaths = null; S.dropOwn = false; hiTarget(null); if ($('status').textContent.startsWith('DRAGGING')) footer(); }, 400));
}


// ---------- audio editor: cut and split one file into new WAV files, exact to the sample ----------
// The Rust side decodes the file once and keeps it in memory; the waveform is asked for per view,
// so zooming goes down to single samples. Cuts are a sorted list of frame positions; the parts
// between them can each be switched on or off and named, and every part that is on is exported.
const EA = newPlayer(1); EA.preload = 'auto';
const ED = { open: false, it: null, info: null, src: null, v: { a: 0, b: 1 }, cuts: [], meta: new Map(), sel: null, head: 0, pos: null, mk: -1, peaks: null, busy: false, again: false, dirty: false, playEnd: null, raf: 0 };
const edCv = $('ed-wave'), ovCv = $('ed-ov');
const tcode = f => { const s = Math.max(0, f) / ED.info.sr, m = Math.floor(s / 60), r = s - m * 60; return String(m).padStart(2, '0') + ':' + r.toFixed(3).padStart(6, '0'); };
const clampF = f => Math.max(0, Math.min(ED.info.frames, Math.round(f)));
function edParts() {
  const pts = [0, ...ED.cuts, ED.info.frames], out = [];
  for (let k = 0; k < pts.length - 1; k++) { const m = ED.meta.get(pts[k]) || {}; out.push({ start: pts[k], end: pts[k + 1], on: m.on !== false, name: m.name || null }); }
  return out;
}
const edDefName = (k, n) => titleOf(ED.it) + (n === 1 ? ' edit' : ' ' + String(k + 1).padStart(2, '0'));
async function openEditor(it) {
  if (!it || it.kind !== 'audio') return;
  if (it.cloud) { status('This file is online only: download it first to edit it', true); return; }
  stop(); closeMenu(); closeNote(); closeCtx(); hideTip();
  Object.assign(ED, { open: true, it, info: null, peaks: null, cuts: [], meta: new Map(), sel: null, head: 0, pos: null, mk: -1, dirty: false, playEnd: null });
  EA.pause(); $('ed-close').classList.remove('confirm');
  $('ed').hidden = false; $('ed-name').textContent = titleOf(it); $('ed-info').textContent = 'READING…'; $('ed-msg').textContent = ''; $('ed-parts').innerHTML = '';
  drawEd();
  let info;
  try { info = await invoke('editor_open', { path: it.path }); }
  catch (e) { $('ed-info').textContent = ''; $('ed-msg').textContent = 'Could not open ' + it.name + ': ' + e; return; }
  if (!ED.open || ED.it !== it) return;
  ED.info = info; ED.v = { a: 0, b: info.frames };
  $('ed-info').textContent = [(info.sr / 1000) + 'K', info.ch === 1 ? 'MONO' : info.ch === 2 ? 'STEREO' : info.ch + 'CH', info.float ? '32-BIT FLOAT' : info.bits + '-BIT', tcode(info.frames)].join(' · ');
  ED.src = it._preview ? fileUrl(it._preview) : NATIVE.has(it.ext) ? fileUrl(it.path) : null;
  if (!ED.src) { try { it._preview = await invoke('preview_wav', { path: it.path }); ED.src = fileUrl(it._preview); } catch (e) { $('ed-msg').textContent = "This format can't be played here; cutting still works."; } }
  if (LINUX && ED.src) ED.src = it._preview || it.path;
  EA.src = ED.src || '';
  renderParts(); fetchPeaks(); drawEd();
}
async function closeEditor(force) {
  if (!ED.open) return;
  if (ED.dirty && !force && !$('ed-close').classList.contains('confirm')) {
    $('ed-close').classList.add('confirm'); $('ed-msg').textContent = 'The splits are not exported yet. Close again (or Esc) to throw them away.';
    setTimeout(() => $('ed-close').classList.remove('confirm'), 4000); return;
  }
  EA.pause(); EA.removeAttribute('src'); cancelAnimationFrame(ED.raf);
  ED.open = false; ED.info = null; ED.peaks = null; $('ed').hidden = true;
  invoke('editor_close').catch(() => {});
  $('tray').focus();
}
// ---- view ----
function setView(a, b) {
  const F = ED.info.frames; let span = Math.min(F, Math.max(Math.min(F, 32), b - a));
  a = Math.max(0, Math.min(F - span, a)); ED.v = { a, b: a + span };
  fetchPeaks(); drawEd();
}
function zoomAt(f, k) { const { a, b } = ED.v; setView(f - (f - a) * k, f + (b - f) * k); }
function keepInView(f) { const { a, b } = ED.v, s = b - a; if (f < a || f > b) setView(f - s / 2, f + s / 2); }
const x2f = x => ED.v.a + x / Math.max(1, edCv.clientWidth) * (ED.v.b - ED.v.a);
const f2x = f => (f - ED.v.a) / (ED.v.b - ED.v.a) * edCv.clientWidth;
function nearCut(x) { let best = -1, dist = 7; ED.cuts.forEach((f, k) => { const d = Math.abs(f2x(f) - x); if (d < dist) { dist = d; best = k; } }); return best; }
async function fetchPeaks() {
  if (!ED.info) return;
  if (ED.busy) { ED.again = true; return; }
  ED.busy = true;
  const W = Math.max(1, Math.round(edCv.clientWidth * (window.devicePixelRatio || 1))), { a, b } = ED.v;
  const exact = (b - a) < W / 3; // few enough samples to draw each one
  const s0 = exact ? Math.floor(a) : a, e0 = exact ? Math.ceil(b) + 1 : b, n = exact ? Math.max(1, e0 - s0) : W;
  try { const data = await invoke('editor_peaks', { start: s0, end: e0, buckets: n }); if (ED.info) ED.peaks = { a: s0, b: e0, n, exact, data }; } catch (e) {}
  ED.busy = false; drawEd();
  if (ED.again) { ED.again = false; fetchPeaks(); }
}
// ---- drawing ----
function drawEd() {
  const c = edCv, d = window.devicePixelRatio || 1, W = c.width = Math.round(c.clientWidth * d), H = c.height = Math.round(c.clientHeight * d), g = c.getContext('2d');
  g.clearRect(0, 0, W, H);
  if (ED.info) {
    const css = getComputedStyle($('ed')), col = n => css.getPropertyValue(n).trim();
    const { a, b } = ED.v, fx = f => (f - a) / (b - a) * W, mid = H / 2, amp = H / 2 - 8 * d;
    for (const p of edParts()) if (!p.on) { g.fillStyle = col('--ed-off'); g.fillRect(fx(p.start), 0, fx(p.end) - fx(p.start), H); }
    if (ED.sel) { g.fillStyle = col('--ed-sel'); g.fillRect(fx(ED.sel.a), 0, fx(ED.sel.b) - fx(ED.sel.a), H); }
    g.fillStyle = col('--line'); g.fillRect(0, Math.round(mid), W, Math.max(1, d));
    const P = ED.peaks;
    if (P) {
      g.fillStyle = g.strokeStyle = col('--ink');
      if (P.exact) {
        g.lineWidth = Math.max(1, d);
        for (const half of ED.info.ch > 1 ? [0, 1] : [1]) {
          g.beginPath();
          for (let k = 0; k < P.n; k++) { const x = fx(P.a + k), y = mid - P.data[2 * k + half] * amp; if (k) g.lineTo(x, y); else g.moveTo(x, y); }
          g.stroke();
        }
        if ((b - a) < W / (10 * d)) for (let k = 0; k < P.n; k++) { const x = fx(P.a + k), y = mid - P.data[2 * k + 1] * amp; g.fillRect(x - 2 * d, y - 2 * d, 4 * d, 4 * d); }
      } else {
        const x0 = fx(P.a), bw = (fx(P.b) - x0) / P.n;
        for (let k = 0; k < P.n; k++) {
          const x = x0 + k * bw; if (x < -bw || x > W) continue;
          const y0 = mid - P.data[2 * k + 1] * amp, y1 = mid - P.data[2 * k] * amp;
          g.fillRect(x, y0, Math.max(1, bw), Math.max(1, y1 - y0));
        }
      }
    }
    ED.cuts.forEach((f, k) => { const x = Math.round(fx(f)); g.fillStyle = k === ED.mk ? col('--accent') : col('--ed-cut'); g.fillRect(x - d, 0, 2 * d, H); g.fillRect(x - 6 * d, 0, 12 * d, 7 * d); g.fillRect(x - 6 * d, H - 7 * d, 12 * d, 7 * d); });
    g.fillStyle = col('--accent'); g.fillRect(Math.round(fx(ED.head)), 0, Math.max(1, d), H);
    if (ED.pos != null) { g.fillStyle = col('--ink'); g.globalAlpha = .7; g.fillRect(Math.round(fx(ED.pos)), 0, 2 * d, H); g.globalAlpha = 1; }
  }
  drawOv(); edReadout();
}
function drawOv() {
  const c = ovCv, d = window.devicePixelRatio || 1, W = c.width = Math.round(c.clientWidth * d), H = c.height = Math.round(c.clientHeight * d), g = c.getContext('2d');
  g.clearRect(0, 0, W, H);
  if (!ED.info) return;
  const css = getComputedStyle($('ed')), col = n => css.getPropertyValue(n).trim();
  const o = ED.info.overview, n = o.length / 2, F = ED.info.frames, fx = f => f / F * W, amp = H / 2 - 3 * d;
  g.fillStyle = col('--wave-rest');
  for (let k = 0; k < n; k++) { const y0 = H / 2 - o[2 * k + 1] * amp, y1 = H / 2 - o[2 * k] * amp; g.fillRect(k / n * W, y0, Math.max(1, W / n), Math.max(1, y1 - y0)); }
  for (const p of edParts()) if (!p.on) { g.fillStyle = 'rgba(0,0,0,.45)'; g.fillRect(fx(p.start), 0, fx(p.end) - fx(p.start), H); }
  g.fillStyle = 'rgba(255,255,255,.10)'; g.fillRect(fx(ED.v.a), 0, Math.max(2 * d, fx(ED.v.b) - fx(ED.v.a)), H);
  g.strokeStyle = col('--accent'); g.lineWidth = d; g.strokeRect(fx(ED.v.a) + d / 2, d / 2, Math.max(2 * d, fx(ED.v.b) - fx(ED.v.a)) - d, H - d);
  g.fillStyle = col('--scr-ink'); for (const f of ED.cuts) g.fillRect(Math.round(fx(f)), 0, d, H);
  g.fillStyle = col('--accent'); g.fillRect(Math.round(fx(ED.head)), 0, d, H);
}
function edReadout() {
  const ok = !!ED.info;
  $('ed-split').disabled = !ok; $('ed-keep').disabled = $('ed-drop').disabled = !ok || !ED.sel; $('ed-unmark').disabled = !ok || ED.mk < 0;
  if (!ok) { $('ed-read').textContent = ''; return; }
  const sr = ED.info.sr, spp = (ED.v.b - ED.v.a) / Math.max(1, edCv.clientWidth);
  let t = 'PLAYHEAD ' + tcode(ED.head);
  if (ED.sel) t += ' · SELECTION ' + tcode(ED.sel.a) + ' – ' + tcode(ED.sel.b) + ' (' + ((ED.sel.b - ED.sel.a) / sr).toFixed(3) + ' S)';
  if (ED.mk >= 0) t += ' · SPLIT AT SAMPLE ' + ED.cuts[ED.mk];
  t += ' · ' + (spp >= 1 ? Math.round(spp) + ' SAMPLES/PX' : (1 / spp).toFixed(1) + ' PX/SAMPLE');
  $('ed-read').textContent = t;
}
function renderParts() {
  if (!ED.info) { $('ed-parts').innerHTML = ''; return; }
  const P = edParts(), n = P.length, sr = ED.info.sr;
  $('ed-parts').innerHTML = P.map((p, k) => `<div class="ed-part${p.on ? '' : ' off'}" data-k="${k}"><button class="ed-on" aria-pressed="${p.on}" title="${p.on ? 'Exported: click to leave it out' : 'Left out: click to export it'}"><i class="led"></i></button><input class="ed-pn" value="${esc(p.name || edDefName(k, n))}" spellcheck="false" aria-label="File name"><span class="ed-pt">${tcode(p.start)} – ${tcode(p.end)}</span><span class="ed-pl">${((p.end - p.start) / sr).toFixed(3)} s</span><button class="ed-pp" title="Play this part">${PLAY}</button></div>`).join('');
  const on = P.filter(p => p.on).length;
  $('ed-export').textContent = on === 1 ? 'Export 1 file' : 'Export ' + on + ' files'; $('ed-export').disabled = !on;
}
// ---- splits ----
function addCut(f) {
  f = Math.round(f);
  if (f <= 0 || f >= ED.info.frames || ED.cuts.includes(f)) return;
  const parent = edParts().find(p => f > p.start && f < p.end);
  ED.cuts.push(f); ED.cuts.sort((x, y) => x - y);
  ED.meta.set(f, { on: parent ? parent.on : true }); // the new right half starts like the part it came from
  ED.dirty = true;
}
function moveCut(k, f) {
  const lo = (k > 0 ? ED.cuts[k - 1] : 0) + 1, hi = (k < ED.cuts.length - 1 ? ED.cuts[k + 1] : ED.info.frames) - 1;
  f = Math.round(Math.max(lo, Math.min(hi, f)));
  const old = ED.cuts[k]; ED.mk = k; if (f === old) return;
  const m = ED.meta.get(old); ED.meta.delete(old); if (m) ED.meta.set(f, m);
  ED.cuts[k] = f; ED.dirty = true;
}
function setPartsOn(test) { for (const p of edParts()) ED.meta.set(p.start, { ...(ED.meta.get(p.start) || {}), on: test(p) }); ED.dirty = true; }
function edSplit() {
  if (!ED.info) return;
  if (ED.sel) { addCut(ED.sel.a); addCut(ED.sel.b); } else { addCut(ED.head); ED.mk = ED.cuts.indexOf(Math.round(ED.head)); }
  renderParts(); drawEd();
}
function edKeep() { if (!ED.sel) return; const { a, b } = ED.sel; addCut(a); addCut(b); setPartsOn(p => p.start >= a && p.end <= b); renderParts(); drawEd(); }
function edDrop() { if (!ED.sel) return; const { a, b } = ED.sel; addCut(a); addCut(b); const prev = edParts(); setPartsOn(p => (p.start >= a && p.end <= b) ? false : prev.find(q => q.start === p.start).on); renderParts(); drawEd(); }
function edUnmark() { if (ED.mk < 0) return; const f = ED.cuts[ED.mk]; ED.cuts.splice(ED.mk, 1); ED.meta.delete(f); ED.mk = -1; ED.dirty = true; renderParts(); drawEd(); }
// ---- playback ----
function edKeys() { $('ed-play').classList.toggle('on', !EA.paused); }
function edPlay(from, to) {
  if (!ED.src) return;
  EA.volume = S.set.vol; EA.currentTime = from / ED.info.sr; ED.playEnd = to == null ? null : to;
  EA.play().catch(() => {}); cancelAnimationFrame(ED.raf); ED.raf = requestAnimationFrame(edTick); edKeys();
}
function edToggle() { if (!EA.paused) { EA.pause(); return; } if (ED.sel) edPlay(ED.sel.a, ED.sel.b); else edPlay(ED.head, null); }
function edTick() {
  if (!ED.info || EA.paused) { ED.pos = null; edKeys(); drawEd(); return; }
  const f = EA.currentTime * ED.info.sr;
  if (ED.playEnd != null && f >= ED.playEnd) { EA.pause(); ED.pos = null; edKeys(); drawEd(); return; }
  ED.pos = f;
  if (f > ED.v.b || f < ED.v.a) { const s = ED.v.b - ED.v.a; setView(f - s * 0.05, f + s * 0.95); } else drawEd();
  ED.raf = requestAnimationFrame(edTick);
}
// ---- export ----
async function edExport() {
  if (!ED.info) return;
  const P = edParts(), n = P.length;
  const parts = P.map((p, k) => ({ start: p.start, end: p.end, name: p.name || edDefName(k, n), on: p.on })).filter(p => p.on).map(({ start, end, name }) => ({ start, end, name }));
  if (!parts.length) return;
  $('ed-export').disabled = true; $('ed-msg').textContent = 'Writing ' + parts.length + (parts.length === 1 ? ' file…' : ' files…');
  try {
    const w = await invoke('editor_export', { parts, fadeMs: Math.max(0, +$('ed-fade').value || 0) });
    ED.dirty = false; $('ed-close').classList.remove('confirm');
    const names = w.map(x => x.split(/[\\/]/).pop());
    $('ed-msg').textContent = 'Saved next to the original: ' + names.join(', ');
    status('Exported ' + plural(w.length, 'file', 'files') + ' from ' + titleOf(ED.it));
    liveRescan();
  } catch (e) { $('ed-msg').textContent = 'Export failed: ' + e; }
  renderParts();
}
// ---- input ----
let edDrag = null;
edCv.addEventListener('pointerdown', e => {
  if (!ED.info || e.button !== 0) return;
  edCv.setPointerCapture(e.pointerId);
  const k = nearCut(e.offsetX);
  if (k >= 0) { ED.mk = k; edDrag = { cut: k }; } else { ED.mk = -1; edDrag = { x0: e.offsetX, a: x2f(e.offsetX), moved: false }; }
  drawEd();
});
edCv.addEventListener('pointermove', e => {
  if (!ED.info) return;
  if (!edDrag) { edCv.classList.toggle('near', nearCut(e.offsetX) >= 0); return; }
  if (edDrag.cut != null) { moveCut(edDrag.cut, x2f(e.offsetX)); drawEd(); return; }
  if (Math.abs(e.offsetX - edDrag.x0) > 3) edDrag.moved = true;
  if (edDrag.moved) { const b = x2f(e.offsetX); ED.sel = { a: clampF(Math.min(edDrag.a, b)), b: clampF(Math.max(edDrag.a, b)) }; drawEd(); }
});
edCv.addEventListener('pointerup', e => {
  if (!edDrag) return;
  const d = edDrag; edDrag = null;
  if (d.cut != null) { renderParts(); return; }
  if (!d.moved) { ED.sel = null; ED.head = clampF(x2f(e.offsetX)); if (!EA.paused) edPlay(ED.head, null); }
  else if (ED.sel && ED.sel.b - ED.sel.a < 1) ED.sel = null;
  drawEd();
});
edCv.addEventListener('wheel', e => {
  e.preventDefault(); if (!ED.info) return;
  const span = ED.v.b - ED.v.a;
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) setView(ED.v.a + (e.deltaX || e.deltaY) / Math.max(1, edCv.clientWidth) * span * 0.5, ED.v.b + (e.deltaX || e.deltaY) / Math.max(1, edCv.clientWidth) * span * 0.5);
  else zoomAt(x2f(e.offsetX), e.deltaY < 0 ? 0.8 : 1.25);
}, { passive: false });
let ovDrag = false;
const ovTo = e => { const f = e.offsetX / Math.max(1, ovCv.clientWidth) * ED.info.frames, s = ED.v.b - ED.v.a; setView(f - s / 2, f + s / 2); };
ovCv.addEventListener('pointerdown', e => { if (!ED.info) return; ovCv.setPointerCapture(e.pointerId); ovDrag = true; ovTo(e); });
ovCv.addEventListener('pointermove', e => { if (ovDrag && ED.info) ovTo(e); });
ovCv.addEventListener('pointerup', () => { ovDrag = false; });
new ResizeObserver(() => { if (ED.open) { drawEd(); fetchPeaks(); } }).observe(edCv);
$('ed-parts').addEventListener('click', e => {
  const row = e.target.closest('.ed-part'); if (!row || !ED.info) return;
  const p = edParts()[+row.dataset.k];
  if (e.target.closest('.ed-on')) { ED.meta.set(p.start, { ...(ED.meta.get(p.start) || {}), on: !p.on }); ED.dirty = true; renderParts(); drawEd(); return; }
  ED.sel = { a: p.start, b: p.end };
  if (e.target.closest('.ed-pp')) edPlay(p.start, p.end);
  else if (!e.target.closest('input')) keepInView(p.start);
  drawEd();
});
$('ed-parts').addEventListener('input', e => {
  const inp = e.target.closest('.ed-pn'); if (!inp) return;
  const p = edParts()[+inp.closest('.ed-part').dataset.k];
  ED.meta.set(p.start, { ...(ED.meta.get(p.start) || {}), name: inp.value.trim() || null }); ED.dirty = true;
});
$('ed-play').onclick = () => ED.info && edToggle();
$('ed-zin').onclick = () => ED.info && zoomAt(ED.head >= ED.v.a && ED.head <= ED.v.b ? ED.head : (ED.v.a + ED.v.b) / 2, 0.5);
$('ed-zout').onclick = () => ED.info && zoomAt((ED.v.a + ED.v.b) / 2, 2);
$('ed-fit').onclick = () => ED.info && setView(0, ED.info.frames);
$('ed-close').onclick = () => closeEditor();
$('ed-split').onclick = edSplit; $('ed-keep').onclick = edKeep; $('ed-drop').onclick = edDrop; $('ed-unmark').onclick = edUnmark;
$('ed-export').onclick = edExport;
EA.addEventListener('pause', edKeys); EA.addEventListener('play', edKeys);
// keys while the editor is open go to the editor only
document.addEventListener('keydown', e => {
  if (!ED.open) return;
  e.stopPropagation();
  const typing = e.target.closest && e.target.closest('input, textarea'), k = e.key;
  if (k === 'Escape') { e.preventDefault(); if (typing) e.target.blur(); else if (ED.sel) { ED.sel = null; drawEd(); } else if (ED.mk >= 0) { ED.mk = -1; drawEd(); } else closeEditor(); return; }
  if ((e.ctrlKey || e.metaKey) && (k === 'Enter' || k.toLowerCase() === 's')) { e.preventDefault(); edExport(); return; }
  if (typing) { if (k === 'Enter') e.target.blur(); return; }
  if (!ED.info) return;
  const sr = ED.info.sr, low = k.toLowerCase();
  if (k === ' ') { e.preventDefault(); edToggle(); }
  else if (low === 's' && !e.ctrlKey) { e.preventDefault(); edSplit(); }
  else if (low === 'k') { e.preventDefault(); edKeep(); }
  else if (low === 'x') { e.preventDefault(); edDrop(); }
  else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); edUnmark(); }
  else if (k === 'ArrowLeft' || k === 'ArrowRight') {
    e.preventDefault();
    const step = (e.altKey ? 1 : Math.max(1, Math.round(sr * (e.shiftKey ? 0.01 : 0.001)))) * (k === 'ArrowLeft' ? -1 : 1);
    if (ED.mk >= 0) { moveCut(ED.mk, ED.cuts[ED.mk] + step); keepInView(ED.cuts[ED.mk]); renderParts(); } else { ED.head = clampF(ED.head + step); keepInView(ED.head); }
    drawEd();
  }
  else if (k === '+' || k === '=') { e.preventDefault(); zoomAt(ED.mk >= 0 ? ED.cuts[ED.mk] : ED.head, 0.5); }
  else if (k === '-') { e.preventDefault(); zoomAt(ED.mk >= 0 ? ED.cuts[ED.mk] : ED.head, 2); }
  else if (k === '0') { e.preventDefault(); setView(0, ED.info.frames); }
  else if (k === 'Home' || k === 'End') { e.preventDefault(); ED.head = k === 'Home' ? 0 : ED.info.frames; keepInView(ED.head); drawEd(); }
}, true);

// resize: re-tier and re-flow
let rzT = 0;
new ResizeObserver(() => { cancelAnimationFrame(rzT); rzT = requestAnimationFrame(() => { applyLayout(); renderGrid(true); footer(); }); }).observe(app);

// ---------- first-run setup (step 1 of the future tutorial) ----------
// The chosen folder holds Cue's data (data) and, by default, the library (library).
const SU = { info: null, mode: 'here', home: '', lib: null, move: true, start: false, desk: false };
const joinPath = (a, b) => a.replace(/[\\/]+$/, '') + SEP + b;
const sameDir = (a, b) => { const n = p => LINUX ? (p || '').replace(/\/+$/, '') : (p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase(); return n(a) === n(b); };
const SETUP_WHAT = {
  here: 'Portable: the data and library folders sit next to Cue.exe, in the folder it is in now. Move that folder and everything comes along.',
  install: 'Installed for you only, no admin rights needed: Cue.exe moves to your programs folder and its data lives beside it.',
  custom: 'Cue makes a data folder and a library folder in the folder you pick. Move Cue.exe there too, or leave it where it is and Cue will still find its folder.',
};
function renderSetup() {
  const i = SU.info, away = !!SU.home && !sameDir(SU.home, i.exe_dir), install = SU.mode === 'install';
  for (const b of $('setup-mode').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.v === SU.mode));
    if (b.dataset.v === 'here') b.disabled = !i.portable_ok;
  }
  $('setup-home').textContent = SU.home || 'No folder picked yet';
  $('setup-home').title = SU.home;
  $('setup-pick').hidden = SU.mode !== 'custom';
  $('setup-what').textContent = osText(SETUP_WHAT[SU.mode] + (SU.mode === 'here' || i.portable_ok ? '' : ' (The folder Cue.exe is in now is read-only.)'));
  const mv = $('opt-move');
  mv.hidden = !away; mv.disabled = install;
  mv.setAttribute('aria-pressed', String(install || SU.move));
  $('opt-start').setAttribute('aria-pressed', String(SU.start));
  $('opt-desk').setAttribute('aria-pressed', String(SU.desk));
  const lib = SU.lib || (SU.home ? joinPath(SU.home, 'library') : '');
  $('setup-lib').textContent = lib || '—'; $('setup-lib').title = lib;
  $('setup-lib-reset').disabled = !SU.lib;
  $('setup-go').disabled = !SU.home;
}
async function pickSetupHome() {
  try { const [p] = await pickDir('Pick the folder Cue lives in', false); if (p) SU.home = p; }
  catch (e) { $('setup-err').textContent = 'Could not open the folder picker: ' + e; }
  renderSetup();
}
function setSetupMode(m) {
  SU.mode = m; $('setup-err').textContent = '';
  if (m === 'here') { SU.home = SU.info.exe_dir; SU.start = false; }
  else if (m === 'install') { SU.home = SU.info.install_dir; SU.start = true; }
  else { SU.home = ''; SU.start = false; pickSetupHome(); }
  renderSetup();
}
function showSetup(info) {
  SU.info = info;
  $('setup').hidden = false;
  status('SETUP');
  setSetupMode(info.portable_ok ? 'here' : 'install');
}
$('setup-mode').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b && !b.disabled && (b.dataset.v !== SU.mode || b.dataset.v === 'custom')) setSetupMode(b.dataset.v); });
$('setup-pick').onclick = pickSetupHome;
$('opt-move').onclick = () => { SU.move = !SU.move; renderSetup(); };
$('opt-start').onclick = () => { SU.start = !SU.start; renderSetup(); };
$('opt-desk').onclick = () => { SU.desk = !SU.desk; renderSetup(); };
$('setup-lib-pick').onclick = async () => {
  try { const [p] = await pickDir('Pick the library folder', false); if (p) SU.lib = p; }
  catch (e) { $('setup-err').textContent = 'Could not open the folder picker: ' + e; }
  renderSetup();
};
$('setup-lib-reset').onclick = () => { SU.lib = null; renderSetup(); };
$('setup-close').onclick = () => { if (win) win.close(); };
$('setup-go').onclick = async () => {
  const go = $('setup-go');
  $('setup-err').textContent = ''; go.disabled = true; go.textContent = 'Setting up…';
  try {
    // On success Cue restarts from its new place, so nothing runs after this.
    await invoke('finish_setup', { home: SU.home, library: SU.lib, moveExe: SU.mode === 'install' || SU.move, startMenu: SU.start, desktop: SU.desk });
  } catch (e) {
    $('setup-err').textContent = String(e); go.textContent = 'Start Cue'; renderSetup();
  }
};

async function boot() {
  if (LINUX) {
    for (const id of ['opt-move', 'opt-start']) { const t = $(id).lastChild; t.textContent = osText(t.textContent); }
    $('open-here').setAttribute('aria-label', osText($('open-here').getAttribute('aria-label')));
  }
  try {
    const su = await invoke('setup_info');
    if (su.needed) { showSetup(su); return; }
  } catch (e) { /* outside the app: carry on */ }
  try {
    const cfg = await invoke('get_config');
    S.set = { ...DEFAULTS, ...(cfg.settings && typeof cfg.settings === 'object' ? cfg.settings : {}) };
  } catch (e) { status('Not running inside the app: ' + e, true); }
  if (!MODES[S.set.mode]) S.set.mode = 'sfx';
  S.folder = modeSection();
  A.volume = S.set.vol;
  renderAll();
  if (T) {
    await T.event.listen('analysis', ev => onAnalysis(ev.payload));
    await T.event.listen('fs-changed', () => liveRescan());
    await listenDrops();
    await rescan();
    const last = S.set.last[S.set.mode];
    if (last && last !== S.folder && S.dirs.includes(last)) setFolder(last);
  }
  // Linux looks through its media plugins at the first sound, which can take a second: do that now, with an empty one.
  if (LINUX) setTimeout(() => { new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=').load(); }, 300);
}
boot();
})();
