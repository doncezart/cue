"""A steady sound card: empties a PulseAudio pipe at playing speed and notes when it gets how loud a sound."""
import array
import fcntl
import os
import sys
import time

RATE = 44100 * 4  # 16-bit stereo
fd = os.open(sys.argv[1], os.O_RDONLY)
try:
    fcntl.fcntl(fd, 1031, 8192)  # F_SETPIPE_SZ: about 46 ms of buffer
except OSError as e:
    print("pipe size:", e, flush=True)
log = open(sys.argv[2], "w", buffering=1)
start, taken = time.monotonic(), 0
while True:
    due = int((time.monotonic() - start) * RATE) - taken
    if due >= 4:
        data = os.read(fd, min(due // 4 * 4, 8192))
        if not data:
            break
        if any(data):
            s = array.array("h", data[: len(data) // 2 * 2])
            log.write(f"{time.time():.3f} {max(max(s), -min(s))}\n")
        taken += len(data)
        if due > RATE // 4:  # after a pause carry on from now, don't rush to catch up
            start, taken = time.monotonic(), 0
    time.sleep(0.004)
