#!/bin/sh
# household-scout-tools: the standard scout image's tools (src/scout-image/Dockerfile; scouts v2, decision P2).
#   household-scout-tools --record <file>  each tool's version, every Debian package with its version, the Debian
#                                          snapshot and the browsers' revisions, as JSON: the build writes
#                                          /etc/household/scout-image.json (shown to owners, never trusted for a decision)
#   household-scout-tools --check          each tool is there and runs, offline, as the agent; Playwright loads from
#                                          anywhere; headless Chromium (its shell and the full browser) opens a page,
#                                          also with no PLAYWRIGHT_BROWSERS_PATH and an empty home (as a harness that
#                                          passes its commands a fixed list of variables has it): CI's smoke test of
#                                          the pushed digest (scripts/scout-image.ts)
set -eu

# Where Playwright's package and its browsers are (the image's; a test points them elsewhere).
TOOLS_DIR=${HOUSEHOLD_SCOUT_TOOLS_DIR:-/opt/household/scout-tools}
BROWSERS=${PLAYWRIGHT_BROWSERS_PATH:-/opt/household/playwright}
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

fail() { echo "household-scout-tools: $*" >&2; exit 1; }

versions() {
  printf '%s\n' "$TOOLS" | while IFS='|' read -r name command argument; do
    command -v "$command" >/dev/null 2>&1 || fail "$name ($command) is missing"
    said=$("$command" "$argument" </dev/null 2>&1) || fail "$name does not run"
    version=$(printf '%s\n' "$said" | head -n 1)
    [ -n "$version" ] || fail "$name says no version"
    printf '%s\t%s\n' "$name" "$version"
  done
}

case "${1:-}" in
  --record)
    [ -n "${2:-}" ] || { echo "usage: household-scout-tools --record <file>" >&2; exit 2; }
    mkdir -p "$(dirname "$2")"
    list=$(versions)
    packages=$(dpkg-query -W -f '${Package}\t${Version}\n') || fail "dpkg-query failed"
    browsers=$(cd "$BROWSERS" && ls -d -- */ | tr -d /) || fail "no browsers in $BROWSERS"
    printf '%s\n' "$list" | python3 -c '
import json, sys
file, packages, browsers, snapshot, modules = sys.argv[1:6]
tools = dict(line.rstrip("\n").split("\t", 1) for line in sys.stdin if line.strip())
record = {
  "image": "household-scout",
  "tools": tools,
  "debianSnapshot": snapshot,
  "browsers": sorted(each for each in browsers.split() if each),
  "nodeModules": modules,
  "packages": dict(line.split("\t", 1) for line in packages.splitlines() if "\t" in line),
}
with open(file, "w") as out:
  json.dump(record, out, indent=2, sort_keys=True)
  out.write("\n")
' "$2" "$packages" "$browsers" "${DEBIAN_SNAPSHOT:-}" "$TOOLS_DIR/node_modules"
    ;;
  --check)
    [ "$(id -un)" = agent ] || fail "runs as $(id -un), not the harness image's agent"
    versions
    node --version | grep -q "^v$NODE_MAJOR\." || fail "node is $(node --version), not $NODE_MAJOR"
    expected=$(cd "$TOOLS_DIR" && node -p 'require("./package.json").dependencies.playwright') || fail "Playwright's package is not readable"
    playwright --version | grep -qx "Version $expected" || fail "playwright is $(playwright --version), not $expected"
    # A scout's own script, wherever it runs, loads Playwright by name (Node's global folder, no NODE_PATH needed).
    (cd / && node -e 'require("playwright")') || fail "require(\"playwright\") does not load outside $TOOLS_DIR"
    # A page in headless Chromium with no network at all, in its headless shell (the default) and in the full browser:
    # the browsers are there, readable by the agent, and start.
    (cd / && node -e '
      const { chromium } = require("playwright");
      (async () => {
        for (const options of [{}, { channel: "chromium" }]) {
          const browser = await chromium.launch(options);
          const page = await browser.newPage();
          await page.goto("about:blank");
          const sum = await page.evaluate(() => 1 + 1);
          await browser.close();
          if (sum !== 2) throw new Error(`the page ran nothing (${JSON.stringify(options)})`);
        }
      })().catch((error) => { console.error(`household-scout-tools: headless Chromium: ${error.message}`); process.exit(1); });') || fail "headless Chromium did not open a page"
    # A command run with no PLAYWRIGHT_BROWSERS_PATH and an empty home still finds the image's browsers (Household's
    # defaults, shim/household-playwright.cjs): what a harness that passes a fixed list of variables gives its commands.
    bare=$(mktemp -d "${TMPDIR:-/tmp}/household-scout-check.XXXXXX")
    (cd / && env -u PLAYWRIGHT_BROWSERS_PATH HOME="$bare" node -e '
      const { chromium } = require("playwright");
      chromium.launch().then((browser) => browser.close()).catch((error) => { console.error(`household-scout-tools: Chromium with no PLAYWRIGHT_BROWSERS_PATH: ${error.message}`); process.exit(1); });') || { rm -rf "$bare"; fail "Playwright does not find the image's browsers without PLAYWRIGHT_BROWSERS_PATH"; }
    rm -rf "$bare"
    echo "household-scout-tools: every tool is there and runs"
    ;;
  *)
    echo "usage: household-scout-tools --record <file> | --check" >&2
    exit 2
    ;;
esac
