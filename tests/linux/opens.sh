#!/bin/bash
# Starts the app and waits for its window. opens.sh <app> <name for the log and picture>
"$1" > "$2.log" 2>&1 &
app=$!
for _ in $(seq 60); do
  xdotool search --onlyvisible --name '^Cue$' > /dev/null 2>&1 && break
  sleep 0.5
done
sleep 5
import -window root "$2.png"
xdotool search --onlyvisible --name '^Cue$' > /dev/null && kill -0 $app && echo "the window opened" && result=0
tail -20 "$2.log"
kill $app 2> /dev/null
exit ${result:-1}
