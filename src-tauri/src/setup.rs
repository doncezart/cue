//! First run: decide where Cue lives. The chosen "home" folder holds the program data
//! (`data`) and, unless another folder is picked, the library (`library`).
//! Copies set up before 1.0 used `cue-data` and `Cue Library`; those still load as they are.
//! The setup screen is the first step of what will become the tutorial.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::library::{self, Config};

const DATA: &str = "data";
const LIB: &str = "library";
/// Folder names before 1.0, still found on start.
const OLD_DATA: &str = "cue-data";

pub struct SetupState {
    pub needed: bool,
}

/// Written to app-data only when Cue.exe stays outside its home folder.
#[derive(Serialize, Deserialize)]
struct Pointer {
    home: String,
}

fn pointer_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|d| d.join("home.json"))
}

fn has_config(d: &Path) -> bool {
    d.join("config.json").is_file()
}

/// The data folder inside a home folder: `data`, or `cue-data` from before 1.0.
fn home_data(home: &Path) -> Option<PathBuf> {
    [DATA, OLD_DATA].iter().map(|n| home.join(n)).find(|d| has_config(d))
}

/// Where the program data lives, or None on a first run (then the setup screen shows).
pub fn find_data_dir(app: &AppHandle) -> Option<PathBuf> {
    // 1. data beside the exe: portable, installed, or moved into its home folder.
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        if let Some(d) = home_data(&dir) {
            return Some(d);
        }
    }
    // 2. A home folder chosen in setup while Cue.exe stayed where it was.
    if let Some(ptr) = pointer_file(app).and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Pointer>(&b).ok()) {
        if let Some(d) = home_data(Path::new(&ptr.home)) {
            return Some(d);
        }
    }
    // 3. Builds before setup existed fell back to app-data when the exe folder was read-only.
    if let Ok(d) = app.path().app_local_data_dir() {
        if has_config(&d) {
            return Some(d);
        }
    }
    None
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => library::norm(a) == library::norm(b),
    }
}

fn writable(dir: &Path) -> bool {
    let probe = dir.join(".cue-write-test");
    let ok = std::fs::write(&probe, b"ok").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

#[derive(Serialize)]
pub struct SetupInfo {
    needed: bool,
    exe: String,
    exe_dir: String,
    portable_ok: bool,
    install_dir: String,
}

#[tauri::command]
pub fn setup_info(state: State<SetupState>) -> SetupInfo {
    let exe = std::env::current_exe().unwrap_or_default();
    let exe_dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let install_dir = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Programs").join("Cue")).unwrap_or_default();
    SetupInfo {
        needed: state.needed,
        exe: exe.to_string_lossy().into(),
        portable_ok: writable(&exe_dir),
        exe_dir: exe_dir.to_string_lossy().into(),
        install_dir: install_dir.to_string_lossy().into(),
    }
}

/// Make the home folder (data + library), optionally copy Cue.exe into it and add shortcuts,
/// then start Cue again from its new place. The old exe is deleted by the new one (see cleanup_old_exe).
#[tauri::command]
pub fn finish_setup(app: AppHandle, home: String, library: Option<String>, move_exe: bool, start_menu: bool, desktop: bool) -> Result<(), String> {
    let home = PathBuf::from(home.trim());
    if !home.is_absolute() {
        return Err("Pick a full folder path.".into());
    }
    let data = home.join(DATA);
    std::fs::create_dir_all(&data).map_err(|e| format!("Cannot make {}: {e}", data.display()))?;
    if !writable(&data) {
        return Err(format!("Cue cannot write to {}. Pick another folder.", home.display()));
    }

    let custom_lib = library.map(|l| PathBuf::from(l.trim())).filter(|p| p.is_absolute() && !same_dir(p, &home.join(LIB)));
    let lib_dir = custom_lib.clone().unwrap_or_else(|| home.join(LIB));
    for s in library::SECTIONS {
        std::fs::create_dir_all(lib_dir.join(s)).map_err(|e| format!("Cannot make the library folder {}: {e}", lib_dir.display()))?;
    }
    let cfg = Config { library: custom_lib.map(|p| p.to_string_lossy().into()), ..Default::default() };
    library::write_json(&data.join("config.json"), &cfg)?;

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let target = if move_exe && !same_dir(&exe_dir, &home) {
        let t = home.join("Cue.exe");
        std::fs::copy(&exe, &t).map_err(|e| format!("Cannot copy Cue.exe into {}: {e}", home.display()))?;
        t
    } else {
        exe.clone()
    };

    // Cue.exe outside its home finds the data through a small pointer file in app-data.
    // A portable or installed copy needs none, so it leaves nothing behind elsewhere.
    let ptr = pointer_file(&app);
    if !target.parent().is_some_and(|p| same_dir(p, &home)) {
        let p = ptr.ok_or("No app-data folder to remember the home folder in")?;
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        library::write_json(&p, &Pointer { home: home.to_string_lossy().into() })?;
    } else if let Some(p) = ptr {
        let _ = std::fs::remove_file(p);
    }

    // Shortcuts are a nicety: a failure doesn't stop setup.
    if start_menu {
        if let Some(d) = std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Start Menu\Programs")) {
            let _ = shortcut(&d.join("Cue.lnk"), &target);
        }
    }
    if desktop {
        if let Ok(d) = app.path().desktop_dir() {
            let _ = shortcut(&d.join("Cue.lnk"), &target);
        }
    }

    let mut cmd = std::process::Command::new(&target);
    if target != exe {
        cmd.arg("--cleanup").arg(&exe);
    }
    if let Some(d) = target.parent() {
        cmd.current_dir(d);
    }
    cmd.spawn().map_err(|e| format!("Cannot start {}: {e}", target.display()))?;
    app.exit(0);
    Ok(())
}

#[cfg(windows)]
fn shortcut(lnk: &Path, target: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let dir = target.parent().unwrap_or(Path::new("."));
    // Paths go in through environment variables, so no quoting can break the script.
    let ok = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CUE_LNK);$s.TargetPath=$env:CUE_EXE;$s.WorkingDirectory=$env:CUE_DIR;$s.IconLocation=$env:CUE_EXE+',0';$s.Save()",
        ])
        .env("CUE_LNK", lnk)
        .env("CUE_EXE", target)
        .env("CUE_DIR", dir)
        .creation_flags(0x0800_0000) // no console window
        .status()
        .map_err(|e| e.to_string())?
        .success();
    if ok { Ok(()) } else { Err("shortcut failed".into()) }
}

#[cfg(not(windows))]
fn shortcut(_lnk: &Path, _target: &Path) -> Result<(), String> {
    Ok(())
}

/// A copy started by setup gets `--cleanup <old exe>`: delete the old exe once its process has quit.
pub fn cleanup_old_exe() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let Some(i) = args.iter().position(|a| a == "--cleanup") else { return };
    let Some(old) = args.get(i + 1).map(PathBuf::from) else { return };
    let is_exe = old.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    if !is_exe || std::env::current_exe().ok().is_some_and(|me| same_dir(&me, &old)) {
        return;
    }
    std::thread::spawn(move || {
        for _ in 0..40 {
            match std::fs::remove_file(&old) {
                Ok(()) => break,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)),
            }
        }
    });
}
