#!/bin/sh
# household-apt-snapshot <YYYYMMDDTHHMMSSZ> <config file>
# Writes an apt configuration (`APT_CONFIG=<config file>`) under which apt reads only Debian's snapshot of that moment
# (snapshot.debian.org: the same files whenever the image is rebuilt, their Release files signed by the image's Debian
# keys) for this image's Debian release, main, updates and security, and no other source (the image's own lists,
# Docker's among them, are left as they are and unused). Only the build uses it: the image's apt is unchanged after.
set -eu

[ $# -eq 2 ] || { echo "usage: household-apt-snapshot <YYYYMMDDTHHMMSSZ> <config file>" >&2; exit 2; }
stamp=$1 config=$2
case "$stamp" in [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;; *) echo "household-apt-snapshot: $stamp is not a snapshot time" >&2; exit 2 ;; esac
# The image's own release file (a test names another).
os_release=${HOUSEHOLD_OS_RELEASE:-/etc/os-release}
. "$os_release"
[ -n "${VERSION_CODENAME:-}" ] || { echo "household-apt-snapshot: no Debian release named in $os_release" >&2; exit 1; }
# https once the image has its CA certificates; before (a slim base), plain http: apt checks every file against the
# signed Release either way.
scheme=http
[ -f /etc/ssl/certs/ca-certificates.crt ] && scheme=https
keys=/usr/share/keyrings/debian-archive-keyring.gpg
dir=$(dirname "$config")
mkdir -p "$dir/sources.list.d"
{
  echo "deb [signed-by=$keys] $scheme://snapshot.debian.org/archive/debian/$stamp $VERSION_CODENAME main"
  echo "deb [signed-by=$keys] $scheme://snapshot.debian.org/archive/debian/$stamp $VERSION_CODENAME-updates main"
  echo "deb [signed-by=$keys] $scheme://snapshot.debian.org/archive/debian-security/$stamp $VERSION_CODENAME-security main"
} > "$dir/sources.list"
{
  echo "Dir::Etc::SourceList \"$dir/sources.list\";"
  echo "Dir::Etc::SourceParts \"$dir/sources.list.d\";"
  echo 'Acquire::Check-Valid-Until "false";'
  echo 'Acquire::Retries "5";'
} > "$config"
