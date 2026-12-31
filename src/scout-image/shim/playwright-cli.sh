#!/bin/sh
# playwright: the standard scout image's Playwright command (src/scout-image/Dockerfile; scouts v2, P1.3), with
# Household's defaults (household-playwright.cjs): its browsers where the image put them, and every browser it launches
# through Household's proxy, whatever the harness passes the commands it runs.
: "${PLAYWRIGHT_BROWSERS_PATH:=/opt/household/playwright}"
export PLAYWRIGHT_BROWSERS_PATH
tools=${HOUSEHOLD_SCOUT_TOOLS_DIR:-/opt/household/scout-tools}
exec node --require "$tools/shim/household-playwright-cli.cjs" "$tools/node_modules/playwright/cli.js" "$@"
