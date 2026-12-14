//! Decoding with Symphonia: waveform peaks + duration for the library,
//! and a WAV preview for formats the WebView cannot play itself.

use std::fs::File;
use std::path::Path;

use symphonia::core::audio::{SampleBuffer, SignalSpec};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Number of waveform columns stored per file.
pub const PEAKS: usize = 120;

pub struct Analysis {
    pub dur: f64,
    pub sr: u32,
    pub ch: u16,
    pub peaks: Vec<u8>,
    /// Integrated loudness, EBU R128 / ITU-R BS.1770 (gated), in LUFS.
    pub loud: f32,
    /// Sample peak in dBFS.
    pub peak_db: f32,
}

/// One biquad section (direct form I), per channel.
#[derive(Clone, Copy, Default)]
struct Bq { b: [f64; 3], a: [f64; 3], x1: f64, x2: f64, y1: f64, y2: f64 }
impl Bq {
    fn run(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.b[1] * self.x1 + self.b[2] * self.x2 - self.a[1] * self.y1 - self.a[2] * self.y2;
        self.x2 = self.x1; self.x1 = x; self.y2 = self.y1; self.y1 = y;
        y
    }
}

/// ITU-R BS.1770 K-weighting (shelf + high-pass) for any sample rate.
fn k_weighting(fs: f64) -> [Bq; 2] {
    use std::f64::consts::PI;
    let (f0, g, q) = (1681.974450955533, 3.999843853973347, 0.7071752369554196);
    let k = (PI * f0 / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Bq { b: [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0], a: [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0], ..Default::default() };
    let (f0, q) = (38.13547087602444, 0.5003270373238773);
    let k = (PI * f0 / fs).tan();
    let a0 = 1.0 + k / q + k * k;
    let hp = Bq { b: [1.0, -2.0, 1.0], a: [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0], ..Default::default() };
    [shelf, hp]
}

/// Decode the whole file, calling `sink` with interleaved f32 frames.
/// Returns (sample rate, channels, frames decoded).
fn decode<F: FnMut(&[f32], usize, u32)>(path: &Path, mut sink: F) -> Result<(u32, u16, u64), String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        // gapless: drop MP3 / AAC encoder delay and padding, so sample positions match what a player hears
        .format(&hint, mss, &FormatOptions { enable_gapless: true, ..Default::default() }, &MetadataOptions::default())
        .map_err(|e| format!("unsupported format ({e})"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "no audio track".to_string())?;
    let track_id = track.id;
    let params = track.codec_params.clone();
    let mut decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .map_err(|e| format!("unsupported codec ({e})"))?;

    let mut sr = params.sample_rate.unwrap_or(0);
    let mut ch = params.channels.map(|c| c.count() as u16).unwrap_or(0);
    let mut frames: u64 = 0;
    let mut buf: Option<(SampleBuffer<f32>, usize, SignalSpec)> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => break,
            Err(e) => {
                if frames > 0 {
                    break;
                }
                return Err(e.to_string());
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let cap = decoded.capacity();
                let fresh = match &buf {
                    Some((_, c, s)) => *c < cap || *s != spec,
                    None => true,
                };
                if fresh {
                    buf = Some((SampleBuffer::<f32>::new(cap as u64, spec), cap, spec));
                }
                let (sb, _, _) = buf.as_mut().unwrap();
                sb.copy_interleaved_ref(decoded);
                let chs = spec.channels.count().max(1);
                sr = spec.rate;
                ch = chs as u16;
                let samples = sb.samples();
                frames += (samples.len() / chs) as u64;
                sink(samples, chs, sr);
            }
            Err(Error::DecodeError(_)) => continue,
            Err(Error::IoError(_)) => break,
            Err(e) => {
                if frames > 0 {
                    break;
                }
                return Err(e.to_string());
            }
        }
    }
    if frames == 0 || sr == 0 {
        return Err("no audio decoded".into());
    }
    Ok((sr, ch, frames))
}

/// The whole file as interleaved f32 samples, for the editor: (sample rate, channels, samples).
/// Refuses files longer than `max_seconds`.
pub fn decode_all(path: &Path, max_seconds: f64) -> Result<(u32, u16, Vec<f32>), String> {
    let mut data: Vec<f32> = Vec::new();
    let mut chs0 = 0usize;
    let mut too_long = false;
    let (sr, ch, _) = decode(path, |s, chs, sr| {
        if too_long {
            return;
        }
        if chs0 == 0 {
            chs0 = chs;
        }
        if chs != chs0 {
            return; // a change of layout mid-file: keep the first one
        }
        data.extend_from_slice(s);
        if (data.len() / chs.max(1)) as f64 > max_seconds * sr as f64 {
            too_long = true;
        }
    })?;
    if too_long {
        return Err(format!("Files longer than {} minutes can't be opened in the editor.", (max_seconds / 60.0) as u32));
    }
    Ok((sr, ch, data))
}

/// The sound of a video (or any media file) as its own WAV, streamed to disk: the source's sample
/// rate and channels, 24-bit. Written to "<dst>.part" first, so a half-written file never shows up.
pub fn extract_wav(src: &Path, dst: &Path) -> Result<(), String> {
    type Writer = hound::WavWriter<std::io::BufWriter<File>>;
    let tmp = dst.with_extension("part");
    let mut w: Option<Writer> = None;
    let mut fail: Option<String> = None;
    let mut chs0 = 0usize;
    let res = decode(src, |s, chs, sr| {
        if fail.is_some() {
            return;
        }
        if w.is_none() {
            chs0 = chs;
            let spec = hound::WavSpec { channels: chs as u16, sample_rate: sr, bits_per_sample: 24, sample_format: hound::SampleFormat::Int };
            match hound::WavWriter::create(&tmp, spec) {
                Ok(x) => w = Some(x),
                Err(e) => {
                    fail = Some(e.to_string());
                    return;
                }
            }
        }
        if chs != chs0 {
            return; // a change of layout mid-file: keep the first one
        }
        let wr = w.as_mut().unwrap();
        for &v in s {
            if let Err(e) = wr.write_sample((v.clamp(-1.0, 1.0) * 8_388_607.0).round() as i32) {
                fail = Some(e.to_string());
                return;
            }
        }
    });
    let err = match (res, fail) {
        (Err(e), _) => Some(if e.contains("no audio") { "this file has no sound".to_string() } else { e }),
        (_, Some(e)) => Some(e),
        _ => None,
    };
    match (err, w) {
        (None, Some(wr)) => {
            wr.finalize().map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, dst).map_err(|e| e.to_string())
        }
        (e, wr) => {
            drop(wr);
            let _ = std::fs::remove_file(&tmp);
            Err(e.unwrap_or_else(|| "this file has no sound".into()))
        }
    }
}

/// BS.1770 integrated loudness from 100 ms energies: 400 ms blocks with 75 % overlap,
/// absolute gate -70 LUFS, relative gate -10 LU. Files shorter than 400 ms use one block.
fn integrated(subs: &[f64]) -> f32 {
    let lufs = |e: f64| -0.691 + 10.0 * e.log10();
    let w = 4.min(subs.len()).max(1);
    let blocks: Vec<f64> = subs.windows(w).map(|s| s.iter().sum::<f64>() / w as f64).collect();
    let abs: Vec<f64> = blocks.into_iter().filter(|&e| e > 0.0 && lufs(e) > -70.0).collect();
    if abs.is_empty() {
        return -70.0;
    }
    let rel = lufs(abs.iter().sum::<f64>() / abs.len() as f64) - 10.0;
    let kept: Vec<f64> = abs.into_iter().filter(|&e| lufs(e) > rel).collect();
    if kept.is_empty() {
        return -70.0;
    }
    lufs(kept.iter().sum::<f64>() / kept.len() as f64) as f32
}

/// Duration, format and a normalised peak envelope for the card waveform.
pub fn analyze(path: &Path) -> Result<Analysis, String> {
    const BLOCK: usize = 256;
    let mut blocks: Vec<f32> = Vec::new();
    let mut cur = 0f32;
    let mut n = 0usize;
    // loudness: 100 ms sub-blocks of K-weighted energy (summed over channels); 400 ms gating blocks = 4 of them
    let mut filt: Vec<[Bq; 2]> = Vec::new();
    let mut sub_len = 0usize;
    let (mut sub_e, mut sub_n) = (0f64, 0usize);
    let mut subs: Vec<f64> = Vec::new();
    let mut peak = 0f32;
    let (sr, ch, _frames) = decode(path, |samples, chs, rate| {
        if filt.len() != chs {
            filt = vec![k_weighting(rate as f64); chs];
            sub_len = (rate as usize / 10).max(1);
        }
        for frame in samples.chunks(chs) {
            for (c, s) in frame.iter().enumerate() {
                let a = s.abs();
                if a > cur {
                    cur = a;
                }
                let [f1, f2] = &mut filt[c];
                let y = f2.run(f1.run(*s as f64));
                sub_e += y * y;
            }
            sub_n += 1;
            if sub_n == sub_len {
                subs.push(sub_e / sub_len as f64);
                sub_e = 0.0;
                sub_n = 0;
            }
            n += 1;
            if n == BLOCK {
                peak = peak.max(cur);
                blocks.push(cur);
                cur = 0.0;
                n = 0;
            }
        }
    })?;
    let total = blocks.len() * BLOCK + n;
    if n > 0 {
        peak = peak.max(cur);
        blocks.push(cur);
    }
    if sub_n > 0 {
        subs.push(sub_e / sub_len.max(1) as f64);
    }
    let dur = total as f64 / sr as f64;
    let loud = integrated(&subs);
    let peak_db = if peak > 0.0 { 20.0 * peak.log10() } else { -96.0 };

    let mut peaks = vec![0f32; PEAKS];
    if !blocks.is_empty() {
        for (i, p) in peaks.iter_mut().enumerate() {
            let a = i * blocks.len() / PEAKS;
            let b = (((i + 1) * blocks.len()) / PEAKS).max(a + 1).min(blocks.len());
            *p = blocks[a.min(blocks.len() - 1)..b].iter().cloned().fold(0.0, f32::max);
        }
    }
    let max = peaks.iter().cloned().fold(0.0, f32::max);
    let scale = if max > 0.0 { 255.0 / max } else { 0.0 };
    Ok(Analysis {
        dur,
        sr,
        ch,
        peaks: peaks.iter().map(|p| (p * scale).round().clamp(0.0, 255.0) as u8).collect(),
        loud: (loud * 10.0).round() / 10.0,
        peak_db: (peak_db * 10.0).round() / 10.0,
    })
}

/// Decode any supported file into a 16-bit WAV the WebView can play.
pub fn to_wav(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(dir) = dst.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = dst.with_extension("part");
    let mut writer: Option<hound::WavWriter<std::io::BufWriter<File>>> = None;
    let mut err: Option<String> = None;
    let res = decode(src, |samples, chs, _rate| {
        if err.is_some() {
            return;
        }
        if writer.is_none() {
            // Spec is known once the first packet is decoded; the rate is patched below.
            let spec = hound::WavSpec { channels: chs as u16, sample_rate: 48000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
            match hound::WavWriter::create(&tmp, spec) {
                Ok(w) => writer = Some(w),
                Err(e) => {
                    err = Some(e.to_string());
                    return;
                }
            }
        }
        let w = writer.as_mut().unwrap();
        for s in samples {
            if let Err(e) = w.write_sample((s.clamp(-1.0, 1.0) * 32767.0) as i16) {
                err = Some(e.to_string());
                return;
            }
        }
    });
    if let Some(e) = err {
        return Err(e);
    }
    let (sr, _, _) = res?;
    let w = writer.ok_or_else(|| "no audio decoded".to_string())?;
    w.finalize().map_err(|e| e.to_string())?;
    patch_wav_rate(&tmp, sr)?;
    std::fs::rename(&tmp, dst).map_err(|e| e.to_string())?;
    Ok(())
}

/// hound needs the rate up front; write the real one into the header afterwards.
fn patch_wav_rate(path: &Path, sr: u32) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path).map_err(|e| e.to_string())?;
    let mut head = [0u8; 36];
    f.read_exact(&mut head).map_err(|e| e.to_string())?;
    let ch = u16::from_le_bytes([head[22], head[23]]) as u32;
    let bits = u16::from_le_bytes([head[34], head[35]]) as u32;
    f.seek(SeekFrom::Start(24)).map_err(|e| e.to_string())?;
    f.write_all(&sr.to_le_bytes()).map_err(|e| e.to_string())?;
    f.write_all(&(sr * ch * bits / 8).to_le_bytes()).map_err(|e| e.to_string())?;
    Ok(())
}
