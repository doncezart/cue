//! Header-only facts about images and videos: pixel size and (videos) length.
//! Nothing is decoded; only container headers are read.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Default, Clone, Copy)]
pub struct Visual {
    pub dur: Option<f64>,
    pub w: Option<u32>,
    pub h: Option<u32>,
}

pub fn probe(path: &Path, kind: &str, ext: &str) -> Result<Visual, String> {
    if kind == "image" {
        if ext == "svg" {
            return Ok(svg_size(path).unwrap_or_default());
        }
        let s = imagesize::size(path).map_err(|e| e.to_string())?;
        return Ok(Visual { dur: None, w: Some(s.width as u32), h: Some(s.height as u32) });
    }
    let v = match ext {
        "mp4" | "m4v" | "mov" => mp4(path),
        "mkv" | "webm" => mkv(path),
        "avi" => avi(path),
        _ => None,
    };
    v.ok_or_else(|| "no size in the file header".into())
}

fn be32(b: &[u8], i: usize) -> Option<u32> {
    b.get(i..i + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}
fn be64(b: &[u8], i: usize) -> Option<u64> {
    b.get(i..i + 8).map(|s| u64::from_be_bytes(s.try_into().unwrap()))
}

/// Children of an ISO-BMFF box payload: (type, payload).
fn boxes(b: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 8 <= b.len() {
        let mut size = be32(b, i).unwrap_or(0) as usize;
        let mut head = 8;
        if size == 1 {
            size = be64(b, i + 8).unwrap_or(0) as usize;
            head = 16;
        } else if size == 0 {
            size = b.len() - i;
        }
        if size < head || i + size > b.len() {
            break;
        }
        let mut t = [0u8; 4];
        t.copy_from_slice(&b[i + 4..i + 8]);
        out.push((t, &b[i + head..i + size]));
        i += size;
    }
    out
}

/// MP4 / MOV: length from mvhd, size from the video track's tkhd (rotation applied).
fn mp4(path: &Path) -> Option<Visual> {
    let mut f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let mut pos = 0u64;
    let mut moov = None;
    for _ in 0..64 {
        if pos + 8 > len {
            break;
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
            break;
        }
        if &h[4..8] == b"moov" {
            let n = (size - head).min(64 << 20) as usize;
            let mut buf = vec![0u8; n];
            f.read_exact(&mut buf).ok()?;
            moov = Some(buf);
            break;
        }
        pos += size;
    }
    let moov = moov?;
    let mut v = Visual::default();
    for (t, p) in boxes(&moov) {
        if &t == b"mvhd" {
            let (ts, d) = if p.first() == Some(&1) { (be32(p, 20)?, be64(p, 24)?) } else { (be32(p, 12)?, be32(p, 16)? as u64) };
            if ts > 0 {
                v.dur = Some(d as f64 / ts as f64);
            }
        }
        if &t == b"trak" {
            let kids = boxes(p);
            let video = kids.iter().filter(|(t, _)| t == b"mdia").flat_map(|(_, m)| boxes(m)).any(|(t, h)| &t == b"hdlr" && h.get(8..12) == Some(b"vide"));
            if !video || v.w.is_some() {
                continue;
            }
            if let Some((_, tk)) = kids.iter().find(|(t, _)| t == b"tkhd") {
                let m = if tk.first() == Some(&1) { 52 } else { 40 };
                let (a, b) = (be32(tk, m)? as i32, be32(tk, m + 4)? as i32);
                let (w, h) = (be32(tk, m + 36)? >> 16, be32(tk, m + 40)? >> 16);
                // a = 0 with b != 0: the track is turned 90° (portrait phone video)
                let (w, h) = if a == 0 && b != 0 { (h, w) } else { (w, h) };
                if w > 0 && h > 0 {
                    v.w = Some(w);
                    v.h = Some(h);
                }
            }
        }
    }
    (v.dur.is_some() || v.w.is_some()).then_some(v)
}

/// EBML variable-length integer. `keep_marker` for element IDs.
fn vint(b: &[u8], i: usize, keep_marker: bool) -> Option<(u64, usize)> {
    let first = *b.get(i)?;
    let n = first.leading_zeros() as usize + 1;
    if n > 8 || i + n > b.len() {
        return None;
    }
    let mut v = if keep_marker { first as u64 } else { (first as u64) & ((1u64 << (8 - n)) - 1) };
    for k in 1..n {
        v = (v << 8) | b[i + k] as u64;
    }
    // all ones = unknown size
    if !keep_marker && v == (1u64 << (7 * n)) - 1 {
        v = u64::MAX;
    }
    Some((v, n))
}

fn uint(b: &[u8]) -> u64 {
    b.iter().fold(0u64, |a, &x| (a << 8) | x as u64)
}

/// Matroska / WebM: Info/Duration × TimecodeScale, and the first video track's PixelWidth/Height.
fn mkv(path: &Path) -> Option<Visual> {
    let mut buf = Vec::new();
    File::open(path).ok()?.take(4 << 20).read_to_end(&mut buf).ok()?;
    let mut v = Visual::default();
    let (mut scale, mut dur) = (1_000_000u64, None::<f64>);
    // walk: descend into the container elements we care about, skip the rest
    fn walk(b: &[u8], v: &mut Visual, scale: &mut u64, dur: &mut Option<f64>, video_track: bool) {
        let mut i = 0;
        while i < b.len() {
            let Some((id, n1)) = vint(b, i, true) else { return };
            let Some((size, n2)) = vint(b, i + n1, false) else { return };
            let start = i + n1 + n2;
            let end = if size == u64::MAX { b.len() } else { (start as u64 + size).min(b.len() as u64) as usize };
            let body = &b[start.min(b.len())..end.max(start.min(b.len()))];
            match id {
                0x18538067 | 0x1549A966 | 0x1654AE6B => walk(body, v, scale, dur, false), // Segment, Info, Tracks
                0xAE => {
                    // TrackEntry: is it video?
                    let mut j = 0;
                    let mut is_video = false;
                    while j < body.len() {
                        let Some((cid, m1)) = vint(body, j, true) else { break };
                        let Some((cs, m2)) = vint(body, j + m1, false) else { break };
                        let s = j + m1 + m2;
                        let e = (s as u64 + cs).min(body.len() as u64) as usize;
                        if cid == 0x83 && uint(&body[s.min(e)..e]) == 1 {
                            is_video = true;
                        }
                        j = e;
                    }
                    if is_video && v.w.is_none() {
                        walk(body, v, scale, dur, true);
                    }
                }
                0xE0 if video_track => walk(body, v, scale, dur, true), // Video
                0xB0 if video_track => v.w = Some(uint(body) as u32),
                0xBA if video_track => v.h = Some(uint(body) as u32),
                0x2AD7B1 => *scale = uint(body).max(1),
                0x4489 => {
                    *dur = match body.len() {
                        4 => Some(f32::from_be_bytes(body.try_into().unwrap()) as f64),
                        8 => Some(f64::from_be_bytes(body.try_into().unwrap())),
                        _ => None,
                    }
                }
                0x1F43B675 => return, // first Cluster: headers are done
                _ => {}
            }
            if end <= i {
                return;
            }
            i = end;
        }
    }
    walk(&buf, &mut v, &mut scale, &mut dur, false);
    v.dur = dur.map(|d| d * scale as f64 / 1e9);
    (v.dur.is_some() || v.w.is_some()).then_some(v)
}

/// AVI: the main header (avih) has frame time, frame count and size.
fn avi(path: &Path) -> Option<Visual> {
    let mut buf = vec![0u8; 4096];
    let n = File::open(path).ok()?.read(&mut buf).ok()?;
    let b = &buf[..n];
    let i = b.windows(4).position(|w| w == b"avih")? + 8;
    let le = |k: usize| b.get(i + k..i + k + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    let (us, frames, w, h) = (le(0)?, le(16)?, le(32)?, le(36)?);
    Some(Visual { dur: (us > 0).then(|| us as f64 * frames as f64 / 1e6), w: (w > 0).then_some(w), h: (h > 0).then_some(h) })
}

/// SVG: width/height attributes, else the viewBox.
fn svg_size(path: &Path) -> Option<Visual> {
    let mut s = String::new();
    File::open(path).ok()?.take(8192).read_to_string(&mut s).ok()?;
    let tag = &s[s.find("<svg")?..];
    let tag = &tag[..tag.find('>')?];
    let attr = |name: &str| {
        let k = tag.find(&format!(" {name}=\""))? + name.len() + 3;
        let v = &tag[k..k + tag[k..].find('"')?];
        v.trim_end_matches("px").parse::<f64>().ok()
    };
    if let (Some(w), Some(h)) = (attr("width"), attr("height")) {
        return Some(Visual { dur: None, w: Some(w.round() as u32), h: Some(h.round() as u32) });
    }
    let k = tag.find("viewBox=\"")? + 9;
    let nums: Vec<f64> = tag[k..k + tag[k..].find('"')?].split(|c: char| c == ' ' || c == ',').filter_map(|x| x.parse().ok()).collect();
    (nums.len() == 4).then(|| Visual { dur: None, w: Some(nums[2].round() as u32), h: Some(nums[3].round() as u32) })
}
