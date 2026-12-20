import type { AllowEntry } from "../core/network-policy";
import type { CapabilityDefinition } from "../core/scouts";

/**
 * Node.js 22 from NodeSource: Debian 12's own is 18, too old for Playwright (and much else) by now. NodeSource's
 * nodejs carries npm and conflicts with Debian's npm package, so no template installs that one.
 */
const NODE = "apt-get update -qq\napt-get install -y -qq curl ca-certificates\ncurl -fsSL https://deb.nodesource.com/setup_22.x | bash -\napt-get install -y -qq nodejs\n";

/**
 * Where the templates' install scripts download from: Debian's mirror (apt, over HTTP or HTTPS), Docker's apt source
 * the agents' images carry (apt-get update reads it too), and NodeSource's for Node.
 */
const APT: AllowEntry[] = [{ host: "deb.debian.org", port: 80 }, { host: "deb.debian.org", port: 443 }, { host: "download.docker.com", port: 443 }];
const NODE_HOSTS: AllowEntry[] = [...APT, { host: "deb.nodesource.com", port: 443 }];
/**
 * npm's registry, and where Playwright downloads its browsers from (newest first): its CDN redirects Chrome for
 * Testing builds to Google's storage, its own builds to Microsoft's.
 */
const PLAYWRIGHT_HOSTS: AllowEntry[] = [{ host: "registry.npmjs.org", port: 443 }, { host: "cdn.playwright.dev", port: 443 }, { host: "storage.googleapis.com", port: 443 }, { host: "playwright.download.prss.microsoft.com", port: 443 }, { host: "playwright.azureedge.net", port: 443 }];

/** The browser template's install hosts as config migration 8 wrote them, before Google's storage: migration 9 adds it. */
export const LEGACY_BROWSER_INSTALL_HOSTS = ["deb.debian.org:80", "deb.debian.org", "download.docker.com", "deb.nodesource.com", "registry.npmjs.org", "cdn.playwright.dev", "playwright.download.prss.microsoft.com", "playwright.azureedge.net"];

/** What the browser and dev templates installed before Node came from NodeSource: rewritten by config migration 3. */
export const LEGACY_NODE_INSTALLS: Record<string, string> = {
  browser: "apt-get update -qq\napt-get install -y -qq nodejs npm\nnpm install -g playwright\nplaywright install --with-deps chromium\n",
  dev: "apt-get update -qq\napt-get install -y -qq git curl jq python3 python3-pip nodejs npm\n",
};

/**
 * Starting points for a house's capabilities: an install script (fetching software at run time, nothing vendored
 * here), a network and a description. Once created from one, a capability is the owner's like any other.
 */
export const CAPABILITY_TEMPLATES: (Omit<CapabilityDefinition, "keys"> & { label: string })[] = [
  {
    name: "browser", label: "Browser (Playwright)",
    description: "A headless Chromium driven by Playwright: sites without an API, forms, tickets, screenshots.",
    install: `${NODE}npm install -g playwright\nplaywright install --with-deps chromium\n`,
    network: { any: true, allow: [] },
    installHosts: [...NODE_HOSTS, ...PLAYWRIGHT_HOSTS],
  },
  {
    name: "media", label: "Media (yt-dlp, ffmpeg)",
    description: "Download video and audio with yt-dlp; convert and cut with ffmpeg.",
    install: "apt-get update -qq\napt-get install -y -qq ffmpeg python3-pip\npip install --break-system-packages -q yt-dlp\n",
    network: { any: true, allow: [] },
    installHosts: [...APT, { host: "pypi.org", port: 443 }, { host: "files.pythonhosted.org", port: 443 }],
  },
  {
    name: "dev", label: "Developer tools",
    description: "git, Node.js, Python and the usual command-line tools, to clone and inspect repositories.",
    install: `${NODE}apt-get install -y -qq git jq python3 python3-pip\n`,
    network: { any: true, allow: [] },
    installHosts: NODE_HOSTS,
  },
  {
    name: "heroku-cli", label: "Heroku CLI",
    description: "The Heroku CLI: logs, config, releases, pg:psql. Give it a key with HEROKU_API_KEY.",
    install: "curl -fsSL https://cli-assets.heroku.com/install.sh | sh\n",
    network: { any: false, allow: [{ host: "api.heroku.com", port: 443 }, { host: "cli-assets.heroku.com", port: 443 }] },
  },
  {
    name: "psql", label: "PostgreSQL client",
    description: "psql for one database. Give it a connection string as a key (DATABASE_URL) and the database's host and port.",
    install: "apt-get update -qq\napt-get install -y -qq postgresql-client\n",
    network: { any: false, allow: [{ host: "db.example.com", port: 5432 }] },
    installHosts: APT,
  },
];

/** The scout a house gets when it turns scouts on: the three open tools, called freely by its pets. */
export const GENERAL_SCOUT = {
  name: "general", title: "General", emoji: "🧭", instructions: "",
  description: "General-purpose assistant on the open internet: browse and buy on sites without an API, download media, inspect repositories, research. No keys of its own.",
  capabilities: ["browser", "media", "dev"],
};
