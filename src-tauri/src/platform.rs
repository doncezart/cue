//! The few things that differ between Windows and Linux: where the app file is,
//! opening folders, and shortcuts.

use std::path::{Path, PathBuf};

/// The file the user starts. Inside an AppImage `current_exe` points into a temporary mount,
/// so the AppImage itself is used.
pub fn app_file() -> PathBuf {
    #[cfg(target_os = "linux")]
    if let Some(p) = std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file()) {
        return p;
    }
    std::env::current_exe().unwrap_or_default()
}

/// The name of the app file once setup has moved it.
pub fn app_file_name() -> &'static str {
    if cfg!(windows) {
        "Cue.exe"
    } else if std::env::var_os("APPIMAGE").is_some() {
        "Cue.AppImage"
    } else {
        "cue"
    }
}

/// Where "Install" puts Cue: per user, no admin rights.
pub fn install_dir() -> PathBuf {
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Programs").join("Cue")).unwrap_or_default()
    } else {
        data_home().map(|d| d.join("Cue")).unwrap_or_default()
    }
}

/// ~/.local/share, or wherever the desktop keeps it.
#[cfg_attr(windows, allow(dead_code))]
fn data_home() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
}

/// A `file://` address with everything unusual escaped.
#[cfg_attr(windows, allow(dead_code))]
pub fn file_uri(p: &Path) -> String {
    format!("file://{}", escape(p))
}

#[cfg_attr(windows, allow(dead_code))]
fn escape(p: &Path) -> String {
    let mut out = String::new();
    for b in p.to_string_lossy().bytes() {
        if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Drag files into other apps. The `drag` library drops its file list the moment the mouse is
/// released, before most apps have asked for it, so this keeps the list until GTK says the drag is over.
#[cfg(target_os = "linux")]
pub fn start_drag(window: &tauri::WebviewWindow, files: &[PathBuf], icon: &[u8], done: impl Fn() + 'static) -> Result<(), String> {
    use gtk::{gdk, gdk_pixbuf::prelude::PixbufLoaderExt, prelude::*};
    use std::{cell::RefCell, rc::Rc};

    let win = window.gtk_window().map_err(|e| e.to_string())?;
    let targets = gtk::TargetList::new(&[]);
    targets.add_uri_targets(0);
    let uris: Vec<String> = files.iter().map(|p| file_uri(p)).collect();

    let handlers = Rc::new(RefCell::new(Vec::new()));
    let get = win.connect_drag_data_get(move |_, _, data, _, _| {
        data.set_uris(&uris.iter().map(String::as_str).collect::<Vec<_>>());
    });
    let (h, webview) = (handlers.clone(), window.clone());
    let end = win.connect_drag_end(move |w, _| {
        for id in h.take() {
            w.disconnect(id);
        }
        release_button(&webview);
        done();
    });
    handlers.borrow_mut().extend([get, end]);

    let Some(ctx) = win.drag_begin_with_coordinates(&targets, gdk::DragAction::COPY, 1, None, -1, -1) else {
        for id in handlers.take() {
            win.disconnect(id);
        }
        return Err("GTK did not start the drag".into());
    };
    let loader = gtk::gdk_pixbuf::PixbufLoader::new();
    if loader.write(icon).is_ok() && loader.close().is_ok() {
        if let Some(pic) = loader.pixbuf() {
            ctx.drag_set_icon_pixbuf(&pic, -8, -8);
        }
    }
    Ok(())
}

/// The web page never sees the mouse button go up after a drag, and would ignore the next click.
#[cfg(target_os = "linux")]
fn release_button(window: &tauri::WebviewWindow) {
    use gtk::{gdk, glib::translate::*, prelude::*};
    let _ = window.with_webview(|w| {
        let view = w.inner();
        let (Some(win), Some(mouse)) = (view.window(), view.display().default_seat().and_then(|s| s.pointer())) else { return };
        let mut ev = gdk::Event::new(gdk::EventType::ButtonRelease);
        ev.set_device(Some(&mouse));
        // Safety: the event was made as a button event just above; it owns the window reference it gets.
        unsafe {
            let p: *mut gdk::ffi::GdkEvent = ev.to_glib_none_mut().0;
            let b = &mut *(p as *mut gdk::ffi::GdkEventButton);
            b.window = win.to_glib_full();
            b.button = 1;
            b.state = gdk::ffi::GDK_BUTTON1_MASK;
            (b.x, b.y) = (-1.0, -1.0);
        }
        view.event(&ev);
    });
}

/// Other programs must not inherit the libraries an AppImage brings for itself.
#[cfg(not(windows))]
pub fn clean_env(cmd: &mut std::process::Command) {
    if std::env::var_os("APPIMAGE").is_none() {
        return;
    }
    for (k, _) in std::env::vars_os() {
        let n = k.to_string_lossy();
        if n.starts_with("GST_") || n.starts_with("GTK_") || n.starts_with("GDK_PIXBUF") || n.starts_with("GIO_") || n.starts_with("APP") || ["LD_LIBRARY_PATH", "LD_PRELOAD", "GSETTINGS_SCHEMA_DIR", "ARGV0", "OWD", "PYTHONHOME", "PYTHONPATH", "PERLLIB", "QT_PLUGIN_PATH"].contains(&n.as_ref()) {
            cmd.env_remove(&k);
        }
    }
}

/// Start a helper program and collect it when it ends, so it never lingers as a zombie.
#[cfg(not(windows))]
fn launch(program: &str, args: &[&std::ffi::OsStr]) -> Result<(), String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    clean_env(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

pub fn open_folder(dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer").arg(dir).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    launch("xdg-open", &[dir.as_os_str()])
}

/// Show the file, selected, in the file manager.
pub fn reveal(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer reads `/select,"C:\a b\c.wav"`; Rust's own quoting of the whole argument
        // breaks paths with spaces (Explorer then opens Documents instead).
        let p = path.to_string_lossy().replace('/', "\\");
        std::process::Command::new("explorer").raw_arg(format!("/select,\"{p}\"")).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        // Most file managers answer this call and select the file; otherwise just open its folder.
        let mut cmd = std::process::Command::new("dbus-send");
        cmd.args(["--session", "--print-reply", "--reply-timeout=3000", "--dest=org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems"])
            .arg(format!("array:string:{}", file_uri(path)))
            .arg("string:")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        clean_env(&mut cmd);
        if cmd.status().is_ok_and(|s| s.success()) {
            return Ok(());
        }
        open_folder(path.parent().unwrap_or(Path::new("/")))
    }
}

/// Add Cue to the Start menu (Windows) or the app menu (Linux).
pub fn menu_shortcut(target: &Path, data: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let dir = std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Start Menu\Programs"));
    #[cfg(not(windows))]
    let dir = data_home().map(|d| d.join("applications"));
    shortcut(&dir.ok_or("no menu folder")?, target, data)
}

/// Make a shortcut to Cue in a folder, such as the desktop.
#[cfg(windows)]
pub fn shortcut(dir: &Path, target: &Path, _data: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // Paths go in through environment variables, so no quoting can break the script.
    let ok = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CUE_LNK);$s.TargetPath=$env:CUE_EXE;$s.WorkingDirectory=$env:CUE_DIR;$s.IconLocation=$env:CUE_EXE+',0';$s.Save()",
        ])
        .env("CUE_LNK", dir.join("Cue.lnk"))
        .env("CUE_EXE", target)
        .env("CUE_DIR", target.parent().unwrap_or(Path::new(".")))
        .creation_flags(0x0800_0000) // no console window
        .status()
        .map_err(|e| e.to_string())?
        .success();
    if ok { Ok(()) } else { Err("shortcut failed".into()) }
}

#[cfg(not(windows))]
pub fn shortcut(dir: &Path, target: &Path, data: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let icon = data.join("icon.png");
    std::fs::write(&icon, include_bytes!("../icons/icon.png")).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = dir.join("cue.desktop");
    // In Exec, a quoted argument escapes \ " ` $ with a backslash (itself escaped in the file), and % is doubled.
    let mut exec = String::new();
    for c in target.to_string_lossy().chars() {
        match c {
            '\\' => exec.push_str("\\\\\\\\"),
            '"' | '`' | '$' => {
                exec.push_str("\\\\");
                exec.push(c);
            }
            '%' => exec.push_str("%%"),
            _ => exec.push(c),
        }
    }
    let text = format!("[Desktop Entry]\nType=Application\nName=Cue\nComment=Library for sound effects, music and visual assets\nExec=\"{exec}\"\nIcon={}\nCategories=AudioVideo;Audio;\nTerminal=false\n", icon.display());
    std::fs::write(&file, text).map_err(|e| e.to_string())?;
    let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755));
    Ok(())
}
