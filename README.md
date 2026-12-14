<p align="center">
  <img src="app-icon.svg" width="112" alt="Cue icon">
</p>

<h1 align="center">Cue</h1>

<p align="center">
  A portable Windows library for sound effects, music and visual assets.<br>
  Browse, preview, sort, cut, and drag straight into your editor.
</p>

<p align="center">
  <img src="screenshots/library.png" width="640" alt="The library: folders on the left, sounds as waveform tiles, one playing"><br>
  <sub>Every sound is a tile. Click to play, drag it out to use it.</sub>
</p>

<table align="center">
  <tr>
    <td align="center"><img src="screenshots/discovery.png" width="312" alt="Discovery: new sounds in a list, in dark mode"><br><sub>Sort new files in Discovery</sub></td>
    <td align="center"><img src="screenshots/editor.png" width="312" alt="The audio editor: one recording split into three parts"><br><sub>Split one recording into many</sub></td>
  </tr>
</table>

## Features

**Browse**
- Five sections: SFX, VFX, Music, Discovery (new and unsorted) and Archived
- Every file is a tile with its own waveform or thumbnail
- Hover to preview, search everything at once, star your favorites
- Light and dark mode, and layouts down to a narrow strip beside another app

**Organize**
- Your folders are the library: changes made in Explorer show up on their own
- Link folders that live elsewhere without copying them
- Drop files onto any folder, or sort through Discovery one sound at a time
- Titles and comments for each asset, without renaming the file
- Moves never overwrite, and deletes go to the Recycle Bin

**Edit**
- Cut and split a sound into several WAV files, precise to a single sample
- Extract the audio of a video as its own WAV
- Originals are never changed

**Use anywhere**
- Drag assets out into Premiere Pro, a DAW or Explorer
- Optional index files, so AI tools can find assets without opening them

## Getting started

1. Download `Cue.exe` from the [latest release](https://github.com/doncezart/cue/releases/latest) and run it. There is no installer, and Windows 11 already includes everything it needs.
2. Pick where Cue should live: the current folder, a per-user install, or a folder of your choice.
3. Drop in some files, or link a folder you already have.

Builds are not signed, so Windows may show a SmartScreen warning on first launch. Choose **More info**, then **Run anyway**.

## Shortcuts

| Key | Action |
| --- | --- |
| `Space` / `Enter` | Play or stop |
| Arrow keys | Move the selection |
| `Ctrl` `F` | Search |
| `F2` / `C` | Title / comment |
| `M` | Move to folder |
| `E` | Cut and split |
| `Shift` `F10` or right-click | All actions |
| `Ctrl` + wheel | Grid size |

In the audio editor:

| Key | Action |
| --- | --- |
| `S` | Split at the playhead or selection |
| `K` / `X` | Keep the selection / cut it out |
| Wheel / `Shift` + wheel | Zoom / scroll |
| `←` `→` | Nudge a split by 1 ms (`Shift`: 10 ms, `Alt`: 1 sample) |
| `Ctrl` `S` | Export the parts |

## Supported formats

| Type | Formats |
| --- | --- |
| Audio | WAV, MP3, FLAC, OGG, AAC, M4A, AIFF, CAF, ALAC |
| Images | PNG, JPG, WebP, GIF, SVG, AVIF, BMP |
| Video | MP4, MOV, WebM, MKV |
| Listed without preview | TIFF, PSD, MXF, AVI |

The editor and audio extraction cannot read Opus yet, and they export WAV only.

## Where things are stored

```
Cue/
├─ Cue.exe
├─ data/       settings, waveform cache, previews
└─ library/    SFX, VFX, Music, Discovery, Archived
```

Titles, comments and index files sit next to your assets in small `_cue` folders. The library can be any folder you like. The only thing kept elsewhere is the WebView2 browser cache, in `%LOCALAPPDATA%\app.cue.soundlibrary`.

## Building from source

You need [Rust](https://rustup.rs) (stable, MSVC), [Node.js](https://nodejs.org) 18 or newer, and Windows 10 or 11 with WebView2.

```
npm install
npm run build:debug    # quick build
npm run release        # optimized exe, without local paths inside
```

The exe lands in `src-tauri/target/debug` or `src-tauri/target/release`. If linking fails with `LNK1104`, the project path is too long: set `CARGO_TARGET_DIR` to a short folder such as `C:\cue-target`.

| Path | Contents |
| --- | --- |
| `src/` | Interface: plain HTML, CSS and JavaScript |
| `src-tauri/src/` | Rust core: scanning, decoding, editing, file operations |
| `test-library/`, `test-linked/` | Small sample library to try Cue with |

## Credits

Built with [Tauri](https://tauri.app) and [Symphonia](https://github.com/pdeljanov/Symphonia). Fonts: Geist and Geist Mono by Vercel, Doto by Óliver Lalan, under the [SIL Open Font License 1.1](src/fonts/OFL.txt).

## Contributing and license

Contributions are welcome: open an issue or a pull request.

Cue is free software under the [GNU GPL 3.0](LICENSE). You can use it, change it and share it. If you distribute a modified version, share its source under the same license, and please give it a different name.
