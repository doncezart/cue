"""A steady sound card: empties a PulseAudio pipe at playing speed and notes when sound starts."""
import fcntl
import os
import sys
import time

RATE = 44100 * 4
fd = os.open(sys.argv[1], os.O_RDONLY)
try:
    fcntl.fcntl(fd, 1031, 8192)
except OSError as e:
    print("pipe size:", e, flush=True)
log = open(sys.argv[2], "w", buffering=1)
start, taken, quiet, last = time.monotonic(), 0, 99, 0
while True:
    due = int((time.monotonic() - start) * RATE) - taken
    if due >= 4:
        data = os.read(fd, min(due // 4 * 4, 8192))
        if not data:
            break
        now = time.monotonic()
        if now - last > 0.1:  # nothing came for a while: that was silence too
            quiet = 99
        last = now
        if any(data):
            if quiet > 0.1:
                log.write(f"{time.time():.4f}\n")
            quiet = 0
        else:
            quiet += len(data) / RATE
        taken += len(data)
        if due > RATE // 4:
            start, taken = now, 0
    time.sleep(0.004)
