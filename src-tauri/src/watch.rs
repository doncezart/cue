//! Live folders: watch the library folder and every linked folder, and tell the window
//! ("fs-changed") when files or folders appear, disappear or are renamed outside Cue
//! (Explorer, a download, another app). Cue's own `_cue` index files are ignored, so
//! writing them never sets off another scan.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

pub struct Watch {
    tx: Sender<()>,
    current: Mutex<(Vec<PathBuf>, Option<RecommendedWatcher>)>,
}

impl Watch {
    /// One thread gathers bursts of changes (a big copy is hundreds of events) into one
    /// "fs-changed" after things go quiet for half a second, or every 3 s during a long copy.
    pub fn start(app: AppHandle) -> Watch {
        let (tx, rx) = channel::<()>();
        std::thread::spawn(move || {
            while rx.recv().is_ok() {
                let first = Instant::now();
                while rx.recv_timeout(Duration::from_millis(500)).is_ok() {
                    if first.elapsed() > Duration::from_secs(3) {
                        break;
                    }
                }
                let _ = app.emit("fs-changed", ());
            }
        });
        Watch { tx, current: Mutex::new((Vec::new(), None)) }
    }

    /// Watch these folders (recursively). Called after every scan; does nothing when they haven't changed.
    pub fn set(&self, roots: Vec<PathBuf>) {
        let mut cur = self.current.lock().unwrap();
        if cur.0 == roots && cur.1.is_some() {
            return;
        }
        let tx = self.tx.clone();
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if let Ok(ev) = res {
                if relevant(&ev) {
                    let _ = tx.send(());
                }
            }
        });
        let mut w = match watcher {
            Ok(w) => w,
            Err(_) => {
                *cur = (roots, None);
                return;
            }
        };
        for r in &roots {
            // a folder that can't be watched (unplugged drive, network share) is just not live
            let _ = w.watch(r, RecursiveMode::Recursive);
        }
        *cur = (roots, Some(w));
    }
}

fn relevant(ev: &Event) -> bool {
    let kind_ok = match ev.kind {
        EventKind::Create(_) | EventKind::Remove(_) => true,
        EventKind::Modify(ModifyKind::Metadata(_)) => false,
        EventKind::Modify(_) => true,
        _ => false,
    };
    kind_ok && ev.paths.iter().any(|p| !ignored(p))
}

/// Cue's own bookkeeping files, temp files and Office-style lock files.
fn ignored(p: &Path) -> bool {
    if p.components().any(|c| c.as_os_str().eq_ignore_ascii_case("_cue")) {
        return true;
    }
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    name == "library.md" || name == "comments.md" || name.ends_with(".tmp") || name.starts_with("~$") || name == "desktop.ini" || name == "thumbs.db" || name.ends_with(".crdownload") || name.ends_with(".part")
}
