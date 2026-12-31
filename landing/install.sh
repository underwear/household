#!/bin/sh
# Installs Household: curl -fsSL https://agents-household.dev/install.sh | sh
#
# Puts a release (house, its Codex, microsandbox, the web UI) in ~/.household/releases/<tag>, points
# ~/.household/current at it and ~/.household/bin/house at its binary. Run again to update; `house update` does the
# same. Nothing outside ~/.household is touched, and nothing needs sudo.
#
#   HOUSEHOLD_VERSION=v0.3.0   that release instead of the newest
#   HOUSEHOLD_HOME=...         another place than ~/.household
set -eu

REPO="underwear/household"
[ -n "${HOUSEHOLD_HOME:-}" ] || [ -n "${HOME:-}" ] || { printf 'household: HOME is not set: set HOUSEHOLD_HOME to where Household goes\n' >&2; exit 1; }
HOME_DIR="${HOUSEHOLD_HOME:-${HOME:-}/.household}"
DOWNLOADS="${HOUSEHOLD_DOWNLOADS:-https://github.com/$REPO/releases/download}"

say() { printf '%s\n' "$*"; }
fail() { printf 'household: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "needs $1"; }
need curl
need tar

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform="darwin-arm64" ;;
  Linux-x86_64 | Linux-amd64) platform="linux-x64" ;;
  Linux-aarch64 | Linux-arm64) platform="linux-arm64" ;;
  Darwin-x86_64) fail "Household runs on Apple silicon Macs, not Intel ones" ;;
  *) fail "no Household for $(uname -s) $(uname -m): macOS on Apple silicon, or Linux on x86_64 or arm64" ;;
esac

if [ "$platform" != "darwin-arm64" ]; then
  if [ ! -e /dev/kvm ]; then
    say "! /dev/kvm is missing: bots run in microVMs and need KVM (bare metal, or a VM/VPS with nested virtualization)."
  elif [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
    say "! /dev/kvm is not usable by $(id -un): add yourself to its group ($(stat -c %G /dev/kvm 2>/dev/null || echo kvm)), then log in again."
  fi
fi

if [ -n "${HOUSEHOLD_VERSION:-}" ]; then
  tag="$HOUSEHOLD_VERSION"
else
  tag="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$tag" ] || fail "could not find the newest release on GitHub"
fi

archive="household-$tag-$platform.tar.gz"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

say "Household $tag for $platform"
curl -fsSL --retry 3 -o "$tmp/$archive" "$DOWNLOADS/$tag/$archive" || fail "could not download $archive"
curl -fsSL --retry 3 -o "$tmp/SHA256SUMS" "$DOWNLOADS/$tag/SHA256SUMS" || fail "could not download SHA256SUMS"
expected="$(grep " $archive\$" "$tmp/SHA256SUMS" | cut -d ' ' -f 1)"
[ -n "$expected" ] || fail "SHA256SUMS has no line for $archive"
if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp/$archive" | cut -d ' ' -f 1)"
else actual="$(shasum -a 256 "$tmp/$archive" | cut -d ' ' -f 1)"; fi
[ "$actual" = "$expected" ] || fail "$archive does not match its checksum: not installed"

mkdir -p "$HOME_DIR/releases" "$HOME_DIR/bin"
tar -xzf "$tmp/$archive" -C "$tmp"
previous="$(readlink "$HOME_DIR/current" 2>/dev/null || true)"
rm -rf "$HOME_DIR/releases/$tag"
mv "$tmp/household-$tag-$platform" "$HOME_DIR/releases/$tag"
# A running daemon keeps the files it started from; it uses the new release once restarted.
ln -sfn "releases/$tag" "$HOME_DIR/current"
ln -sfn "../current/bin/house" "$HOME_DIR/bin/house"
# Kept: this release and the one before (to go back to); older ones go.
for old in "$HOME_DIR"/releases/*; do
  case "$old" in "$HOME_DIR/releases/$tag" | "$HOME_DIR/$previous") ;; *) rm -rf "$old" ;; esac
done

"$HOME_DIR/bin/house" --version >/dev/null || fail "the installed house does not run"

# What it says last: that it worked, notes (none of them an error), then what to do next. Nothing on stderr, and
# nothing after this point fails the install: each note and step is said as well as it can be.
set +e
was="${previous#releases/}"
if [ -z "$previous" ] || [ "$was" = "$tag" ]; then say "✓ Household $tag is installed in $HOME_DIR"
else say "✓ Household $tag is installed in $HOME_DIR (it was $was)"; fi

noted=""
note() { [ -n "$noted" ] || say ""; noted=1; say "Note: $*"; }

# A literal as a shell reads it back when it is pasted: as it is when it is plain, else in single quotes (a quote
# inside as '\'').
q() {
  case "$1" in
    "" | *[!A-Za-z0-9_./:@%+=,-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

for tool in python3 openssl; do
  command -v "$tool" >/dev/null 2>&1 || note "Household also needs $tool: install it (macOS: brew install $tool; Linux: your package manager)."
done

# Whether two paths are the same file: 0 yes, 1 no, 2 can't tell. `test -ef` first (a shell whose test lacks it errs or
# says neither yes nor no), then each path resolved (realpath, else its folder by `cd -P` and its links by readlink).
ef_test() { [ "$1" -ef "$2" ]; }
# same_file: begin
resolved() {
  if command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null && return 0; fi
  p=$1 n=0
  while [ -h "$p" ] && [ "$n" -lt 20 ]; do
    l=$(readlink "$p") || return 1
    case "$l" in /*) p=$l ;; *) p=$(dirname "$p")/$l ;; esac
    n=$((n + 1))
  done
  d=$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P) || return 1
  printf '%s/%s\n' "$d" "$(basename "$p")"
}
same_file() {
  [ "$1" = "$2" ] && return 0
  said=$( { ef_test "$1" "$2"; printf 'status=%s' "$?"; } 2>&1 )
  case "$said" in status=0) return 0 ;; status=1) return 1 ;; esac
  a=$(resolved "$1") && b=$(resolved "$2") && [ -n "$a" ] && [ -n "$b" ] || return 2
  [ "$a" = "$b" ]
}
# same_file: end

# The house this shell would run: ours (by any path or link to it, relative ones too), another one that comes first (an
# older install, another program), one that can't be told apart, or none.
ours="$HOME_DIR/bin/house"
found="$(command -v house 2>/dev/null)"
other="" unsure=""
case "$found" in
  "") ;;
  */*) same_file "$found" "$ours"; case $? in 0) ;; 1) other="$found" ;; *) unsure="$found" ;; esac ;;
  *) unsure="$found" ;;
esac
on_path=""
case ":$PATH:" in *":$HOME_DIR/bin:"* | *":$HOME_DIR/bin/:"*) on_path=1 ;; esac
[ -n "$found" ] && [ -z "$other" ] && [ -z "$unsure" ] && on_path=1
house_cmd="house"
[ -n "$on_path" ] && [ -z "$other" ] && [ -z "$unsure" ] || house_cmd=$(q "$ours")

if [ -z "$on_path" ]; then
  export_line="export PATH=$(q "$HOME_DIR/bin"):\"\$PATH\""
  if [ -n "${HOME:-}" ]; then
    shell_rc="$HOME/.profile"
    case "${SHELL:-}" in */zsh) shell_rc="$HOME/.zshrc" ;; */bash) shell_rc="$HOME/.bashrc" ;; esac
    note "$HOME_DIR/bin is not on your PATH yet. To add it, for new terminals and this one:"
    # printf, not echo: zsh's echo turns a backslash in the path into another character.
    say "  printf '%s\\n' $(q "$export_line") >> $(q "$shell_rc") && $export_line"
  else
    note "$HOME_DIR/bin is not on your PATH yet. To add it in this terminal (and to your shell's startup file, to keep it):"
    say "  $export_line"
  fi
fi
if [ -n "$other" ]; then
  note "\`house\` runs another copy here: $other (an older Household, or another program)."
  say "  Remove it, or put $HOME_DIR/bin first in your PATH. Until then, use the full path, as below."
elif [ -n "$unsure" ]; then
  note "\`house\` here is $unsure, which can't be told to be this one: use the full path, as below."
fi
if [ -n "$previous" ] && [ "$was" != "$tag" ]; then
  note "If Household is running, it keeps the release it started from. Restart it to use $tag:"
  say "  \`$house_cmd service restart\` if it runs as a login service; otherwise stop it (\`$house_cmd stop\` if setup started"
  say "  it in the background, Ctrl-C where it runs in a terminal), then \`$house_cmd start\`. One of a release without"
  say "  \`house stop\` isn't stopped by it: Ctrl-C where it runs, or SIGTERM to its process (the same graceful stop)."
fi

# `house onboard` opens the browser's setup in a release that has `--cli` for the terminal's; an older one asks in the
# terminal, and the browser's setup is the dashboard's. Whether a workspace is set up: the config, as the release reads it.
browser_setup=""
"$ours" onboard --help 2>/dev/null | grep -q -e "--cli" && browser_setup=1
# Its `house ls` failing (a config it can't read): not known either way, so both are said.
set_up="" unknown=""
if listed=$("$ours" ls 2>/dev/null) && [ -n "$listed" ]; then
  printf '%s\n' "$listed" | grep -qx "no workspaces" || set_up=1
else
  unknown=1
fi

say ""
if [ -n "$unknown" ]; then
  if [ -n "$browser_setup" ]; then
    say "Next: if you haven't set up a workspace yet, \`$house_cmd onboard\` (or \`$house_cmd onboard --cli\`). Otherwise: \`$house_cmd dashboard\`."
  else
    say "Next: if you haven't set up a workspace yet, \`$house_cmd onboard\`. Otherwise: \`$house_cmd dashboard\` (with Household running)."
  fi
elif [ -n "$set_up" ]; then
  say "Next: \`$house_cmd dashboard\` opens the dashboard (with Household running)."
elif [ -n "$browser_setup" ]; then
  say "Next, set up your first workspace (an account, a messenger, your first bot), one of two ways:"
  say ""
  say "  In the browser (it starts Household and opens its setup):"
  say "    $house_cmd onboard"
  say ""
  say "  In the terminal, step by step:"
  say "    $house_cmd onboard --cli"
else
  say "Next, set up your first workspace (an account, a messenger, your first bot), one of two ways:"
  say ""
  say "  In the browser: start Household and leave it running,"
  say "    $house_cmd start"
  say "  then, in a second terminal, open the dashboard and its guided setup:"
  say "    $house_cmd dashboard"
  say ""
  say "  In the terminal, step by step:"
  say "    $house_cmd onboard"
fi
exit 0
