mod audio;
mod media;
mod library;
mod setup;
mod editor;
mod watch;

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use library::{Config, Library, ScanResult};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

#[tauri::command]
fn get_config(lib: State<Library>) -> Config {
    lib.cfg.lock().unwrap().clone()
}

#[tauri::command]
fn set_settings(lib: State<Library>, settings: serde_json::Value) -> Result<(), String> {
    lib.cfg.lock().unwrap().settings = settings;
    lib.save_config()
}

/// Link folders from elsewhere on disk into a section (files stay where they are).
/// A dropped file links its folder. Folders already inside the library are ignored.
#[tauri::command]
fn add_links(lib: State<Library>, paths: Vec<String>, section: String) -> Result<Config, String> {
    let section = library::SECTIONS.iter().find(|s| s.eq_ignore_ascii_case(&section)).copied().ok_or("unknown section")?;
    let libdir = library::norm(&lib.library());
    {
        let mut cfg = lib.cfg.lock().unwrap();
        for p in paths {
            let pb = PathBuf::from(&p);
            let dir = if pb.is_dir() { pb } else if pb.is_file() { pb.parent().map(Path::to_path_buf).unwrap_or(pb) } else { continue };
            let n = library::norm(&dir);
            if n.starts_with(&libdir) || libdir.starts_with(&n) {
                continue;
            }
            let inside_existing = cfg.links.iter().any(|l| n.starts_with(library::norm(Path::new(&l.path))));
            if !inside_existing {
                cfg.links.push(library::Link { path: dir.to_string_lossy().to_string(), section: section.to_string() });
            }
        }
    }
    lib.save_config()?;
    Ok(lib.cfg.lock().unwrap().clone())
}

/// Unlink a folder (nothing on disk changes).
#[tauri::command]
fn remove_link(lib: State<Library>, path: String) -> Result<Config, String> {
    lib.cfg.lock().unwrap().links.retain(|l| l.path != path);
    lib.save_config()?;
    Ok(lib.cfg.lock().unwrap().clone())
}

/// List every sound now; files missing from the cache are analysed afterwards
/// and arrive as "analysis" events.
#[tauri::command]
async fn scan(app: AppHandle) -> Result<(ScanResult, u64), String> {
    let lib = app.state::<Library>();
    let gen = lib.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let (res, todo) = library::scan(&lib);
    // keep watching exactly the folders this scan read
    let mut roots = vec![PathBuf::from(&res.library)];
    roots.extend(res.bases.iter().filter(|b| b.link && !b.missing).map(|b| PathBuf::from(&b.path)));
    app.state::<watch::Watch>().set(roots);
    library::analyse_in_background(app.clone(), lib.data_dir.clone(), lib.cache.clone(), lib.gen.clone(), gen, todo);
    Ok((res, gen))
}

/// WAV copy of a file the WebView can't decode itself (AIFF, ALAC, ...), kept in the data folder.
#[tauri::command]
async fn preview_wav(app: AppHandle, path: String) -> Result<String, String> {
    let lib = app.state::<Library>();
    let src = PathBuf::from(&path);
    let md = std::fs::metadata(&src).map_err(|e| e.to_string())?;
    let mtime = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let key = format!("{:016x}", fnv(&format!("{path}|{}|{mtime}", md.len())));
    let dst = lib.data_dir.join("previews").join(format!("{key}.wav"));
    if !dst.exists() {
        let (s, d) = (src.clone(), dst.clone());
        tauri::async_runtime::spawn_blocking(move || audio::to_wav(&s, &d)).await.map_err(|e| e.to_string())??;
    }
    Ok(dst.to_string_lossy().to_string())
}

fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Drag files out of the app into Premiere, Explorer, a DAW: a real OS file drag.
#[tauri::command]
fn start_drag(window: WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.exists()).collect();
    if files.is_empty() {
        return Err("file not found".into());
    }
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            let icon = drag::Image::Raw(include_bytes!("../icons/drag.png").to_vec());
            let w2 = w.clone();
            if let Err(e) = drag::start_drag(&w, drag::DragItem::Files(files), icon, move |_result, _cursor| {
                let _ = w2.emit("drag-end", ());
            }, drag::Options::default()) {
                eprintln!("drag failed: {e}");
            }
        })
        .map_err(|e| e.to_string())
}

/// Show the file in Explorer (or the file manager on Linux).
#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer reads `/select,"C:\a b\c.wav"`; Rust's own quoting of the whole argument
        // breaks paths with spaces (Explorer then opens Documents instead).
        std::process::Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.replace('/', "\\"))).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let dir = Path::new(&path).parent().map(Path::to_path_buf).unwrap_or_default();
        std::process::Command::new("xdg-open").arg(dir).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn data_folder(lib: State<Library>) -> String {
    lib.data_dir.to_string_lossy().to_string()
}

// ---------- Discovery and sorting: the only commands that write files ----------

fn is_media(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).map_or(false, |e| {
        library::AUDIO_EXT.contains(&e.as_str()) || library::IMAGE_EXT.contains(&e.as_str()) || library::VIDEO_EXT.contains(&e.as_str())
    })
}

/// "name.wav" in dir, or "name (2).wav", "name (3).wav"... if taken. Never overwrites.
pub(crate) fn unique_dest(dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let fp = Path::new(file_name);
    let stem = fp.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = fp.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..).map(|k| dir.join(format!("{stem} ({k}){ext}"))).find(|p| !p.exists()).unwrap()
}

#[derive(serde::Serialize, Default)]
struct FileOps {
    done: usize,
    skipped: usize,
    errors: Vec<String>,
    /// new paths, in the order of the sources that worked
    paths: Vec<String>,
}

/// Copy dropped files (and the media inside dropped folders, keeping their folder
/// structure) into Discovery, or into `dest` (a library folder). The originals are left where they are.
#[tauri::command]
async fn import_files(app: AppHandle, paths: Vec<String>, dest: Option<String>) -> Result<FileOps, String> {
    let lib = app.state::<Library>();
    let inbox = match dest {
        Some(d) => {
            let d = PathBuf::from(d);
            if !d.is_dir() || !lib.in_scope(&d) {
                return Err("That folder is not part of the library.".into());
            }
            d
        }
        None => lib.section_dir("Discovery"),
    };
    let inbox_n = library::norm(&inbox);
    tauri::async_runtime::spawn_blocking(move || {
        let mut ops = FileOps::default();
        let copy_one = |src: &Path, dir: &Path, ops: &mut FileOps| {
            if library::norm(src).starts_with(&inbox_n) {
                ops.skipped += 1; // already in that folder
                return;
            }
            if let Err(e) = std::fs::create_dir_all(dir) {
                ops.errors.push(format!("{}: {e}", dir.display()));
                return;
            }
            let dst = unique_dest(dir, src.file_name().unwrap_or_default());
            match std::fs::copy(src, &dst) {
                Ok(_) => {
                    ops.done += 1;
                    ops.paths.push(dst.to_string_lossy().to_string());
                }
                Err(e) => ops.errors.push(format!("{}: {e}", src.display())),
            }
        };
        for p in paths {
            let src = PathBuf::from(&p);
            if src.is_dir() {
                let base = src.parent().map(Path::to_path_buf).unwrap_or_else(|| src.clone());
                for e in walkdir::WalkDir::new(&src).into_iter().flatten() {
                    if e.file_type().is_file() && is_media(e.path()) {
                        let rel_dir = e.path().parent().and_then(|d| d.strip_prefix(&base).ok()).map(Path::to_path_buf).unwrap_or_default();
                        copy_one(e.path(), &inbox.join(rel_dir), &mut ops);
                    }
                }
            } else if src.is_file() && is_media(&src) {
                copy_one(&src, &inbox, &mut ops);
            } else {
                ops.skipped += 1;
            }
        }
        ops
    })
    .await
    .map_err(|e| e.to_string())
}

/// Move files into a folder of the library (or back into Discovery). Same drive = rename;
/// across drives = copy, then remove the source only once the copy is complete.
#[tauri::command]
async fn move_items(app: AppHandle, paths: Vec<String>, dest: String) -> Result<FileOps, String> {
    let lib = app.state::<Library>();
    let dest = PathBuf::from(&dest);
    if !dest.is_dir() || !lib.in_scope(&dest) {
        return Err("That folder is not part of the library.".into());
    }
    let mut ops = FileOps::default();
    for p in paths {
        let src = PathBuf::from(&p);
        if !src.is_file() || !lib.in_scope(&src) {
            ops.errors.push(format!("{p}: not a library file"));
            continue;
        }
        if src.parent().map(library::norm) == Some(library::norm(&dest)) {
            ops.skipped += 1;
            ops.paths.push(p);
            continue;
        }
        let dst = unique_dest(&dest, src.file_name().unwrap_or_default());
        let moved = std::fs::rename(&src, &dst).or_else(|_| {
            let len = std::fs::metadata(&src)?.len();
            std::fs::copy(&src, &dst).and_then(|n| {
                if n == len {
                    std::fs::remove_file(&src)
                } else {
                    let _ = std::fs::remove_file(&dst);
                    Err(std::io::Error::new(std::io::ErrorKind::Other, "incomplete copy"))
                }
            })
        });
        match moved {
            Ok(()) => {
                // the comment and title travel with the file
                lib.carry_notes(&src, &dst);
                // keep the analysis: same file, new path
                let mut c = lib.cache.lock().unwrap();
                if let Some(m) = c.remove(&p) {
                    c.insert(dst.to_string_lossy().to_string(), m);
                }
                ops.done += 1;
                ops.paths.push(dst.to_string_lossy().to_string());
            }
            Err(e) => ops.errors.push(format!("{}: {e}", src.display())),
        }
    }
    Library::save_cache(&lib.data_dir, &lib.cache);
    Ok(ops)
}

/// Send files to the Recycle Bin (never a permanent delete).
#[tauri::command]
fn recycle_items(lib: State<Library>, paths: Vec<String>) -> Result<FileOps, String> {
    let mut ops = FileOps::default();
    let ok: Vec<PathBuf> = paths.iter().map(PathBuf::from).filter(|p| p.is_file() && lib.in_scope(p)).collect();
    ops.skipped = paths.len() - ok.len();
    trash::delete_all(&ok).map_err(|e| e.to_string())?;
    for p in &ok {
        lib.drop_notes(p);
    }
    ops.done = ok.len();
    Ok(ops)
}

/// New sub-folder inside a library or linked folder.
#[tauri::command]
fn make_dir(lib: State<Library>, parent: String, name: String) -> Result<String, String> {
    let clean: String = name.chars().filter(|c| !r#"\/:*?"<>|"#.contains(*c) && !c.is_control()).collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    if clean.is_empty() {
        return Err("Folder name is empty.".into());
    }
    let parent = PathBuf::from(parent);
    if !parent.is_dir() || !lib.in_scope(&parent) {
        return Err("That folder is not part of the library.".into());
    }
    let p = parent.join(clean);
    std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    Ok(p.to_string_lossy().to_string())
}

/// Use another folder as the library (None = back to "library" in the home folder).
/// Nothing is moved; the five section folders are created there if missing.
#[tauri::command]
fn set_library(lib: State<Library>, path: Option<String>) -> Result<String, String> {
    lib.cfg.lock().unwrap().library = path;
    lib.save_config()?;
    Ok(lib.library().to_string_lossy().to_string())
}

/// Leave a comment on an asset (empty text removes it). Stored in `<section or linked folder>/_cue/comments.json`.
#[tauri::command]
fn set_comment(lib: State<Library>, path: String, text: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_file() || !lib.in_scope(&p) {
        return Err("That file is not part of the library.".into());
    }
    lib.set_note(library::COMMENTS, &p, &text)
}

/// Give an asset a title (empty text = back to the file name). Stored in `<section or linked folder>/_cue/titles.json`.
#[tauri::command]
fn set_title(lib: State<Library>, path: String, text: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_file() || !lib.in_scope(&p) {
        return Err("That file is not part of the library.".into());
    }
    let name = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    // a title that is just the file name is no title
    lib.set_note(library::TITLES, &p, if text.trim() == name { "" } else { &text })
}

/// Save the sound of a video as its own WAV in `dest` (a library folder), or in Discovery.
/// The video is left as it is; a title given to it goes to the new file too.
#[tauri::command]
async fn extract_audio(app: AppHandle, path: String, dest: Option<String>) -> Result<String, String> {
    let lib = app.state::<Library>();
    let src = PathBuf::from(&path);
    if !src.is_file() || !lib.in_scope(&src) {
        return Err("That file is not part of the library.".into());
    }
    let dir = match dest {
        Some(d) => {
            let d = PathBuf::from(d);
            if !d.is_dir() || !lib.in_scope(&d) {
                return Err("That folder is not part of the library.".into());
            }
            d
        }
        None => lib.section_dir("Discovery"),
    };
    let stem = src.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "sound".into());
    let dst = unique_dest(&dir, std::ffi::OsStr::new(&format!("{stem}.wav")));
    let (s, d) = (src.clone(), dst.clone());
    tauri::async_runtime::spawn_blocking(move || audio::extract_wav(&s, &d)).await.map_err(|e| e.to_string())??;
    if let Some(base) = lib.base_of(&src) {
        if let Some(t) = library::read_notes(&base, library::TITLES).get(&library::rel_key(&base, &src)) {
            let _ = lib.set_note(library::TITLES, &dst, t);
        }
    }
    Ok(dst.to_string_lossy().to_string())
}

/// Rewrite the `_cue` index files (INDEX.md, index.json; GUIDE.md once) in every library folder.
#[tauri::command]
async fn write_index(app: AppHandle) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || library::write_index(&app.state::<Library>())).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    #[cfg(windows)]
    let cmd = "explorer";
    #[cfg(not(windows))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd).arg(path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            setup::cleanup_old_exe();
            // First run: nothing is written until the setup screen is done. Until then the
            // app runs on a throwaway data folder in temp.
            let found = setup::find_data_dir(app.handle());
            let needed = found.is_none();
            let dir = found.unwrap_or_else(|| std::env::temp_dir().join("cue-setup"));
            let _ = std::fs::create_dir_all(&dir);
            app.manage(Library::load(dir));
            app.manage(setup::SetupState { needed });
            app.manage(watch::Watch::start(app.handle().clone()));
            app.manage(editor::Editor::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_config, set_settings, add_links, remove_link, scan, preview_wav, start_drag, reveal, data_folder, import_files, move_items, recycle_items, make_dir, set_library, open_folder, write_index, set_comment, set_title, extract_audio, setup::setup_info, setup::finish_setup, editor::editor_open, editor::editor_peaks, editor::editor_export, editor::editor_close])
        .run(tauri::generate_context!())
        .expect("error while running Cue");
}
