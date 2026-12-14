//! Audio editor: open one file, decode it once into memory, serve min/max waveform data for any
//! zoom down to single samples, and export chosen parts as new WAV files next to the original.
//! Cuts are exact to the sample; the original file is never changed.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::audio;
use crate::library::Library;

struct Clip {
    path: PathBuf,
    sr: u32,
    ch: usize,
    /// interleaved samples
    data: Vec<f32>,
    bits: u16,
    float: bool,
}

impl Clip {
    fn frames(&self) -> u64 {
        (self.data.len() / self.ch.max(1)) as u64
    }
}

#[derive(Default)]
pub struct Editor(Mutex<Option<Clip>>);

#[derive(Serialize)]
pub struct Opened {
    path: String,
    sr: u32,
    ch: usize,
    frames: u64,
    bits: u16,
    float: bool,
    /// min/max pairs over the whole file, for the overview strip
    overview: Vec<f32>,
}

/// Files longer than this are refused (they would take too much memory).
const MAX_SECONDS: f64 = 45.0 * 60.0;

#[tauri::command]
pub async fn editor_open(app: AppHandle, path: String) -> Result<Opened, String> {
    let p = PathBuf::from(&path);
    {
        let lib = app.state::<Library>();
        if !p.is_file() || !lib.in_scope(&p) {
            return Err("That file is not part of the library.".into());
        }
    }
    let clip = tauri::async_runtime::spawn_blocking(move || -> Result<Clip, String> {
        let (sr, ch, data) = audio::decode_all(&p, MAX_SECONDS)?;
        // keep the original's sample format when it is a WAV; anything else is written as 24-bit
        let (bits, float) = hound::WavReader::open(&p)
            .ok()
            .map(|r| r.spec())
            .map(|s| (s.bits_per_sample, s.sample_format == hound::SampleFormat::Float))
            .filter(|(b, f)| if *f { *b == 32 } else { matches!(b, 8 | 16 | 24 | 32) })
            .unwrap_or((24, false));
        Ok(Clip { path: p, sr, ch: ch.max(1) as usize, data, bits, float })
    })
    .await
    .map_err(|e| e.to_string())??;
    let frames = clip.frames();
    let opened = Opened {
        path: clip.path.to_string_lossy().to_string(),
        sr: clip.sr,
        ch: clip.ch,
        frames,
        bits: clip.bits,
        float: clip.float,
        overview: peaks(&clip, 0.0, frames as f64, 1600),
    };
    *app.state::<Editor>().0.lock().unwrap() = Some(clip);
    Ok(opened)
}

/// min/max pairs (all channels together) for frames start..end in `buckets` columns.
/// When a column is narrower than one frame, both values are that frame's sample.
fn peaks(c: &Clip, start: f64, end: f64, buckets: usize) -> Vec<f32> {
    let frames = c.frames();
    let buckets = buckets.clamp(1, 20000);
    let mut out = Vec::with_capacity(buckets * 2);
    let span = (end - start).max(1e-9) / buckets as f64;
    for b in 0..buckets {
        let a = start + span * b as f64;
        let z = a + span;
        let i0 = a.floor().max(0.0) as u64;
        let i1 = (z.ceil() as u64).max(i0 + 1).min(frames);
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        if i0 >= frames {
            out.push(0.0);
            out.push(0.0);
            continue;
        }
        for f in i0..i1 {
            let base = f as usize * c.ch;
            for k in 0..c.ch {
                let v = c.data[base + k];
                lo = lo.min(v);
                hi = hi.max(v);
            }
        }
        out.push(lo);
        out.push(hi);
    }
    out
}

#[tauri::command]
pub fn editor_peaks(ed: State<Editor>, start: f64, end: f64, buckets: usize) -> Result<Vec<f32>, String> {
    let g = ed.0.lock().unwrap();
    let c = g.as_ref().ok_or("No file open in the editor.")?;
    Ok(peaks(c, start, end, buckets))
}

#[derive(Deserialize)]
pub struct Part {
    start: u64,
    end: u64,
    name: String,
}

/// Write every part as its own WAV next to the original ("name.wav", or "name (2).wav" if taken).
/// `fade_ms` > 0 adds a short fade at both ends of each part so cuts never click.
#[tauri::command]
pub async fn editor_export(app: AppHandle, parts: Vec<Part>, fade_ms: f32) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ed = app.state::<Editor>();
        let g = ed.0.lock().unwrap();
        let c = g.as_ref().ok_or("No file open in the editor.")?;
        let dir = c.path.parent().map(Path::to_path_buf).ok_or("No folder")?;
        let frames = c.frames();
        let mut written = Vec::new();
        for part in parts {
            let (s, e) = (part.start.min(frames), part.end.min(frames));
            if e <= s {
                continue;
            }
            let clean: String = part.name.chars().filter(|ch| !r#"\/:*?"<>|"#.contains(*ch) && !ch.is_control()).collect();
            let clean = clean.trim().trim_end_matches('.').to_string();
            let clean = if clean.is_empty() { "part".to_string() } else { clean };
            let dst = crate::unique_dest(&dir, std::ffi::OsStr::new(&format!("{clean}.wav")));
            write_part(c, s, e, fade_ms, &dst).map_err(|err| format!("{}: {err}", dst.display()))?;
            written.push(dst.to_string_lossy().to_string());
        }
        Ok(written)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn write_part(c: &Clip, s: u64, e: u64, fade_ms: f32, dst: &Path) -> Result<(), String> {
    let spec = hound::WavSpec {
        channels: c.ch as u16,
        sample_rate: c.sr,
        bits_per_sample: c.bits,
        sample_format: if c.float { hound::SampleFormat::Float } else { hound::SampleFormat::Int },
    };
    let mut w = hound::WavWriter::create(dst, spec).map_err(|e| e.to_string())?;
    let len = e - s;
    let fade = ((fade_ms.max(0.0) / 1000.0 * c.sr as f32) as u64).min(len / 2);
    let full = ((1i64 << (c.bits - 1)) - 1) as f32;
    for f in s..e {
        let i = f - s;
        let g = if fade == 0 {
            1.0
        } else if i < fade {
            i as f32 / fade as f32
        } else if len - 1 - i < fade {
            (len - 1 - i) as f32 / fade as f32
        } else {
            1.0
        };
        let base = f as usize * c.ch;
        for k in 0..c.ch {
            let v = (c.data[base + k] * g).clamp(-1.0, 1.0);
            let r = if c.float {
                w.write_sample(v)
            } else if c.bits == 8 {
                w.write_sample((v * 127.0).round() as i8)
            } else if c.bits == 16 {
                w.write_sample((v * full).round() as i16)
            } else {
                w.write_sample((v * full).round() as i32)
            };
            r.map_err(|e| e.to_string())?;
        }
    }
    w.finalize().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn editor_close(ed: State<Editor>) {
    *ed.0.lock().unwrap() = None;
}
