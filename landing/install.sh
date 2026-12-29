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
HOME_DIR="${HOUSEHOLD_HOME:-$HOME/.household}"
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

# What it says last: that it worked, notes (none of them an error), then what to do next. Nothing on stderr.
was="${previous#releases/}"
if [ -z "$previous" ] || [ "$was" = "$tag" ]; then say "✓ Household $tag is installed in $HOME_DIR"
else say "✓ Household $tag is installed in $HOME_DIR (it was $was)"; fi

noted=""
note() { [ -n "$noted" ] || say ""; noted=1; say "Note: $*"; }

for tool in python3 openssl; do
  command -v "$tool" >/dev/null 2>&1 || note "Household also needs $tool: install it (macOS: brew install $tool; Linux: your package manager)."
done

# The house this shell would run: ours (by any path or link to it), another one that comes first (an older install,
# another program), or none.
found="$(command -v house 2>/dev/null || true)"
other=""
case "$found" in /*) [ "$found" = "$HOME_DIR/bin/house" ] || [ "$found" -ef "$HOME_DIR/bin/house" ] || other="$found" ;; esac
on_path=""
case ":$PATH:" in *":$HOME_DIR/bin:"* | *":$HOME_DIR/bin/:"*) on_path=1 ;; esac
[ -z "$found" ] || [ -n "$other" ] || on_path=1
house_cmd="house"
[ -n "$on_path" ] && [ -z "$other" ] || house_cmd="$HOME_DIR/bin/house"

if [ -z "$on_path" ]; then
  shell_rc="$HOME/.profile"
  case "${SHELL:-}" in */zsh) shell_rc="$HOME/.zshrc" ;; */bash) shell_rc="$HOME/.bashrc" ;; esac
  note "$HOME_DIR/bin is not on your PATH yet. To add it, for new terminals and this one:"
  say "  echo 'export PATH=\"$HOME_DIR/bin:\$PATH\"' >> $shell_rc && export PATH=\"$HOME_DIR/bin:\$PATH\""
fi
if [ -n "$other" ]; then
  note "\`house\` runs another copy here: $other (an older Household, or another program)."
  say "  Remove it, or put $HOME_DIR/bin first in your PATH. Until then, use the full path, as below."
fi
if [ -n "$previous" ]; then
  note "If Household is running, it keeps the release it started from. Restart it to use $tag:"
  say "  Ctrl-C and \`$house_cmd start\` again, or restart its service."
fi

# `house onboard` opens the browser's setup in a release that has `--cli` for the terminal's; an older one asks in the
# terminal, and the browser's setup is the dashboard's.
browser_setup=""
"$HOME_DIR/bin/house" onboard --help 2>/dev/null | grep -q -e "--cli" && browser_setup=1

say ""
if [ -n "$previous" ]; then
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
  say "  In the terminal, step by step (when it is done, it offers to start Household):"
  say "    $house_cmd onboard"
fi
