//! The library: Cue's own folder with five sections (SFX, VFX, Music, Discovery, Archived)
//! plus folders linked into a section; a scan of their audio,
//! image and video files, and a cache of per-file audio analysis.
//! Scanning never writes into the user's folders; only the explicit import / move /
//! remove commands in lib.rs do, and only inside the library folder and linked folders.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::audio;

pub const AUDIO_EXT: &[&str] = &[
    "wav", "wave", "bwf", "aif", "aiff", "aifc", "flac", "mp3", "ogg", "oga", "opus", "m4a", "mp4", "aac", "caf", "wma", "webm", "mka", "mkv",
];
pub const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "avif", "ico", "tif", "tiff", "psd"];
pub const VIDEO_EXT: &[&str] = &["mp4", "m4v", "mov", "mkv", "webm", "avi", "mxf", "wmv", "mpg", "mpeg", "mts", "m2ts"];

/// "audio", "image" or "video". MP4 / MKV / WebM can be either: the header decides.
pub fn kind_of(p: &Path, ext: &str, cloud: bool) -> Option<&'static str> {
    if IMAGE_EXT.contains(&ext) {
        return Some("image");
    }
    let a = AUDIO_EXT.contains(&ext);
    let v = VIDEO_EXT.contains(&ext);
    match (a, v) {
        (true, false) => Some("audio"),
        (false, true) => Some("video"),
        (true, true) => {
            if cloud {
                return Some("video"); // don't download it just to look
            }
            let video = match ext {
                "mp4" => mp4_has_video(p),
                _ => mkv_has_video(p),
            };
            Some(if video.unwrap_or(true) { "video" } else { "audio" })
        }
        _ => None,
    }
}

/// ISO-BMFF: find the moov box and look for a "vide" track handler in it.
fn mp4_has_video(p: &Path) -> Option<bool> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(p).ok()?;
    let len = f.metadata().ok()?.len();
    let mut pos = 0u64;
    for _ in 0..64 {
        if pos + 8 > len {
            return None;
        }
        f.seek(SeekFrom::Start(pos)).ok()?;
        let mut h = [0u8; 16];
        f.read_exact(&mut h[..8]).ok()?;
        let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
        let mut head = 8u64;
        if size == 1 {
            f.read_exact(&mut h[8..16]).ok()?;
            size = u64::from_be_bytes(h[8..16].try_into().ok()?);
            head = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < head {
            return None;
        }
        if &h[4..8] == b"moov" {
            let n = (size - head).min(64 << 20) as usize;
            let mut buf = vec![0u8; n];
            f.read_exact(&mut buf).ok()?;
            let mut i = 0;
            while i + 16 <= buf.len() {
                if &buf[i..i + 4] == b"hdlr" && &buf[i + 12..i + 16] == b"vide" {
                    return Some(true);
                }
                i += 1;
            }
            return Some(false);
        }
        pos += size;
    }
    None
}

/// Matroska / WebM: a CodecID element (0x86) whose value starts with "V_" is a video track.
fn mkv_has_video(p: &Path) -> Option<bool> {
    use std::io::Read;
    let mut buf = Vec::new();
    std::fs::File::open(p).ok()?.take(2 << 20).read_to_end(&mut buf).ok()?;
    Some(buf.windows(4).any(|w| w[0] == 0x86 && w[1] & 0x80 != 0 && w[2] == b'V' && w[3] == b'_'))
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Config {
    /// Before 0.3: plain library folders. Moved into `links` (as SFX) on load.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<String>,
    /// Folders elsewhere on disk shown inside one of the sections.
    #[serde(default)]
    pub links: Vec<Link>,
    /// Cue's own library folder (holds the five sections). None = "library" in the home folder.
    #[serde(default)]
    pub library: Option<String>,
    #[serde(default)]
    pub settings: serde_json::Value,
}

/// The five sections, each a folder inside the library folder.
pub const SECTIONS: [&str; 5] = ["SFX", "VFX", "Music", "Discovery", "Archived"];

#[derive(Serialize, Deserialize, Clone)]
pub struct Link {
    pub path: String,
    pub section: String,
}

/// A walked folder: a section folder of the library, or a linked folder shown inside a section.
#[derive(Serialize, Clone)]
pub struct Base {
    /// Tree key: "SFX" or "SFX/<link label>"
    pub key: String,
    pub path: String,
    pub section: &'static str,
    pub link: bool,
    pub missing: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Meta {
    pub size: u64,
    pub mtime: i64,
    pub dur: f64,
    pub sr: u32,
    pub ch: u16,
    pub peaks: Vec<u8>,
    #[serde(default)]
    pub err: Option<String>,
    /// Added in 0.2: entries without it are analysed again.
    #[serde(default)]
    pub loud: Option<f32>,
    #[serde(default)]
    pub peak_db: Option<f32>,
    /// Images and videos: pixel size (videos also fill `dur`).
    #[serde(default)]
    pub w: Option<u32>,
    #[serde(default)]
    pub h: Option<u32>,
}

#[derive(Serialize, Clone)]
pub struct Item {
    pub id: u32,
    /// "audio", "image" or "video"
    pub kind: &'static str,
    /// SFX, VFX, Music, Discovery or Archived
    pub section: &'static str,
    pub path: String,
    /// Folder as shown in the app: "<section>[/<link>]/<sub>/<sub>"
    pub folder: String,
    pub name: String,
    pub ext: String,
    pub size: u64,
    pub mtime: i64,
    /// File lives only in the cloud (OneDrive/Dropbox placeholder); reading it would download it.
    pub cloud: bool,
    pub dur: Option<f64>,
    pub sr: Option<u32>,
    pub ch: Option<u16>,
    pub peaks: Option<Vec<u8>>,
    pub err: Option<String>,
    pub loud: Option<f32>,
    pub peak_db: Option<f32>,
    pub w: Option<u32>,
    pub h: Option<u32>,
    /// Comment left on this asset in Cue (stored in `<base>/_cue/comments.json`).
    pub comment: Option<String>,
    /// Title given in Cue (stored in `<base>/_cue/titles.json`). None = show the file name.
    pub title: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct ScanResult {
    pub items: Vec<Item>,
    pub bases: Vec<Base>,
    /// Every folder (as tree keys), empty ones too, so they can be drop targets.
    pub dirs: Vec<String>,
    pub library: String,
    pub pending: usize,
}

#[derive(Serialize, Clone)]
pub struct Analysed {
    pub id: u32,
    pub dur: Option<f64>,
    pub sr: Option<u32>,
    pub ch: Option<u16>,
    pub peaks: Option<Vec<u8>>,
    pub err: Option<String>,
    pub loud: Option<f32>,
    pub peak_db: Option<f32>,
    pub w: Option<u32>,
    pub h: Option<u32>,
}

#[derive(Serialize, Clone)]
pub struct Progress {
    pub gen: u64,
    pub done: usize,
    pub total: usize,
    pub batch: Vec<Analysed>,
}

pub struct Library {
    pub data_dir: PathBuf,
    pub default_library: PathBuf,
    pub cfg: Mutex<Config>,
    pub cache: Arc<Mutex<HashMap<String, Meta>>>,
    pub gen: Arc<AtomicU64>,
}

fn read_json<T: for<'de> Deserialize<'de>>(p: &Path) -> Option<T> {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

/// Write to a temp file, then rename: a crash never leaves half a file.
pub fn write_json<T: Serialize>(p: &Path, v: &T) -> Result<(), String> {
    let tmp = p.with_extension("tmp");
    let bytes = serde_json::to_vec(v).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, p).map_err(|e| e.to_string())
}

impl Library {
    pub fn load(data_dir: PathBuf) -> Self {
        let mut cfg: Config = read_json(&data_dir.join("config.json")).unwrap_or_default();
        for r in std::mem::take(&mut cfg.roots) {
            if !cfg.links.iter().any(|l| l.path == r) {
                cfg.links.push(Link { path: r, section: "SFX".into() });
            }
        }
        let cache: HashMap<String, Meta> = read_json(&data_dir.join("cache.json")).unwrap_or_default();
        // The home folder holds "data" and "library" side by side ("cue-data" and "Cue Library"
        // before 1.0). Data kept in app-data by older builds has its library inside it.
        let default_library = match (data_dir.file_name().and_then(|n| n.to_str()), data_dir.parent()) {
            (Some("data"), Some(home)) => home.join("library"),
            (Some("cue-data"), Some(home)) => home.join("Cue Library"),
            _ => data_dir.join("Cue Library"),
        };
        let lib = Library { data_dir, default_library, cfg: Mutex::new(cfg), cache: Arc::new(Mutex::new(cache)), gen: Arc::new(AtomicU64::new(0)) };
        let _ = lib.save_config();
        lib
    }

    /// The library folder, with its five section folders (created when missing).
    pub fn library(&self) -> PathBuf {
        let p = self.cfg.lock().unwrap().library.clone().map(PathBuf::from).unwrap_or_else(|| self.default_library.clone());
        for s in SECTIONS {
            let _ = std::fs::create_dir_all(p.join(s));
        }
        p
    }

    pub fn section_dir(&self, s: &str) -> PathBuf {
        self.library().join(s)
    }

    /// Section folders first, then linked folders (labels made unique inside their section).
    pub fn bases(&self) -> Vec<Base> {
        let lib = self.library();
        let links = self.cfg.lock().unwrap().links.clone();
        let mut out: Vec<Base> = SECTIONS.iter().map(|s| Base { key: s.to_string(), path: lib.join(s).to_string_lossy().to_string(), section: s, link: false, missing: false }).collect();
        let mut taken: Vec<String> = Vec::new();
        for s in SECTIONS {
            if let Ok(rd) = std::fs::read_dir(lib.join(s)) {
                for e in rd.flatten() {
                    taken.push(format!("{s}/{}", e.file_name().to_string_lossy()).to_lowercase());
                }
            }
        }
        for l in links {
            let section = SECTIONS.iter().find(|s| s.eq_ignore_ascii_case(&l.section)).copied().unwrap_or("SFX");
            let name = Path::new(&l.path).file_name().map(|s| s.to_string_lossy().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| l.path.trim_end_matches(['\\', '/']).to_string());
            let mut key = format!("{section}/{name}");
            let mut k = 2;
            while taken.contains(&key.to_lowercase()) {
                key = format!("{section}/{name} ({k})");
                k += 1;
            }
            taken.push(key.to_lowercase());
            out.push(Base { key, path: l.path.clone(), section, link: true, missing: !Path::new(&l.path).is_dir() });
        }
        out
    }

    /// Is this path inside the library folder or a linked folder? (Guards every write.)
    pub fn in_scope(&self, p: &Path) -> bool {
        let p = norm(p);
        p.starts_with(norm(&self.library())) || self.bases().iter().any(|b| p.starts_with(norm(Path::new(&b.path))))
    }

    pub fn save_config(&self) -> Result<(), String> {
        let cfg = self.cfg.lock().unwrap().clone();
        write_json(&self.data_dir.join("config.json"), &cfg)
    }

    pub fn save_cache(data_dir: &Path, cache: &Mutex<HashMap<String, Meta>>) {
        let snapshot = cache.lock().unwrap().clone();
        let _ = write_json(&data_dir.join("cache.json"), &snapshot);
    }
}

/// Lower-case, forward-slash-free comparison form of a path (Windows paths are case-insensitive).
pub fn norm(p: &Path) -> PathBuf {
    if cfg!(windows) {
        let s = p.to_string_lossy().replace('/', "\\").to_lowercase();
        PathBuf::from(s.trim_end_matches('\\'))
    } else {
        p.to_path_buf()
    }
}

#[cfg(windows)]
fn is_cloud_only(md: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const OFFLINE: u32 = 0x1000;
    const RECALL_ON_OPEN: u32 = 0x40000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x400000;
    md.file_attributes() & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
}

#[cfg(not(windows))]
fn is_cloud_only(_md: &std::fs::Metadata) -> bool {
    false
}

fn skip_dir(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("_cue") || name.eq_ignore_ascii_case("_Archive") || name.eq_ignore_ascii_case("$RECYCLE.BIN") || name.eq_ignore_ascii_case("System Volume Information")
}

/// Walk every section folder and linked folder. Fast: only directory entries; the one exception is a
/// short header read of MP4 / MKV / WebM files to tell video from audio.
pub type Todo = (u32, PathBuf, u64, i64, &'static str);

pub fn scan(lib: &Library) -> (ScanResult, Vec<Todo>) {
    let bases = lib.bases();
    let library = lib.library();
    let base_norms: Vec<PathBuf> = bases.iter().map(|b| norm(Path::new(&b.path))).collect();
    let cache = lib.cache.lock().unwrap();
    let mut items = Vec::new();
    let mut todo = Vec::new();
    let mut dirs = Vec::new();
    for b in &bases {
        let rp = PathBuf::from(&b.path);
        let label = b.key.clone();
        let section = b.section;
        let comments = read_notes(&rp, COMMENTS);
        let titles = read_notes(&rp, TITLES);
        let walker = walkdir::WalkDir::new(&rp).follow_links(false).into_iter().filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                // a folder that is its own base (a link inside the library) is listed once, under its own key
                return !skip_dir(&e.file_name().to_string_lossy()) && !base_norms.contains(&norm(e.path()));
            }
            true
        });
        for entry in walker.flatten() {
            let p = entry.path();
            let rel = |d: &Path| d.strip_prefix(&rp).ok().map(|d| d.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/")).unwrap_or_default();
            if entry.file_type().is_dir() {
                let r = rel(p);
                dirs.push(if r.is_empty() { label.clone() } else { format!("{label}/{r}") });
                continue;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let ext = match p.extension().and_then(|e| e.to_str()) {
                Some(e) => e.to_ascii_lowercase(),
                None => continue,
            };
            if !AUDIO_EXT.contains(&ext.as_str()) && !IMAGE_EXT.contains(&ext.as_str()) && !VIDEO_EXT.contains(&ext.as_str()) {
                continue;
            }
            let md = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let cloud = is_cloud_only(&md);
            let kind = match kind_of(p, &ext, cloud) {
                Some(k) => k,
                None => continue,
            };
            let size = md.len();
            let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs() as i64).unwrap_or(0);
            let rel_dir = p.parent().map(|d| rel(d)).unwrap_or_default();
            let folder = if rel_dir.is_empty() { label.clone() } else { format!("{}/{}", label, rel_dir) };
            let key = p.to_string_lossy().to_string();
            let id = items.len() as u32;
            let mut it = Item {
                id,
                kind,
                section,
                path: key.clone(),
                folder,
                name: p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                ext,
                size,
                mtime,
                cloud,
                dur: None,
                sr: None,
                ch: None,
                peaks: None,
                err: None,
                loud: None,
                peak_db: None,
                w: None,
                h: None,
                comment: comments.get(&rel_key(&rp, p)).cloned(),
                title: titles.get(&rel_key(&rp, p)).cloned(),
            };
            let audio = kind == "audio";
            let hit = cache.get(&key).filter(|m| m.size == size && m.mtime == mtime && (m.err.is_some() || if audio { m.loud.is_some() } else { m.w.is_some() || m.dur > 0.0 }));
            if let Some(m) = hit {
                if m.err.is_none() {
                    if audio {
                        it.dur = Some(m.dur);
                        it.sr = Some(m.sr);
                        it.ch = Some(m.ch);
                        it.peaks = Some(m.peaks.clone());
                        it.loud = m.loud;
                        it.peak_db = m.peak_db;
                    } else {
                        it.dur = (m.dur > 0.0).then_some(m.dur);
                        it.w = m.w;
                        it.h = m.h;
                    }
                } else {
                    it.err = m.err.clone();
                }
            } else if !cloud {
                todo.push((id, p.to_path_buf(), size, mtime, kind));
            }
            items.push(it);
        }
    }
    let pending = todo.len();
    (ScanResult { items, bases, dirs, library: library.to_string_lossy().to_string(), pending }, todo)
}

/// Analyse files that are not in the cache, on a few low-key threads, and stream
/// the results to the window. A newer scan cancels this one.
pub fn analyse_in_background(app: AppHandle, data_dir: PathBuf, cache: Arc<Mutex<HashMap<String, Meta>>>, gen_counter: Arc<AtomicU64>, gen: u64, todo: Vec<Todo>) {
    if todo.is_empty() {
        return;
    }
    let total = todo.len();
    let todo = Arc::new(todo);
    let next = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicUsize::new(0));
    let out: Arc<Mutex<Vec<Analysed>>> = Arc::new(Mutex::new(Vec::new()));
    let threads = std::thread::available_parallelism().map(|n| (n.get() / 6).clamp(1, 4)).unwrap_or(2);

    let mut handles = Vec::new();
    for _ in 0..threads {
        let (todo, next, done, out, cache, gen_counter) = (todo.clone(), next.clone(), done.clone(), out.clone(), cache.clone(), gen_counter.clone());
        handles.push(std::thread::spawn(move || loop {
            if gen_counter.load(Ordering::SeqCst) != gen {
                return;
            }
            let i = next.fetch_add(1, Ordering::SeqCst);
            if i >= todo.len() {
                return;
            }
            let (id, path, size, mtime, kind) = &todo[i];
            let key = path.to_string_lossy().to_string();
            if *kind != "audio" {
                let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                let a = match crate::media::probe(path, kind, &ext) {
                    Ok(v) => {
                        cache.lock().unwrap().insert(key, Meta { size: *size, mtime: *mtime, dur: v.dur.unwrap_or(0.0), sr: 0, ch: 0, peaks: vec![], err: None, loud: None, peak_db: None, w: v.w, h: v.h });
                        Analysed { id: *id, dur: v.dur, sr: None, ch: None, peaks: None, err: None, loud: None, peak_db: None, w: v.w, h: v.h }
                    }
                    Err(e) => {
                        cache.lock().unwrap().insert(key, Meta { size: *size, mtime: *mtime, dur: 0.0, sr: 0, ch: 0, peaks: vec![], err: Some(e.clone()), loud: None, peak_db: None, w: None, h: None });
                        Analysed { id: *id, dur: None, sr: None, ch: None, peaks: None, err: Some(e), loud: None, peak_db: None, w: None, h: None }
                    }
                };
                out.lock().unwrap().push(a);
                done.fetch_add(1, Ordering::SeqCst);
                continue;
            }
            let a = match audio::analyze(path) {
                Ok(a) => {
                    cache.lock().unwrap().insert(key, Meta { size: *size, mtime: *mtime, dur: a.dur, sr: a.sr, ch: a.ch, peaks: a.peaks.clone(), err: None, loud: Some(a.loud), peak_db: Some(a.peak_db), w: None, h: None });
                    Analysed { id: *id, dur: Some(a.dur), sr: Some(a.sr), ch: Some(a.ch), peaks: Some(a.peaks), err: None, loud: Some(a.loud), peak_db: Some(a.peak_db), w: None, h: None }
                }
                Err(e) => {
                    cache.lock().unwrap().insert(key, Meta { size: *size, mtime: *mtime, dur: 0.0, sr: 0, ch: 0, peaks: vec![], err: Some(e.clone()), loud: None, peak_db: None, w: None, h: None });
                    Analysed { id: *id, dur: None, sr: None, ch: None, peaks: None, err: Some(e), loud: None, peak_db: None, w: None, h: None }
                }
            };
            out.lock().unwrap().push(a);
            done.fetch_add(1, Ordering::SeqCst);
        }));
    }

    // Reporter: sends batches every 150 ms, saves the cache every 10 s and at the end.
    std::thread::spawn(move || {
        let mut last_save = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(150));
            let finished = handles.iter().all(|h| h.is_finished());
            let batch: Vec<Analysed> = std::mem::take(&mut *out.lock().unwrap());
            let cancelled = gen_counter.load(Ordering::SeqCst) != gen;
            if !batch.is_empty() && !cancelled {
                let _ = app.emit("analysis", Progress { gen, done: done.load(Ordering::SeqCst), total, batch });
            }
            if last_save.elapsed() > Duration::from_secs(10) {
                Library::save_cache(&data_dir, &cache);
                last_save = Instant::now();
            }
            if finished {
                Library::save_cache(&data_dir, &cache);
                if !cancelled {
                    let _ = app.emit("analysis", Progress { gen, done: done.load(Ordering::SeqCst), total, batch: vec![] });
                }
                return;
            }
        }
    });
}

// ---------- AI index: plain files any AI tool can read ----------

const GUIDE: &str = "# How this library is organised

Notes for people and AI assistants using this library. Cue creates this file once and never changes it: edit it freely.

## Folders
- (folder): what goes in it, when to use it

## Naming
- (how files are named, e.g. category_description_variation)

## Notes
- New/ holds assets that have not been sorted yet.
";

fn md_escape(s: &str) -> String {
    s.replace('|', "\\|")
}

fn fmt_dur(d: Option<f64>) -> String {
    match d {
        Some(d) if d < 60.0 => format!("{d:.2} s"),
        Some(d) => format!("{}:{:05.2}", (d / 60.0).floor() as u64, d % 60.0),
        None => "-".into(),
    }
}

/// Write `<folder>/_cue/INDEX.md` + `index.json` for every section and linked folder, create a
/// `GUIDE.md` once, and a combined `LIBRARY.md` (library folder + data folder) that points at them.
// ---------- comments and titles ----------
// One small file per kind per section / linked folder: `<folder>/_cue/comments.json` and
// `<folder>/_cue/titles.json`, each a flat map { "sub/folder/file.wav": "text" } with paths
// relative to that folder, so they stay valid when the whole library is moved. Cue copies
// them into INDEX.md, index.json and COMMENTS.md, so an AI tool never has to look for them.

pub const COMMENTS: &str = "comments";
pub const TITLES: &str = "titles";

pub fn notes_file(base: &Path, kind: &str) -> PathBuf {
    base.join("_cue").join(format!("{kind}.json"))
}

pub fn read_notes(base: &Path, kind: &str) -> BTreeMap<String, String> {
    read_json(&notes_file(base, kind)).unwrap_or_default()
}

fn write_notes(base: &Path, kind: &str, map: &BTreeMap<String, String>) -> Result<(), String> {
    let f = notes_file(base, kind);
    if map.is_empty() {
        if f.exists() {
            std::fs::remove_file(&f).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    std::fs::create_dir_all(f.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = f.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

/// "sub/folder/file.wav": the path below `base`, with forward slashes.
pub fn rel_key(base: &Path, p: &Path) -> String {
    p.strip_prefix(base).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/")).unwrap_or_default()
}

impl Library {
    /// The section folder or linked folder a file belongs to (the deepest one that holds it).
    pub fn base_of(&self, p: &Path) -> Option<PathBuf> {
        let n = norm(p);
        self.bases().into_iter().map(|b| PathBuf::from(b.path)).filter(|b| n.starts_with(norm(b))).max_by_key(|b| b.as_os_str().len())
    }

    /// Set a comment or title (empty text removes it).
    pub fn set_note(&self, kind: &str, p: &Path, text: &str) -> Result<(), String> {
        let base = self.base_of(p).ok_or("That file is not part of the library.")?;
        let mut map = read_notes(&base, kind);
        let key = rel_key(&base, p);
        let text = text.trim();
        if text.is_empty() {
            map.remove(&key);
        } else {
            map.insert(key, text.to_string());
        }
        write_notes(&base, kind, &map)
    }

    /// Remove a file's comment or title and hand it back (moves carry it to the new place).
    pub fn take_note(&self, kind: &str, p: &Path) -> Option<String> {
        let base = self.base_of(p)?;
        let mut map = read_notes(&base, kind);
        let c = map.remove(&rel_key(&base, p))?;
        let _ = write_notes(&base, kind, &map);
        Some(c)
    }

    /// A moved file keeps its comment and title.
    pub fn carry_notes(&self, from: &Path, to: &Path) {
        for kind in [COMMENTS, TITLES] {
            if let Some(c) = self.take_note(kind, from) {
                let _ = self.set_note(kind, to, &c);
            }
        }
    }

    /// A recycled file takes its comment and title with it.
    pub fn drop_notes(&self, p: &Path) {
        for kind in [COMMENTS, TITLES] {
            self.take_note(kind, p);
        }
    }
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn write_index(lib: &Library) -> Result<usize, String> {
    let (res, _) = scan(lib);
    let favs: Vec<String> = lib.cfg.lock().unwrap().settings.get("favs").and_then(|f| f.as_object()).map(|o| o.keys().cloned().collect()).unwrap_or_default();
    let bases = res.bases.clone();
    let mut written = 0;
    let mut top = String::from("# Cue asset library\n\nSections: SFX (sound effects), VFX (images and video), Music, Discovery (new, not sorted yet), Archived (kept but not in use).\nEvery section folder and linked folder has a `_cue` folder with:\n- `INDEX.md`: every asset by folder (kind, length, loudness, peak, format)\n- `index.json`: the same as data\n- `GUIDE.md`: the owner's notes on how the library is organised. Read it first.\n- `comments.json` (only where there are comments): the owner's comments on single assets, keyed by path below that folder.\n- `titles.json` (only where there are titles): titles the owner gave single assets; otherwise the file name is the title.\n\n`COMMENTS.md` next to this file lists every comment with the asset's full path, so you don't need to search for them. Comments are also in the `comment` column of every INDEX.md.\n\nFolders:\n");
    for b in &bases {
        if b.missing {
            continue;
        }
        let bn = norm(Path::new(&b.path));
        let items: Vec<&Item> = res.items.iter().filter(|i| norm(Path::new(&i.path)).starts_with(&bn) && (b.link || !res.bases.iter().any(|o| o.link && norm(Path::new(&i.path)).starts_with(norm(Path::new(&o.path)))))).collect();
        let dir = Path::new(&b.path).join("_cue");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let guide = dir.join("GUIDE.md");
        if !guide.exists() {
            let _ = std::fs::write(&guide, GUIDE);
        }
        // JSON
        let json: Vec<serde_json::Value> = items
            .iter()
            .map(|i| {
                serde_json::json!({
                    "path": i.path, "folder": i.folder, "name": i.name, "ext": i.ext, "kind": i.kind,
                    "duration_s": i.dur.map(|d| (d * 1000.0).round() / 1000.0), "sample_rate": i.sr, "channels": i.ch,
                    "loudness_lufs": i.loud, "peak_dbfs": i.peak_db, "width": i.w, "height": i.h, "size_bytes": i.size,
                    "favourite": favs.contains(&i.path), "cloud_only": i.cloud, "section": i.section, "comment": i.comment,
                    "title": i.title.clone().unwrap_or_else(|| i.name.clone())
                })
            })
            .collect();
        write_json(&dir.join("index.json"), &serde_json::json!({ "folder": b.path, "section": b.section, "key": b.key, "items": json }))?;
        // Markdown, grouped by folder
        let audio = items.iter().filter(|i| i.kind == "audio").count();
        let mut md = format!(
            "# {} - asset index\n\nWritten by Cue; rewritten after every scan, so don't edit it (put notes in GUIDE.md).\nRoot: `{}`\n{} assets: {} audio, {} images, {} videos.\n\n`loudness` = integrated loudness (EBU R128, LUFS). `peak` = sample peak in dBFS.\n",
            b.key, b.path, items.len(), audio,
            items.iter().filter(|i| i.kind == "image").count(),
            items.iter().filter(|i| i.kind == "video").count()
        );
        let mut folder = "";
        for i in &items {
            if i.folder != folder {
                folder = &i.folder;
                let rel = folder.splitn(2, '/').nth(1).unwrap_or("");
                md += &format!("\n## {}\n`{}`\n\n| name | title | kind | length | loudness | peak | format | comment |\n|---|---|---|---|---|---|---|---|\n", if rel.is_empty() { "(root)" } else { rel }, Path::new(&i.path).parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default());
            }
            let f = Path::new(&i.path).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            let fav = if favs.contains(&i.path) { " ★" } else { "" };
            let fmt = match (i.sr, i.ch, i.w, i.h) {
                (Some(sr), Some(ch), _, _) => format!("{} {}k {}", i.ext, sr / 1000, if ch == 1 { "mono".into() } else if ch == 2 { "stereo".into() } else { format!("{ch}ch") }),
                (_, _, Some(w), Some(h)) => format!("{} {w}×{h}{}", i.ext, if h > w { " portrait" } else if h == w { " square" } else { "" }),
                _ => i.ext.clone(),
            };
            md += &format!(
                "| {}{} | {} | {} | {} | {} | {} | {} | {} |\n",
                md_escape(&f), fav, i.title.as_deref().map(|t| md_escape(&one_line(t))).unwrap_or_default(), i.kind, fmt_dur(i.dur),
                i.loud.map(|l| format!("{l:.1}")).unwrap_or_else(|| "-".into()),
                i.peak_db.map(|l| format!("{l:.1}")).unwrap_or_else(|| "-".into()),
                fmt,
                i.comment.as_deref().map(|c| md_escape(&one_line(c))).unwrap_or_default()
            );
        }
        std::fs::write(dir.join("INDEX.md"), md).map_err(|e| e.to_string())?;
        top += &format!("- {}{}: `{}` ({} assets) -> `{}`\n", b.key, if b.link { " (linked)" } else { "" }, b.path, items.len(), dir.join("INDEX.md").display());
        written += 1;
    }
    // every comment in one place, with full paths
    let mut cm = String::from("# Comments on assets\n\nWritten by Cue from the comments left on single assets (the owner's notes: what it is, where it worked, how to use it).\nOne line per asset: full path, then the comment. Edit comments in Cue; this file is rewritten.\n");
    let mut n_comments = 0;
    for s in SECTIONS {
        let mut lines: Vec<String> = res.items.iter().filter(|i| i.section == s && i.comment.is_some()).map(|i| format!("- `{}`: {}\n", i.path, one_line(i.comment.as_deref().unwrap_or("")))).collect();
        if !lines.is_empty() {
            n_comments += lines.len();
            lines.sort();
            cm += &format!("\n## {s}\n");
            cm += &lines.concat();
        }
    }
    if n_comments == 0 {
        cm += "\n(no comments yet)\n";
    }
    let _ = std::fs::write(Path::new(&res.library).join("COMMENTS.md"), &cm);
    let _ = std::fs::write(lib.data_dir.join("COMMENTS.md"), &cm);
    let _ = std::fs::write(Path::new(&res.library).join("LIBRARY.md"), &top);
    std::fs::write(lib.data_dir.join("LIBRARY.md"), top).map_err(|e| e.to_string())?;
    Ok(written)
}
