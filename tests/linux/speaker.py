"""Stands in for a sound card: takes sound from a PulseAudio pipe at exactly the speed it plays."""
import fcntl
import os
import sys
import time

RATE = 44100 * 2 * 2  # 16-bit stereo
fd = os.open(sys.argv[1], os.O_RDONLY)
fcntl.fcntl(fd, 1031, 8192)  # F_SETPIPE_SZ: about 46 ms of buffer
start, taken = time.monotonic(), 0
while True:
    due = int((time.monotonic() - start) * RATE) - taken
    if due >= 4:
        data = os.read(fd, min(due // 4 * 4, 8192))
        if not data:
            break
        taken += len(data)
        # after a pause (nothing to take) carry on from now, don't rush to catch up
        if due > RATE // 4:
            start, taken = time.monotonic(), 0
    time.sleep(0.005)
