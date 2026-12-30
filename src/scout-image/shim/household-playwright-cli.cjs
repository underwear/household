"use strict";
// What the `playwright` command (playwright-cli.sh) loads before Playwright's own: Household's defaults on its browser
// types (household-playwright.cjs), so a `playwright screenshot` or `pdf` goes through Household's proxy too.
require("./household-playwright.cjs").load("playwright-core");
