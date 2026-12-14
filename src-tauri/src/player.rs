//! Plays sounds on Linux through GStreamer itself. The player inside WebKit freezes there now and
//! then: it says it plays, but nothing moves and nothing is heard. (Windows plays sounds in the page.)
//!
//! There are two players: 0 for the grid, 1 for the editor. Each has its own thread that does one
//! thing at a time, so loading, jumping and playing can't get in each other's way. Every play and
//! pause carries a number that only goes up; an older one that arrives late is ignored.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use gst::prelude::*;
use gstreamer as gst;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

pub struct Sounds(Vec<Sound>);

struct Sound {
    tx: Sender<Cmd>,
    newest: Arc<AtomicU64>,
}

struct Job {
    path: PathBuf,
    at: f64,
    volume: f64,
    looped: bool,
    run: u64,
}

enum Cmd {
    Play(Job, Sender<Result<Started, String>>),
    Pause { run: u64, unload: bool },
    Set { volume: f64, looped: bool },
}

#[derive(Serialize, Clone)]
pub struct Started {
    pos: f64,
    dur: Option<f64>,
}

#[derive(Serialize, Clone)]
struct News {
    player: usize,
    run: u64,
    what: &'static str,
    pos: f64,
}

impl Sounds {
    pub fn start(app: &AppHandle) -> Self {
        Sounds(
            (0..2)
                .map(|id| {
                    let (tx, rx) = channel();
                    let newest = Arc::new(AtomicU64::new(0));
                    let (app, n) = (app.clone(), newest.clone());
                    std::thread::spawn(move || work(app, id, rx, n));
                    Sound { tx, newest }
                })
                .collect(),
        )
    }
    fn get(&self, player: usize) -> Result<&Sound, String> {
        self.0.get(player).ok_or_else(|| "no such player".to_string())
    }
}

/// Resolves once the sound really plays.
#[tauri::command]
pub async fn sound_play(sounds: State<'_, Sounds>, player: usize, path: String, at: f64, volume: f64, looped: bool, run: u64) -> Result<Started, String> {
    let (tx, rx) = channel();
    {
        let s = sounds.get(player)?;
        s.newest.fetch_max(run, Ordering::SeqCst);
        s.tx.send(Cmd::Play(Job { path: PathBuf::from(path), at, volume, looped, run }, tx)).map_err(|e| e.to_string())?;
    }
    tauri::async_runtime::spawn_blocking(move || rx.recv()).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn sound_pause(sounds: State<Sounds>, player: usize, run: u64, unload: bool) -> Result<(), String> {
    let s = sounds.get(player)?;
    s.newest.fetch_max(run, Ordering::SeqCst);
    s.tx.send(Cmd::Pause { run, unload }).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sound_set(sounds: State<Sounds>, player: usize, volume: f64, looped: bool) -> Result<(), String> {
    sounds.get(player)?.tx.send(Cmd::Set { volume, looped }).map_err(|e| e.to_string())
}

fn work(app: AppHandle, player: usize, rx: Receiver<Cmd>, newest: Arc<AtomicU64>) {
    let mut loaded: Option<Loaded> = None;
    let mut playing: Option<u64> = None;
    let mut looped = false;
    loop {
        // While a sound plays, look at it 20 times a second; otherwise sleep until there is something to do.
        let cmd = if playing.is_some() {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(c) => Some(c),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            match rx.recv() {
                Ok(c) => Some(c),
                Err(_) => return,
            }
        };
        match cmd {
            Some(Cmd::Play(job, reply)) => {
                looped = job.looped;
                let r = play(&mut loaded, &job, &newest);
                playing = r.is_ok().then_some(job.run);
                if r.is_err() {
                    loaded = None;
                }
                let _ = reply.send(r);
            }
            Some(Cmd::Pause { run, unload }) => {
                if run < newest.load(Ordering::SeqCst) {
                    continue;
                }
                playing = None;
                if unload {
                    loaded = None;
                } else if let Some(l) = &loaded {
                    let _ = l.bin.set_state(gst::State::Paused);
                }
            }
            Some(Cmd::Set { volume, looped: again }) => {
                looped = again;
                if let Some(l) = &loaded {
                    l.bin.set_property("volume", volume);
                }
            }
            None => {}
        }
        let (Some(run), Some(l)) = (playing, loaded.as_mut()) else { continue };
        let what = match l.look() {
            Err(e) => {
                eprintln!("sound: {e}");
                "error"
            }
            Ok(()) if l.ended && looped => {
                l.ended = false;
                match l.jump(0.0) {
                    Ok(()) => "pos",
                    Err(_) => "error",
                }
            }
            Ok(()) if l.ended => "ended",
            Ok(()) => "pos",
        };
        let pos = l.pos();
        if what != "pos" {
            playing = None;
            loaded = None;
        }
        let _ = app.emit("sound", News { player, run, what, pos });
    }
}

/// One opened file.
struct Loaded {
    path: PathBuf,
    stamp: Option<SystemTime>,
    bin: gst::Element,
    ended: bool,
}

impl Drop for Loaded {
    fn drop(&mut self) {
        let _ = self.bin.set_state(gst::State::Null);
    }
}

fn play(slot: &mut Option<Loaded>, job: &Job, newest: &AtomicU64) -> Result<Started, String> {
    let newer = || newest.load(Ordering::SeqCst) > job.run;
    if newer() {
        return Err("stopped".into());
    }
    let stamp = std::fs::metadata(&job.path).map_err(|e| e.to_string())?.modified().ok();
    if !slot.as_ref().is_some_and(|l| l.path == job.path && l.stamp == stamp) {
        *slot = None;
        gst::init().map_err(|e| e.to_string())?;
        let bin = gst::ElementFactory::make("playbin").property("uri", crate::platform::file_uri(&job.path)).build().map_err(|e| e.to_string())?;
        // just the sound: no cover art, no video
        bin.set_property_from_str("flags", "audio");
        *slot = Some(Loaded { path: job.path.clone(), stamp, bin, ended: false });
    }
    let l = slot.as_mut().ok_or("not loaded")?;
    // The sound system remembers volume and mute per app; these are Cue's own.
    let volume = || {
        l.bin.set_property("volume", job.volume);
        l.bin.set_property("mute", false);
    };
    volume();
    l.bin.set_state(gst::State::Paused).map_err(|_| l.why())?;
    l.ready(&newer)?;
    if job.at > 0.0 || l.pos() > 0.0 {
        l.jump(job.at)?;
        l.ready(&newer)?;
    }
    while l.bin.bus().and_then(|b| b.pop()).is_some() {}
    l.bin.set_state(gst::State::Playing).map_err(|_| l.why())?;
    l.ready(&newer)?;
    volume();
    let started = Started { pos: l.pos(), dur: l.bin.query_duration::<gst::ClockTime>().map(secs) };
    l.ended = false;
    Ok(started)
}

impl Loaded {
    /// Wait until the last change (opening, jumping, starting) is done.
    fn ready(&self, newer: &dyn Fn() -> bool) -> Result<(), String> {
        let end = Instant::now() + Duration::from_secs(6);
        loop {
            match self.bin.state(gst::ClockTime::from_mseconds(20)).0 {
                Err(_) => return Err(self.why()),
                Ok(gst::StateChangeSuccess::Async) => {}
                Ok(_) => return Ok(()),
            }
            if newer() {
                return Err("stopped".into());
            }
            if Instant::now() > end {
                return Err("the sound system doesn't answer".into());
            }
        }
    }
    fn jump(&self, to: f64) -> Result<(), String> {
        self.bin
            .seek_simple(gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE, gst::ClockTime::from_nseconds((to.max(0.0) * 1e9) as u64))
            .map_err(|e| e.to_string())
    }
    fn pos(&self) -> f64 {
        self.bin.query_position::<gst::ClockTime>().map(secs).unwrap_or(0.0)
    }
    /// Read GStreamer's messages: has it ended, or failed?
    fn look(&mut self) -> Result<(), String> {
        let Some(bus) = self.bin.bus() else { return Ok(()) };
        while let Some(m) = bus.pop() {
            match m.view() {
                gst::MessageView::Eos(_) => self.ended = true,
                gst::MessageView::Error(e) => return Err(e.error().to_string()),
                _ => {}
            }
        }
        Ok(())
    }
    /// The reason for a failure, if GStreamer gave one.
    fn why(&self) -> String {
        while let Some(m) = self.bin.bus().and_then(|b| b.pop()) {
            if let gst::MessageView::Error(e) = m.view() {
                return e.error().to_string();
            }
        }
        "can't play this file".into()
    }
}

fn secs(t: gst::ClockTime) -> f64 {
    t.nseconds() as f64 / 1e9
}
