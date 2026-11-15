#!/bin/sh
# Developer preflight only. Does not boot a VM or install system components.
set -eu
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  echo 'This preflight requires Apple Silicon macOS.' >&2
  exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
probe_dir=$(mktemp -d "${TMPDIR:-/tmp}/deepfield-vz-probe.XXXXXX")
trap 'rm -rf "$probe_dir"' EXIT HUP INT TERM
swiftc -module-cache-path "$probe_dir/cache" \
  "$script_dir/platform-probe.swift" -o "$probe_dir/probe"
codesign --force --sign - \
  --entitlements "$script_dir/virtualization.entitlements.plist" "$probe_dir/probe"
"$probe_dir/probe"
