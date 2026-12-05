#!/usr/bin/env bash
# Builds the extension, installs it as a dev extension into an isolated Zed Preview
# data dir, and opens <project> there, optionally at <file[:line[:col]]>.
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ! -d $1 ]]; then
	echo "usage: $0 <project> [file[:line[:col]]]" >&2
	exit 2
fi

repo=$(cd "$(dirname "$0")/.." && pwd)
project=$(cd "$1" && pwd)
sandbox=${ANGULAR_ZED_SANDBOX:-/tmp/angular-zed-sandbox}
zed="/Applications/Zed Preview.app/Contents/MacOS/zed"
pid_file="$sandbox/zed.pid"

command -v cargo >/dev/null || PATH="/opt/homebrew/opt/rustup/bin:$PATH"
cargo build --quiet --release --target wasm32-wasip2 --manifest-path "$repo/Cargo.toml"
cp "$repo/target/wasm32-wasip2/release/angular.wasm" "$repo/extension.wasm"

if [[ -f $pid_file ]]; then
	old_pid=$(cat "$pid_file")
	if ps -p "$old_pid" -o command= | grep -qF -- "--user-data-dir $sandbox "; then
		kill "$old_pid"
		for _ in {1..50}; do kill -0 "$old_pid" 2>/dev/null && sleep 0.2; done
		kill -0 "$old_pid" 2>/dev/null && kill -9 "$old_pid"
	fi
	rm "$pid_file"
fi

# Zed loads every directory under extensions/installed, and treats a symlink there as a
# dev extension that it never updates. Removing the index makes Zed rebuild it from
# extension.toml on startup.
mkdir -p "$sandbox/extensions/installed" "$sandbox/config" "$sandbox/logs"
ln -sfn "$repo" "$sandbox/extensions/installed/angular"
rm -f "$sandbox/extensions/index.json"

cat >"$sandbox/config/settings.json" <<'JSON'
{
  "session": { "trust_all_worktrees": true, "restore_unsaved_buffers": false },
  "restore_on_startup": "none",
  "telemetry": { "diagnostics": false, "metrics": false },
  "auto_update": false
}
JSON

# On macOS Zed writes its log to ~/Library/Logs/Zed even with --user-data-dir, unless
# stdout is a terminal. script(1) gives Zed a pty and copies its output into the sandbox.
# ZED_STATELESS skips the single-instance port, so a running Zed Preview is left alone.
paths=("$project")
[[ $# -eq 2 ]] && paths+=("$project/$2")
ZED_STATELESS=1 script -q -F "$sandbox/logs/Zed.log" \
	"$zed" --user-data-dir "$sandbox" "${paths[@]}" </dev/null >/dev/null 2>&1 &
script_pid=$!

zed_pid=
for _ in {1..50}; do
	zed_pid=$(pgrep -P "$script_pid" || true)
	[[ -n $zed_pid ]] && break
	sleep 0.1
done
if [[ -z $zed_pid ]]; then
	echo "Zed did not start; see $sandbox/logs/Zed.log" >&2
	exit 1
fi
echo "$zed_pid" >"$pid_file"
echo "Zed pid $zed_pid, data dir $sandbox, log $sandbox/logs/Zed.log"
