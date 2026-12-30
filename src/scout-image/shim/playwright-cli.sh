#!/bin/sh
# playwright: the standard scout image's Playwright command (src/scout-image/Dockerfile; scouts v2, P1.3), its browsers
# where the image put them whatever the harness passes the commands it runs (household-playwright.cjs says why).
: "${PLAYWRIGHT_BROWSERS_PATH:=/opt/household/playwright}"
export PLAYWRIGHT_BROWSERS_PATH
exec "${HOUSEHOLD_SCOUT_TOOLS_DIR:-/opt/household/scout-tools}/node_modules/.bin/playwright" "$@"
