#!/bin/sh
# household-scout-tools: the standard scout image's tools (src/scout-image/Dockerfile; scouts v2, decision P2).
#   household-scout-tools --record <file>  each tool's version as JSON: the build writes /etc/household/scout-image.json
#                                          (shown to owners, never trusted for a decision)
#   household-scout-tools --check          each tool is there and runs, offline, as the agent, and a headless Chromium
#                                          opens a page: CI's smoke test of the pushed digest (scripts/scout-image.ts)
set -eu

TOOLS_DIR=/opt/household/scout-tools
NODE_MAJOR=22
# name|command|its version argument: each on PATH, its version said on the first line.
TOOLS='node|node|--version
npm|npm|--version
playwright|playwright|--version
ffmpeg|ffmpeg|-version
yt-dlp|yt-dlp|--version
git|git|--version
jq|jq|--version
python3|python3|--version
pip|pip3|--version
rg|rg|--version
unzip|unzip|-v
curl|curl|--version'

versions() {
  printf '%s\n' "$TOOLS" | while IFS='|' read -r name command argument; do
    command -v "$command" >/dev/null 2>&1 || { echo "household-scout-tools: $name ($command) is missing" >&2; exit 1; }
    said=$("$command" "$argument" </dev/null 2>&1) || { echo "household-scout-tools: $name does not run" >&2; exit 1; }
    version=$(printf '%s\n' "$said" | head -n 1)
    [ -n "$version" ] || { echo "household-scout-tools: $name says no version" >&2; exit 1; }
    printf '%s\t%s\n' "$name" "$version"
  done
}

case "${1:-}" in
  --record)
    [ -n "${2:-}" ] || { echo "usage: household-scout-tools --record <file>" >&2; exit 2; }
    mkdir -p "$(dirname "$2")"
    list=$(versions)
    printf '%s\n' "$list" | python3 -c 'import json, sys; tools = dict(line.rstrip("\n").split("\t", 1) for line in sys.stdin if line.strip()); json.dump({"image": "household-scout", "tools": tools}, open(sys.argv[1], "w"), indent=2, sort_keys=True); open(sys.argv[1], "a").write("\n")' "$2"
    ;;
  --check)
    [ "$(id -un)" = agent ] || { echo "household-scout-tools: runs as $(id -un), not the harness image's agent" >&2; exit 1; }
    versions
    node --version | grep -q "^v$NODE_MAJOR\." || { echo "household-scout-tools: node is $(node --version), not $NODE_MAJOR" >&2; exit 1; }
    expected=$(cd "$TOOLS_DIR" && node -p 'require("./package.json").dependencies.playwright')
    playwright --version | grep -qx "Version $expected" || { echo "household-scout-tools: playwright is $(playwright --version), not $expected" >&2; exit 1; }
    # A page in headless Chromium with no network at all: the browser is there, readable by the agent, and starts.
    (cd "$TOOLS_DIR" && node -e '
      const { chromium } = require("playwright");
      (async () => {
        const browser = await chromium.launch();
        const page = await browser.newPage();
        await page.goto("about:blank");
        const sum = await page.evaluate(() => 1 + 1);
        await browser.close();
        if (sum !== 2) throw new Error("the page ran nothing");
      })().catch((error) => { console.error(`household-scout-tools: headless Chromium: ${error.message}`); process.exit(1); });')
    echo "household-scout-tools: every tool is there and runs"
    ;;
  *)
    echo "usage: household-scout-tools --record <file> | --check" >&2
    exit 2
    ;;
esac
