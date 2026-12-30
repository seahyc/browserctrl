#!/bin/bash
# Install the Dia guard LaunchAgent for the current user (macOS).
# RunAtLoad only, no KeepAlive: a restarted guard must never start Dia again
# after a crash or kill. Dia is started only at login.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
ext="${BROWSERCTRL_EXTENSION:-$(cd "$here/../../extension" && pwd)}"
dest="$HOME/.local/bin/dia-guard"
plist="$HOME/Library/LaunchAgents/com.seahyc.dia-guard.plist"
mkdir -p "$HOME/.local/bin" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/browserctrl"
install -m 755 "$here/dia-guard.sh" "$dest"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.seahyc.dia-guard</string>
  <key>ProgramArguments</key><array><string>$dest</string></array>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>BROWSERCTRL_EXTENSION</key><string>$ext</string></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/browserctrl/dia-guard.err</string>
</dict></plist>
PLIST
launchctl bootout "gui/$(id -u)/com.seahyc.dia-guard" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "installed: $plist -> $dest"
