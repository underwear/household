#!/bin/sh
# household-scout-browsers <browsers.lock> <amd64|arm64> <browsers folder>
# Playwright's browsers for one arch, without Playwright's own installer (which checks no digest): each archive the
# lock names for that arch downloaded, checked against its pinned sha256 before anything of it is unpacked, then
# unpacked into <folder>/<name with _>-<revision> and marked installed (INSTALLATION_COMPLETE), as Playwright lays it
# out. Any mismatch, a missing archive or a lock with nothing for the arch fails it.
set -eu

[ $# -eq 3 ] || { echo "usage: household-scout-browsers <browsers.lock> <amd64|arm64> <browsers folder>" >&2; exit 2; }
lock=$1 arch=$2 into=$3
case "$arch" in amd64|arm64) ;; *) echo "household-scout-browsers: no browsers for $arch" >&2; exit 2 ;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/household-browsers.XXXXXX")
trap 'rm -rf "$work"' EXIT
found=0
while read -r name revision for sha256 url extra; do
  case "$name" in ''|'#'*) continue ;; esac
  [ "$for" = "$arch" ] || continue
  case "$sha256" in *[!0-9a-f]*|'') echo "household-scout-browsers: $name $revision: not a sha256" >&2; exit 1 ;; esac
  [ ${#sha256} -eq 64 ] && [ -z "$extra" ] || { echo "household-scout-browsers: $name $revision: a line of the lock is not understood" >&2; exit 1; }
  file="$work/$name-$revision.zip"
  curl -fsSL --retry 3 -o "$file" "$url" || { echo "household-scout-browsers: $name $revision for $arch could not be downloaded" >&2; exit 1; }
  echo "$sha256  $file" | sha256sum -c - >/dev/null 2>&1 || { echo "household-scout-browsers: $name $revision for $arch does not match its pinned sha256" >&2; exit 1; }
  dir="$into/$(printf '%s' "$name" | tr - _)-$revision"
  mkdir -p "$dir"
  unzip -q "$file" -d "$dir"
  : > "$dir/INSTALLATION_COMPLETE"
  rm -f "$file"
  found=$((found + 1))
done < "$lock"
[ "$found" -gt 0 ] || { echo "household-scout-browsers: the lock has no browser for $arch" >&2; exit 1; }
echo "household-scout-browsers: $found browsers for $arch, each checked"
