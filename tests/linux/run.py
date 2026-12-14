"""Drives the real app on Linux: plays sounds and records what comes out, moves, cuts, extracts,
and drags a file into another window. Needs tauri-driver, WebKitWebDriver, xdotool, openbox,
pulseaudio and python3-gi, and a display (xvfb-run).

    python3 tests/linux/run.py <Cue binary or AppImage> <folder for results> [pulse|pipewire]
"""
import array
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.parse
import urllib.request
from pathlib import Path

APP = Path(sys.argv[1]).resolve()
OUT = Path(sys.argv[2]).resolve()
ROOT = Path(__file__).resolve().parents[2]
HOME = Path("/tmp/Cue Test #1")  # a space and a # on purpose
results = []
procs = []


def step(name, fn):
    t = time.time()
    try:
        note = fn()
        results.append((True, name, str(note or "")))
    except Exception as e:  # every step reports, none stops the run
        results.append((False, name, f"{type(e).__name__}: {e}"))
        traceback.print_exc()
    print("PASS" if results[-1][0] else "FAIL", name, "|", results[-1][2], f"({time.time() - t:.1f}s)", flush=True)


def need(ok, why):
    if not ok:
        raise AssertionError(why)


def wait_for(fn, why, seconds=15):
    end = time.time() + seconds
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.25)
    raise AssertionError("timed out: " + why)


def start(args, **kw):
    log = open(OUT / (Path(args[0]).name + ".log"), "a")
    p = subprocess.Popen(args, stdout=kw.pop("stdout", log), stderr=log, **kw)
    procs.append(p)
    return p


class Driver:
    base = "http://127.0.0.1:4444"

    def call(self, method, path, body=None):
        req = urllib.request.Request(self.base + path, method=method, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))["value"]
        except urllib.error.HTTPError as e:
            raise RuntimeError(e.read().decode()[:600]) from None

    def open(self, app):
        caps = {"capabilities": {"alwaysMatch": {"tauri:options": {"application": str(app)}}}}
        self.sid = "/session/" + self.call("POST", "/session", caps)["sessionId"]
        self.call("POST", self.sid + "/timeouts", {"script": 85000})

    def js(self, code, *args):
        """Run async code in the page; `return` gives the result back."""
        src = "const a=[...arguments],cb=a.pop();(async()=>{" + code + "})().then(v=>cb({v}),e=>cb({e:String(e)+' '+(e&&e.stack||'')}));"
        r = self.call("POST", self.sid + "/execute/async", {"script": src, "args": list(args)})
        if r and "e" in r:
            raise RuntimeError("page: " + r["e"][:400])
        return (r or {}).get("v")

    def shot(self, name):
        (OUT / f"{name}.png").write_bytes(base64.b64decode(self.call("GET", self.sid + "/screenshot")))


D = Driver()
CELL = "const cell=n=>[...document.querySelectorAll('.cell')].find(c=>c.querySelector('.name').textContent===n);const sleep=ms=>new Promise(r=>setTimeout(r,ms));"


def names():
    return D.js("return [...document.querySelectorAll('.cell .name')].map(e=>e.textContent)")


def prepare():
    shutil.rmtree(HOME, ignore_errors=True)
    (HOME / "data").mkdir(parents=True)
    shutil.copytree(ROOT / "test-library", HOME / "library")
    for s in ("SFX", "VFX", "Music", "Discovery", "Archived"):
        (HOME / "library" / s).mkdir(exist_ok=True)
    sfx = HOME / "library" / "SFX"
    boom = sfx / "Impacts" / "Boom Cinematic Deep.wav"
    shutil.copy(boom, sfx / "100% Boom #2 é.wav")
    for ext, codec in (("mp3", "libmp3lame"), ("flac", "flac"), ("ogg", "libvorbis"), ("m4a", "aac"), ("aiff", "pcm_s16be")):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(sfx / "Whooshes/Long/Whoosh Pass By Deep.wav"), "-c:a", codec, str(sfx / f"Format {ext}.{ext}")], check=True)
    settings = {"theme": "light", "hover": False, "vol": 1, "cell": 150, "tree": "show", "aiIndex": True, "mode": "sfx", "last": {"sfx": "SFX"}}
    (HOME / "data" / "config.json").write_text(json.dumps({"library": None, "links": [], "settings": settings}))
    app = HOME / ("Cue.AppImage" if APP.suffix == ".AppImage" else "cue")
    shutil.copy(APP, app)
    app.chmod(0o755)
    return app


def loudness(seconds=1.2, action=None):
    """Record what the speakers get; returns the RMS level (0 to 32767).
    With an action, the recorder is already running when it happens."""
    p = subprocess.Popen(["timeout", str(seconds + (1 if action else 0)), "parec", "--latency-msec=50", "-d", "cue.monitor", "--format=s16le", "--rate=44100", "--channels=1"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if action:
        time.sleep(1)
        action()
    raw = p.communicate()[0]
    s = array.array("h", raw[: len(raw) // 2 * 2])
    loudness.samples = len(s)
    return (sum(v * v for v in s) / len(s)) ** 0.5 if s else 0


def t_starts():
    ua = D.js("return navigator.userAgent")
    wait_for(lambda: len(names() or []) > 3, "sounds in the grid")
    wait_for(lambda: D.js("return ![...document.querySelectorAll('.cell .msg')].some(m=>/READING/.test(m.textContent))"), "waveforms")
    time.sleep(0.5)
    D.shot("1-library")
    return f"{len(names())} tiles, {ua}"


def t_media_probe():
    """Which way of loading media works in this WebKit? Only for information."""
    out = {}
    lib = HOME / "library"
    for f in ("SFX/Format mp3.mp3", "SFX/Impacts/Boom Cinematic Deep.wav", "VFX/Overlays/Test Pattern Clip.mp4"):
        out[f.rsplit(".", 1)[1]] = D.js("""
          const url=window.__TAURI__.core.convertFileSrc(a[0]), tag=a[0].endsWith('mp4')?'video':'audio';
          const go=u=>new Promise(r=>{const m=document.createElement(tag);const t=setTimeout(()=>r('no answer'),6000);
            m.onloadeddata=()=>{clearTimeout(t);r('ok '+m.duration.toFixed(2)+'s')};m.onerror=()=>{clearTimeout(t);r('error '+(m.error&&m.error.code))};m.preload='auto';m.src=u;m.load()});
          const direct=await go(url); let blob; try{blob=await go(URL.createObjectURL(await(await fetch(url)).blob()))}catch(e){blob='fetch: '+e}
          return {direct,blob}""", str(lib / f))
    return json.dumps(out)


def stop():
    D.js("document.activeElement.blur(); window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))")
    time.sleep(0.3)


def t_silence():
    v = loudness()
    need(v < 5, f"the recorder already hears {v:.0f}")


def watch_players():
    """Remember what the sound player reports and every video the page starts, so silence can be described."""
    D.js("""if(!window.__s){window.__s=[];await window.__TAURI__.event.listen('sound',e=>window.__s.push({t:Date.now(),...e.payload}))}
      if(!window.__m){window.__m=[];const p=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){if(!window.__m.includes(this))window.__m.push(this);return p.call(this)}}""")


def inputs():
    text = subprocess.run(["pactl", "list", "sink-inputs"], capture_output=True, text=True).stdout
    return re.findall(r"(Sink Input #\d+|Corked: \w+|Mute: \w+|Volume: [^/]*/ *\d+%)", text)


def sound_state():
    """What the page and the sound server say, and whether another program can be heard."""
    page = D.js("return window.__m.map(m=>[m.tagName,m.currentTime,m.duration,m.paused,m.muted,m.volume,m.readyState,m.networkState,m.error&&m.error.message])")

    def run(*c):
        return subprocess.run(c, capture_output=True, text=True).stdout
    other = subprocess.Popen(["paplay", str(HOME / "library/SFX/Whooshes/Long/Whoosh Pass By Deep.wav")])
    heard = loudness(1)
    other.kill()
    return json.dumps({"sounds": D.js("return window.__s.slice(-6)"), "videos": page, "sinks": run("pactl", "list", "short", "sinks").strip(), "inputs": inputs(), "paplay level": round(heard)})


def t_sound(name):
    def go():
        D.js(CELL + "const c=cell(a[0]); if(!c) throw Error('no tile'); c.querySelector('.pkey').click()", name)
        v = loudness(1.6)
        state = "" if v > 50 else sound_state()
        stop()
        need(v > 50, f"silent ({loudness.samples} samples): {state}")
        return f"level {v:.0f}, at {D.js('return (window.__s.at(-1)||{}).pos')} s"
    return go


def t_video():
    D.js("document.querySelector('[data-mode=vfx]').click()")
    wait_for(lambda: len(names()) > 2, "visuals in the grid")
    time.sleep(4)
    r = D.js("return [...document.querySelectorAll('.cell')].map(c=>{const v=c.querySelector('video');return [c.querySelector('.name').textContent,v?v.videoWidth+'x'+v.videoHeight:(c.querySelector('img')||{}).naturalWidth||'-',c.querySelector('.msg').textContent]})")
    D.shot("2-visuals")
    D.js("document.querySelector('[data-mode=sfx]').click()")
    wait_for(lambda: "Format mp3" in names(), "back in SFX")
    bad = [x for x in r if x[2] or x[1] in ("0x0", "-")]
    need(not bad, json.dumps(bad))
    return json.dumps(r)


def t_video_sound():
    """A click plays a video with its sound."""
    D.js("document.querySelector('[data-mode=vfx]').click()")
    wait_for(lambda: "Test Pattern Clip" in names(), "the video in the grid")
    time.sleep(2)
    D.js(CELL + "cell('Test Pattern Clip').querySelector('.pkey').click()")
    v = loudness(1.5)
    state = "" if v > 50 else sound_state()
    stop()
    D.js("document.querySelector('[data-mode=sfx]').click()")
    wait_for(lambda: "Format mp3" in names(), "back in SFX")
    need(v > 50, f"silent: {state}")
    return f"level {v:.0f}"


def t_viewer():
    """A double click opens a video large; it plays with sound."""
    D.js("document.querySelector('[data-mode=vfx]').click()")
    wait_for(lambda: "Test Pattern Clip" in names(), "the video in the grid")
    D.js(CELL + "cell('Test Pattern Clip').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))")
    wait_for(lambda: D.js("return !!document.querySelector('#lb video')"), "the viewer")
    v = loudness(1.5)
    at = D.js("const v=document.querySelector('#lb video');return [v.currentTime,v.paused]")
    D.shot("2b-viewer")
    D.js("document.querySelector('#lb .lb-x').click()")
    D.js("document.querySelector('[data-mode=sfx]').click()")
    wait_for(lambda: "Format mp3" in names(), "back in SFX")
    need(v > 50, f"silent, at {at}")
    return f"level {v:.0f}, at {at}"


def t_move():
    src = HOME / "library/SFX/100% Boom #2 é.wav"
    dst = HOME / "library/SFX/Impacts/100% Boom #2 é.wav"
    D.js(CELL + """const c=cell('100% Boom #2 é'); c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300})); await sleep(200);
      document.querySelector('#ctx [data-a=move]').click(); await sleep(300);
      const b=[...document.querySelectorAll('#menu-opts .go')].find(b=>b.dataset.key==='SFX/Impacts'); if(!b) throw Error('no Impacts in the folder list'); b.click()""")
    wait_for(dst.exists, "the file in Impacts")
    need(not src.exists(), "the file is still in the old folder")


def t_live():
    d = HOME / "library/SFX/New Folder"
    d.mkdir()
    shutil.copy(HOME / "library/SFX/UI/Click Soft 01.wav", d / "Dropped In.wav")
    wait_for(lambda: "Dropped In" in names(), "the new file to show up by itself")


def t_editor():
    D.js(CELL + """const c=cell('Boom Cinematic Deep'); c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300})); await sleep(200);
      document.querySelector('#ctx [data-a=edit]').click(); await sleep(1500);
      const w=document.getElementById('ed-wave'),r=w.getBoundingClientRect(),o={bubbles:true,button:0,buttons:1,pointerId:1,clientX:r.left+r.width*.4,clientY:r.top+r.height*.8};
      try{w.dispatchEvent(new PointerEvent('pointerdown',o));w.dispatchEvent(new PointerEvent('pointerup',o))}catch(e){}
      document.getElementById('ed-split').click(); await sleep(500)""")
    D.shot("3-editor")
    D.js("document.getElementById('ed-play').click()")
    v = loudness(1.2)
    state = "" if v > 50 else f"{loudness.samples} samples, {sound_state()}"
    D.js("document.getElementById('ed-export').click()")
    out = HOME / "library/SFX/Impacts"
    wait_for(lambda: len(list(out.glob("Boom Cinematic Deep 0*.wav"))) == 2, "two exported parts")
    time.sleep(0.5)
    D.js("if(!document.getElementById('ed').hidden){document.getElementById('ed-close').click();document.getElementById('ed-close').click()}")
    need(v > 50, f"parts exported, but playback in the editor is silent: {state}")
    return f"2 parts, level {v:.0f}"


def heard_at(t0, within):
    """Milliseconds from t0 until the stand-in sound card got sound (only with PulseAudio)."""
    hits = [float(x) * 1000 for x in (OUT / "onsets.txt").read_text().split()]
    return next((round(h - t0) for h in hits if t0 - 5 <= h <= t0 + within), None)


class Busy:
    """Twice as many busy programs as the computer has cores."""

    def __enter__(self):
        self.p = [subprocess.Popen(["sh", "-c", "while :; do :; done"]) for _ in range(2 * (os.cpu_count() or 2))]

    def __exit__(self, *_):
        for p in self.p:
            p.kill()


def verdict(rows):
    """Every try has to move on and, where that can be measured, reach the sound card within 0.6 s."""
    stuck = [r for r in rows if not r["moved"]]
    card = (OUT / "onsets.txt").exists()
    ms = [heard_at(r["t"], 600) for r in rows] if card else []
    silent = [r for r, m in zip(rows, ms) if m is None]
    good = sorted(m for m in ms if m is not None)
    note = f"{len(rows)} tries, {len(stuck)} stuck, " + (f"{len(silent)} silent, heard after {good[len(good) // 2]} ms, slowest {good[-1]} ms" if good else "sound card not measured")
    need(not stuck and not silent, note + " " + json.dumps((stuck + silent)[:4]))
    return note


# one try: start a sound, see after 0.55 s whether its position moves, stop, and wait until it is quiet
TRY = """const sleep=ms=>new Promise(r=>setTimeout(r,ms)), rows=[];
  const attempt=async(what,go,end,i)=>{const n=window.__s.length,t=Date.now();go();await sleep(550);
    const p=window.__s.slice(n).filter(x=>x.what==='pos').map(x=>x.pos);
    rows.push({t,what,moved:p.length>2&&p.at(-1)-p[0]>.1,pos:p.slice(-2),last:window.__s.at(-1)});end();await sleep(i%25===24?6000:300+i*37%200)};"""


def t_many_grid():
    """200 sounds from the grid on a busy computer."""
    rows = []
    with Busy():
        for part in range(4):
            rows += D.js(TRY + CELL.replace("const sleep=ms=>new Promise(r=>setTimeout(r,ms));", "") + """
              const list=['Boom Cinematic Deep','Format mp3','Format flac','Format ogg','Format m4a','Format aiff'];
              for(let i=0;i<50;i++){const n=list[(i*5+a[0])%list.length],b=cell(n).querySelector('.pkey');
                await attempt(n,()=>b.click(),()=>document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})),i)}
              return rows""", part)
    return verdict(rows)


def t_many_editor():
    """100 starts from different places in the editor on a busy computer: the jump and play that used to freeze."""
    D.js(CELL + """const c=cell('Boom Cinematic Deep'); c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300})); await sleep(200);
      document.querySelector('#ctx [data-a=edit]').click(); await sleep(1500)""")
    rows = []
    with Busy():
        for part in range(2):
            rows += D.js(TRY + """const w=document.getElementById('ed-wave'),b=document.getElementById('ed-play');
              for(let i=0;i<50;i++){const r=w.getBoundingClientRect(),f=.05+.5*((i*7+a[0])%11)/11,o={bubbles:true,button:0,buttons:1,pointerId:1,clientX:r.left+r.width*f,clientY:r.top+r.height*.8};
                try{w.dispatchEvent(new PointerEvent('pointerdown',o));w.dispatchEvent(new PointerEvent('pointerup',o))}catch(e){}
                await attempt('from '+f.toFixed(2),()=>b.click(),()=>{if(b.classList.contains('on'))b.click()},i)}
              return rows""", part)
    D.js("document.getElementById('ed-close').click();if(!document.getElementById('ed').hidden)document.getElementById('ed-close').click()")
    return verdict(rows)


def t_many_videos():
    """Videos still play in WebKit's own player, which can freeze. How often, and does Cue get them going? For information."""
    D.js("document.querySelector('[data-mode=vfx]').click()")
    wait_for(lambda: "Test Pattern Clip" in names(), "the video in the grid")
    time.sleep(2)
    out = {}
    for busy in (False, True):
        if busy:
            hold = Busy()
            hold.__enter__()
        try:
            late = D.js(CELL + """const late=[];
              for(let i=0;i<20;i++){const c=cell('Test Pattern Clip');c.querySelector('.pkey').click();const t=performance.now();let ms=null;
                while(performance.now()-t<3500){await sleep(25);const v=c.querySelector('video');if(v&&!v.paused&&v.currentTime>.15&&v.currentTime<2.9){ms=Math.round(performance.now()-t-v.currentTime*1000);break}}
                late.push(ms);document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await sleep(350)}
              return late""")
        finally:
            if busy:
                hold.__exit__()
        good = [x for x in late if x is not None]
        out["busy computer" if busy else "idle computer"] = f"{len(late)} tries, {sum(x > 600 for x in good)} late, {len(late) - len(good)} never"
    D.js("document.querySelector('[data-mode=sfx]').click()")
    wait_for(lambda: "Format mp3" in names(), "back in SFX")
    return json.dumps(out)


def t_extract():
    out = D.js("return await window.__TAURI__.core.invoke('extract_audio',{path:a[0],dest:null})", str(HOME / "library/VFX/Overlays/Test Pattern Clip.mp4"))
    need(Path(out).is_file() and Path(out).stat().st_size > 10000, "no WAV written")
    return Path(out).name


def t_index():
    f = HOME / "library/LIBRARY.md"
    wait_for(f.exists, "LIBRARY.md")


def window(title):
    ids = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", title], capture_output=True, text=True).stdout.split()
    need(ids, f"no window called {title}")
    return ids[-1]


def xdo(*args):
    subprocess.run(["xdotool", *map(str, args)], check=True)


spots = {}


def find_spots():
    """Where things are in the window. The mouse tests run on a normally started app: WebKit
    ignores the real mouse while WebDriver controls it."""
    cue = window("^Cue$")
    xdo("windowsize", "--sync", cue, 980, 760)
    time.sleep(1.5)
    spots.update(D.js("""const m=e=>{const r=e.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]};const o={};
      for(const c of document.querySelectorAll('.cell')){o[c.querySelector('.name').textContent]=m(c.querySelector('.screen'));o['play '+c.querySelector('.name').textContent]=m(c.querySelector('.pkey'))}
      for(const b of document.querySelectorAll('#tree-rows [data-folder]'))o['folder '+b.dataset.folder]=m(b);return o"""))
    D.call("DELETE", D.sid)
    return len(spots)


def grab(name):
    subprocess.run(["import", "-window", "root", str(OUT / f"{name}.png")])


def start_plain(app):
    start([str(app)], cwd=str(app.parent))
    wait_for(lambda: subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "^Cue$"], capture_output=True, text=True).stdout.split(), "the window")
    time.sleep(3)
    cue = window("^Cue$")
    xdo("windowsize", "--sync", cue, 980, 760)
    xdo("windowmove", cue, 0, 0)
    xdo("windowactivate", "--sync", cue)
    time.sleep(2)
    grab("4a-plain")


def t_click():
    x, y = spots["play Boom Cinematic Deep"]
    xdo("mousemove", int(x), int(y))
    time.sleep(0.3)
    v = loudness(1.5, lambda: xdo("click", 1))
    grab("4a-click")
    need(v > 50, f"silent (level {v:.1f} from {loudness.samples} samples) " + " ".join(inputs()))
    return f"level {v:.0f}"


def carry(a, b, shot):
    """Press at a, move to b in small steps, let go."""
    xdo("mousemove", int(a[0]), int(a[1]))
    time.sleep(0.4)
    xdo("mousedown", 1)
    time.sleep(0.15)
    try:
        for i in range(1, 41):
            xdo("mousemove", int(a[0] + (b[0] - a[0]) * i / 40), int(a[1] + (b[1] - a[1]) * i / 40))
            time.sleep(0.04)
        time.sleep(0.5)
        grab(shot)
    finally:
        xdo("mouseup", 1)
    time.sleep(1.5)
    grab(shot + "-after")


def t_drag(name, expect, shot):
    def go():
        log = OUT / "drop_target.txt"
        with open(log, "w") as f:
            p = start([sys.executable, str(ROOT / "tests/linux/drop_target.py")], stdout=f)
        try:
            wait_for(lambda: "READY" in log.read_text(), "the drop window")
            time.sleep(1)
            xdo("windowmove", window("^Drop target$"), 1010, 100)
            xdo("windowactivate", "--sync", window("^Cue$"))
            time.sleep(0.5)
            carry(spots[name], (1130, 250), shot)
            got = [l[8:].strip() for l in log.read_text().splitlines() if l.startswith("DROPPED ")]
            need(got, "nothing arrived")
            path = urllib.parse.unquote(urllib.parse.urlparse(got[0]).path)
            need(path == str(expect), f"got {got[0]}")
            return got[0]
        finally:
            p.kill()
    return go


def t_drag_tree():
    """Dragging a tile onto a folder of the tree moves the file there."""
    src, dst = HOME / "library/SFX/Format flac.flac", HOME / "library/SFX/UI/Format flac.flac"
    carry(spots["Format flac"], spots["folder SFX/UI"], "4d-tree")
    wait_for(dst.exists, "the file in UI", 8)
    need(not src.exists(), "the file is still in the old folder")


def t_first(app):
    """The first sound after a start, followed closely."""
    subprocess.run(["pkill", "-f", "tauri-driver"])
    time.sleep(6)
    start(["tauri-driver"])
    time.sleep(2)
    D.open(app)
    wait_for(lambda: "Boom Cinematic Deep" in (names() or []), "the sounds")
    time.sleep(4)
    watch_players()
    t0 = D.js(CELL + "const t=Date.now();cell('Boom Cinematic Deep').querySelector('.pkey').click();return t")
    v = loudness(1.5)
    steps = D.js("return window.__s.slice(0,12).map(x=>(x.t-a[0])+' ms: '+x.pos.toFixed(2))", t0)
    note = f"level {v:.0f} from {loudness.samples} samples, {' '.join(inputs())}, {steps}"
    D.call("DELETE", D.sid)
    need(v > 50, note)
    return note


def t_trash():
    f = HOME / "library/SFX/Format ogg.ogg"
    D.js("await window.__TAURI__.core.invoke('recycle_items',{paths:[a[0]]})", str(f))
    need(not f.exists(), "the file is still there")


def t_setup(app):
    """First start in an empty folder, then Install with an app menu entry."""
    subprocess.run(["pkill", "-f", "tauri-driver"])
    time.sleep(1)
    start(["tauri-driver"])
    time.sleep(2)
    fresh = Path("/tmp/fresh cue")
    shutil.rmtree(fresh, ignore_errors=True)
    fresh.mkdir()
    exe = fresh / app.name
    shutil.copy(APP, exe)
    exe.chmod(0o755)
    D.open(exe)
    info = wait_for(lambda: D.js("return document.getElementById('setup').hidden?null:await window.__TAURI__.core.invoke('setup_info')"), "the setup screen")
    D.shot("5-setup")
    need(info["exe_dir"] == str(fresh), f"thinks it is in {info['exe_dir']}")
    text = D.js("return document.getElementById('setup').innerText")
    need(".exe" not in text and "Start menu" not in text, "Windows words on the setup screen")
    D.js("document.querySelector('#setup-mode [data-v=install]').click(); await new Promise(r=>setTimeout(r,300)); document.getElementById('setup-go').click()")
    home = Path(info["install_dir"])
    wait_for((home / "data/config.json").exists, "the data folder in " + str(home))
    wait_for((home / app.name).exists, "the app in " + str(home))
    wait_for(lambda: not exe.exists(), "the old copy to be removed")
    entry = Path.home() / ".local/share/applications/cue.desktop"
    need(entry.exists(), "no app menu entry")
    subprocess.run(["desktop-file-validate", str(entry)], check=True)
    wait_for(lambda: subprocess.run(["pgrep", "-f", str(home / app.name)], capture_output=True).stdout, "Cue to start again")
    subprocess.run(["pkill", "-f", str(home)])
    return str(home)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    app = prepare()
    if sys.argv[3:] == ["pipewire"]:
        for p in ("pipewire", "wireplumber", "pipewire-pulse"):
            start([p])
            time.sleep(1.5)
    else:
        subprocess.run(["pulseaudio", "--start", "--exit-idle-time=-1"], check=False)
    # GitHub's machines have no sound card. PulseAudio's null sink works in blocks of up to two seconds, so
    # "pulse" gets a pipe that is emptied at the speed of a real card, and notes when sound arrives.
    if sys.argv[3:] == ["pulse"]:
        fifo = Path(tempfile.mkdtemp()) / "speaker"
        sink = ["module-pipe-sink", f"file={fifo}", "format=s16le", "rate=44100", "channels=2"]
    else:
        sink = ["module-null-sink"]
    r = subprocess.run(["pactl", "load-module", *sink, "sink_name=cue"], capture_output=True, text=True)
    if sys.argv[3:] == ["pulse"]:
        start([sys.executable, str(ROOT / "tests/linux/speaker.py"), str(fifo), str(OUT / "onsets.txt")])
    results.append((r.returncode == 0, "sound device", f"{sys.argv[3:]} {sink[0]} {r.stdout.strip()} {r.stderr.strip()}"))
    subprocess.run(["pactl", "set-default-sink", "cue"], check=False)
    start(["openbox"])
    start(["tauri-driver"])
    time.sleep(2)
    step("app starts and lists the library", lambda: (D.open(app), t_starts())[1])
    if results[-1][0]:
        step("media loading, for information", t_media_probe)
        watch_players()
        step("nothing plays at first", t_silence)
        for n in ("Boom Cinematic Deep", "100% Boom #2 é", "Format mp3", "Format flac", "Format ogg", "Format m4a", "Format aiff", "Riser Short (audio-only)"):
            step("plays " + n, t_sound(n))
        step("shows images and videos", t_video)
        step("plays a video with sound", t_video_sound)
        step("plays a video in the viewer", t_viewer)
        step("200 sounds on a busy computer", t_many_grid)
        step("100 editor starts on a busy computer", t_many_editor)
        step("many videos, for information", t_many_videos)
        step("moves with the folder list", t_move)
        step("shows new files by itself", t_live)
        step("cuts, plays and exports", t_editor)
        step("extracts the sound of a video", t_extract)
        step("moves to the trash", t_trash)
        step("writes the index files", t_index)
        step("finds the tiles for the mouse tests", find_spots)
        step("starts normally", lambda: start_plain(app))
        step("plays on a real click", t_click)
        step("drags into another app", t_drag("Boom Cinematic Deep", HOME / "library/SFX/Impacts/Boom Cinematic Deep.wav", "4b-drag"))
        step("drags a name with odd characters", t_drag("100% Boom #2 é", HOME / "library/SFX/Impacts/100% Boom #2 é.wav", "4c-drag"))
        step("plays on a click right after a drag", t_click)
        step("drags onto a folder in the tree", t_drag_tree)
        subprocess.run(["pkill", "-f", str(HOME)])
        time.sleep(2)
        step("the first sound after a start", lambda: t_first(app))
        step("first run and install", lambda: t_setup(app))
    ok = all(r[0] for r in results)
    (OUT / "results.txt").write_text("\n".join(f"{'PASS' if p else 'FAIL'}  {n}  |  {note}" for p, n, note in results) + "\n")
    for p in procs:
        p.kill()
    subprocess.run(["pkill", "-f", "WebKitWebDriver"])
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
