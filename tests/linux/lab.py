"""Temporary: which way of playing a sound survives a sleeping sound system?
    lab.py <cue> <results> <pulse|pulse-awake|pipewire>"""
import sys
import run as R
from run import D, HOME, OUT, subprocess, time, json

MODE = sys.argv[3]
PLAY = """
  const sleep=ms=>new Promise(r=>setTimeout(r,ms)), way=a[0], i=a[1], L=window.__lab=window.__lab||{kicks:0};
  if(!L.raw){L.raw=await Promise.all(a[2].map(async p=>(await fetch(window.__TAURI__.core.convertFileSrc(p))).blob()));L.urls=L.raw.map(b=>URL.createObjectURL(b));L.el=new Audio()}
  const u=L.urls[i%L.urls.length], el=L.el; L.kicks=0; L.way=way;
  if(way==='webaudio'){L.ctx=L.ctx||new AudioContext();await L.ctx.resume();const b=await L.ctx.decodeAudioData(await L.raw[i%L.raw.length].arrayBuffer());L.node=L.ctx.createBufferSource();L.node.buffer=b;L.node.connect(L.ctx.destination);L.node.start();return 0}
  if(way==='fresh')L.el=new Audio(u); else el.src=u;
  await L.el.play();
  const fix={kick:async m=>{m.pause();await m.play()},nudge:async m=>{m.currentTime=0.001},reload:async m=>{m.src=u;await m.play()}}[way];
  if(fix)(async()=>{for(let n=0;n<4;n++){await sleep(250);if(L.el.currentTime>0.01)break;L.kicks++;await fix(L.el)}})();
  return 0"""
STOP = """const L=window.__lab; let r={t:L.way==='webaudio'?L.ctx.currentTime:L.el.currentTime,kicks:L.kicks}; if(L.way==='webaudio'){L.node.stop();await L.ctx.suspend()}else L.el.pause(); return r"""


def sinks():
    return subprocess.run(["pactl", "list", "short", "sinks"], capture_output=True, text=True).stdout.strip().split("\t")[-1]


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    app = R.prepare()
    if MODE == "pipewire":
        for p in ("pipewire", "wireplumber", "pipewire-pulse"):
            R.start([p])
            time.sleep(1.5)
    else:
        subprocess.run(["pulseaudio", "--start", "--exit-idle-time=-1"])
    subprocess.run(["pactl", "load-module", "module-null-sink", "sink_name=cue"])
    subprocess.run(["pactl", "set-default-sink", "cue"])
    if MODE == "pulse-awake":
        subprocess.run(["pactl", "unload-module", "module-suspend-on-idle"])
    R.start(["openbox"])
    R.start(["tauri-driver"])
    time.sleep(2)
    D.open(app)
    time.sleep(3)
    files = [str(HOME / "library/SFX" / f) for f in ("Impacts/Boom Cinematic Deep.wav", "Format mp3.mp3", "Format m4a.m4a", "Format flac.flac")]
    lines = [MODE + ": " + subprocess.run(["pactl", "info"], capture_output=True, text=True).stdout.replace("\n", " ; ")[:400]]
    for way in ("plain", "kick", "nudge", "reload", "fresh", "webaudio", "plain"):
        got = []
        for i in range(8):
            time.sleep(7)
            before = sinks()
            try:
                D.js(PLAY, way, i, files)
                v = R.loudness(1.3)
                r = D.js(STOP)
                got.append([before[:4], round(v), round(r["t"], 2), r["kicks"]])
            except Exception as e:
                got.append(["error", str(e)[:80]])
        bad = sum(1 for g in got if g[0] == "error" or g[1] < 50)
        lines.append(f"{way:9} silent {bad}/8  [sink before, level, position, fixes] {json.dumps(got)}")
        print(lines[-1], flush=True)
    (OUT / "results.txt").write_text("\n".join(lines) + "\n")
    for p in R.procs:
        p.kill()


main()
