#!/bin/bash
# Dia guard, run at login by a LaunchAgent (see install-dia-guard.sh).
#  1. If Dia is not running, start it with its debug port (127.0.0.1 only;
#     Chromium binds the port to loopback unless --remote-debugging-address is given).
#     A Dia that is already running is never quit or restarted.
#  2. Then watch Dia. When a Dia process exits, record what was running so a
#     kill can be traced: the process list, recent runningboard lines, and
#     the browserctrl usage log tail. It never relaunches Dia.
set -u
PORT="${DIA_DEBUG_PORT:-9223}"
EXT="${BROWSERCTRL_EXTENSION:-$HOME/Code/tools/browserctrl/extension}"
LOG_DIR="$HOME/Library/Logs/browserctrl"
LOG="$LOG_DIR/dia-exits.log"
USAGE_DIR="$HOME/Library/Application Support/browserctrl/usage"
mkdir -p "$LOG_DIR"

dia_pid() { /usr/bin/pgrep -x Dia | head -1; }

if [ -z "$(dia_pid)" ]; then
  args=(--remote-debugging-port="$PORT")
  [ -d "$EXT" ] && args+=(--load-extension="$EXT")
  /usr/bin/open -a Dia --args "${args[@]}"
  echo "$(date '+%F %T') started Dia with port $PORT" >> "$LOG"
fi

last=""
while true; do
  pid="$(dia_pid)"
  if [ -n "$last" ] && [ "$pid" != "$last" ]; then
    {
      echo "=== $(date '+%F %T') Dia pid $last exited (now: ${pid:-not running})"
      echo "--- processes"
      /bin/ps -axo pid,ppid,lstart,command | /usr/bin/grep -iE "kill|osascript|browserctrl|Dia.app|claude|codex|node " | /usr/bin/grep -v grep | /usr/bin/cut -c1-300
      echo "--- runningboard / loginwindow, last 20s"
      /usr/bin/log show --last 20s --style compact --predicate 'eventMessage CONTAINS[c] "dia" AND (process == "runningboardd" OR process == "loginwindow" OR process == "launchd")' 2>/dev/null | /usr/bin/tail -40 | /usr/bin/cut -c1-300
      echo "--- browserctrl usage, last lines"
      f="$(/bin/ls -t "$USAGE_DIR" 2>/dev/null | head -1)"
      [ -n "$f" ] && /usr/bin/tail -15 "$USAGE_DIR/$f" | /usr/bin/cut -c1-300
    } >> "$LOG" 2>&1
  fi
  last="$pid"
  sleep 2
done
