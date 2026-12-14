"""Drives the real app on Linux: plays sounds and records what comes out, moves, cuts, extracts,
and drags a file into another window. Needs tauri-driver, WebKitWebDriver, xdotool, openbox,
pulseaudio and python3-gi, and a display (xvfb-run).

    python3 tests/linux/run.py <Cue binary or AppImage> <folder for results>
"""
import array
import base64
import json
import os
import shutil
import subprocess
import sys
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
        self.call("POST", self.sid + "/timeouts", {"script": 60000})

    def js(self, code, *args):
        """Run async code in the page; `return` gives the result back."""
        src = "const a=[...arguments],cb=a.pop();(async()=>{" + code + "})().then(v=>cb({v}),e=>cb({e:String(e&&e.stack||e)}));"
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


def loudness(seconds=1.2):
    """Record what the speakers get; returns the RMS level (0 to 32767)."""
    raw = subprocess.run(["timeout", str(seconds), "parec", "-d", "cue.monitor", "--format=s16le", "--rate=44100", "--channels=1"], capture_output=True).stdout
    s = array.array("h", raw[: len(raw) // 2 * 2])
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


def play(name, seconds=1.0):
    r = D.js(CELL + """
      const c=cell(a[0]); if(!c) return {miss:1}; c.scrollIntoView({block:'center'});
      c.querySelector('.pkey').click(); await sleep(a[1]*1000);
      const c2=cell(a[0]); return {t:c2.querySelector('.t').textContent,st:document.querySelector('#app').innerText.match(/Can.t play.*/)?.[0]||''}""", name, seconds)
    need(not r.get("miss"), "no tile called " + name)
    return r


def stop():
    D.js("document.activeElement.blur(); window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))")
    time.sleep(0.3)


def t_silence():
    v = loudness()
    need(v < 5, f"the recorder already hears {v:.0f}")


def t_sound(name):
    def go():
        D.js(CELL + "const c=cell(a[0]); if(!c) throw Error('no tile'); c.querySelector('.pkey').click()", name)
        v = loudness(1.6)
        state = D.js(CELL + "return cell(a[0]).querySelector('.t').textContent", name)
        stop()
        need(v > 50, f"silent (level {v:.1f}, timer {state})")
        return f"level {v:.0f}"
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
    D.js("document.getElementById('ed-export').click()")
    out = HOME / "library/SFX/Impacts"
    wait_for(lambda: len(list(out.glob("Boom Cinematic Deep 0*.wav"))) == 2, "two exported parts")
    time.sleep(0.5)
    D.js("if(!document.getElementById('ed').hidden){document.getElementById('ed-close').click();document.getElementById('ed-close').click()}")
    need(v > 50, f"parts exported, but playback in the editor is silent (level {v:.1f})")
    return f"2 parts, level {v:.0f}"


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


def t_drag(name, expect):
    def go():
        log = OUT / "drop_target.txt"
        with open(log, "w") as f:
            p = start([sys.executable, str(ROOT / "tests/linux/drop_target.py")], stdout=f)
        try:
            wait_for(lambda: "READY" in log.read_text(), "the drop window")
            time.sleep(1)
            cue, target = window("^Cue$"), window("^Drop target$")
            xdo("windowsize", "--sync", cue, 980, 760)
            xdo("windowmove", cue, 0, 0)
            xdo("windowmove", target, 1010, 100)
            time.sleep(1.5)
            pos = D.js(CELL + "const c=cell(a[0]); c.scrollIntoView({block:'center'}); await sleep(400); const r=cell(a[0]).querySelector('.screen').getBoundingClientRect(); return [r.left+r.width/2,r.top+r.height/2]", name)
            geo = dict(l.split("=") for l in subprocess.run(["xdotool", "getwindowgeometry", "--shell", cue], capture_output=True, text=True).stdout.split())
            x, y = int(geo["X"]) + int(pos[0]), int(geo["Y"]) + int(pos[1])
            xdo("windowactivate", "--sync", cue)
            xdo("mousemove", x, y)
            time.sleep(0.3)
            xdo("mousedown", 1)
            for i in range(1, 31):
                xdo("mousemove", int(x + (1130 - x) * i / 30), int(y + (250 - y) * i / 30))
                time.sleep(0.04)
            subprocess.run(["import", "-window", "root", str(OUT / "4-dragging.png")])
            time.sleep(0.4)
            xdo("mouseup", 1)
            time.sleep(1.5)
            got = [l[8:].strip() for l in log.read_text().splitlines() if l.startswith("DROPPED ")]
            need(got, "nothing arrived")
            path = urllib.parse.unquote(urllib.parse.urlparse(got[0]).path)
            need(path == str(expect), f"got {got[0]}")
            return got[0]
        finally:
            subprocess.run(["xdotool", "mouseup", "1"])
            p.kill()
    return go


def t_drag_tree():
    """Dragging a tile onto a folder of the tree moves the file there."""
    src, dst = HOME / "library/SFX/Format flac.flac", HOME / "library/SFX/UI/Format flac.flac"
    cue = window("^Cue$")
    geo = dict(l.split("=") for l in subprocess.run(["xdotool", "getwindowgeometry", "--shell", cue], capture_output=True, text=True).stdout.split())
    a, b = D.js(CELL + """const c=cell('Format flac'); c.scrollIntoView({block:'center'}); await sleep(400); const m=r=>[r.left+r.width/2,r.top+r.height/2];
      const row=[...document.querySelectorAll('#tree-rows .trow')].find(r=>/^UI\\b/.test(r.textContent.trim())); return [m(cell('Format flac').querySelector('.screen').getBoundingClientRect()),m(row.getBoundingClientRect())]""")
    ox, oy = int(geo["X"]), int(geo["Y"])
    xdo("mousemove", int(ox + a[0]), int(oy + a[1]))
    time.sleep(0.3)
    xdo("mousedown", 1)
    for i in range(1, 31):
        xdo("mousemove", int(ox + a[0] + (b[0] - a[0]) * i / 30), int(oy + a[1] + (b[1] - a[1]) * i / 30))
        time.sleep(0.04)
    time.sleep(0.5)
    xdo("mouseup", 1)
    wait_for(dst.exists, "the file in UI", 8)
    need(not src.exists(), "the file is still in the old folder")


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
    subprocess.run(["pulseaudio", "--start", "--exit-idle-time=-1"], check=False)
    subprocess.run(["pactl", "load-module", "module-null-sink", "sink_name=cue"], check=False, stdout=subprocess.DEVNULL)
    subprocess.run(["pactl", "set-default-sink", "cue"], check=False)
    start(["openbox"])
    start(["tauri-driver"])
    time.sleep(2)
    step("app starts and lists the library", lambda: (D.open(app), t_starts())[1])
    if results[-1][0]:
        step("media loading, for information", t_media_probe)
        step("nothing plays at first", t_silence)
        for n in ("Boom Cinematic Deep", "100% Boom #2 é", "Format mp3", "Format flac", "Format ogg", "Format m4a", "Format aiff", "Riser Short (audio-only)"):
            step("plays " + n, t_sound(n))
        step("shows images and videos", t_video)
        step("drags into another app", t_drag("Boom Cinematic Deep", HOME / "library/SFX/Impacts/Boom Cinematic Deep.wav"))
        step("drags a name with odd characters", t_drag("100% Boom #2 é", HOME / "library/SFX/100% Boom #2 é.wav"))
        step("drags onto a folder in the tree", t_drag_tree)
        step("moves with the folder list", t_move)
        step("shows new files by itself", t_live)
        step("cuts, plays and exports", t_editor)
        step("extracts the sound of a video", t_extract)
        step("moves to the trash", t_trash)
        step("writes the index files", t_index)
        step("first run and install", lambda: t_setup(app))
    ok = all(r[0] for r in results)
    (OUT / "results.txt").write_text("\n".join(f"{'PASS' if p else 'FAIL'}  {n}  |  {note}" for p, n, note in results) + "\n")
    for p in procs:
        p.kill()
    subprocess.run(["pkill", "-f", "WebKitWebDriver"])
    sys.exit(0 if ok else 1)


main()
