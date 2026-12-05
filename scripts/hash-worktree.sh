#!/usr/bin/env bash
# Prints one SHA-256 over every file and symlink under <dir>, node_modules and lockfiles included.
set -euo pipefail

if [[ $# -ne 1 || ! -d $1 ]]; then
	echo "usage: $0 <dir>" >&2
	exit 2
fi
cd "$1"

{
	find . -type f -print0 | xargs -0 sha256sum | sed -E 's/^([0-9a-f]{64})  (.*)$/\2\tfile \1/'
	find . -type l -print0 | while IFS= read -r -d '' link; do
		printf '%s\tlink %s\n' "$link" "$(readlink "$link")"
	done
} | LC_ALL=C sort | sha256sum | cut -d' ' -f1
