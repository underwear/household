# household-image:scout (guest files only: the release binary never holds them, test/scripts/release-build.test.ts)
# The standard scout image of one harness (scouts v2, decision P2): that harness's release image, the parent, plus
# General's tools (a browser, media and developer tools) and ripgrep and unzip, so a scout installs nothing when it
# starts. No Docker service and no Docker disk are added (P3): the Docker binaries are the parent's, untouched.
#
# AGENT_IMAGE is the parent, `<registry>/household-agent-<harness>@<manifest digest>`, with no default: a build
# without it fails. images.yml passes only the digest it verified (attested at this commit, the arch's entry of the
# index its merge made), and the lock checks the child's recorded parent and layers against the locked harness image.
#
# Every input is pinned: the download stage's base by digest; Node.js, yt-dlp and each browser archive by sha256
# (browsers.lock); Playwright by its lockfile; and every Debian package, the browsers' libraries included, by reading
# only Debian's snapshot of DEBIAN_SNAPSHOT (apt-snapshot.sh). What it holds is recorded in /etc/household/scout-image.json.
ARG AGENT_IMAGE
ARG BASE_IMAGE=debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
ARG DEBIAN_SNAPSHOT=20261228T000000Z

FROM ${BASE_IMAGE} AS downloads
ARG DEBIAN_SNAPSHOT
# Node.js from nodejs.org, each arch's archive checked against its sha256 (https://nodejs.org/dist/v<version>/SHASUMS256.txt).
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256_ARM64=c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85
ARG NODE_SHA256_X64=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463
# yt-dlp's release zipapp (one file for every arch, run by python3), checked against its sha256 (the release's SHA2-256SUMS).
ARG YTDLP_VERSION=2026.12.12
ARG YTDLP_SHA256=64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf
COPY --chmod=755 apt-snapshot.sh /usr/local/bin/household-apt-snapshot
COPY --chmod=755 browsers.sh /usr/local/bin/household-scout-browsers
COPY browsers.lock /browsers.lock
RUN household-apt-snapshot "$DEBIAN_SNAPSHOT" /etc/household/scout-apt/apt.conf \
 && export APT_CONFIG=/etc/household/scout-apt/apt.conf \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN case "$(dpkg --print-architecture)" in \
      arm64) platform=linux-arm64 checksum=$NODE_SHA256_ARM64 ;; \
      amd64) platform=linux-x64 checksum=$NODE_SHA256_X64 ;; \
      *) echo "no Node.js build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /node.tar.gz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$platform.tar.gz" \
 && echo "$checksum  /node.tar.gz" | sha256sum -c - \
 && mkdir -p /opt/household/node \
 && tar -xzf /node.tar.gz -C /opt/household/node --strip-components=1 --no-same-owner \
 && test "$(/opt/household/node/bin/node --version)" = "v$NODE_VERSION"
RUN curl -fsSL -o /yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/$YTDLP_VERSION/yt-dlp" \
 && echo "$YTDLP_SHA256  /yt-dlp" | sha256sum -c - \
 && chmod 755 /yt-dlp
# Playwright's browsers, each archive checked before it is unpacked: Playwright's own installer checks no digest.
RUN household-scout-browsers /browsers.lock "$(dpkg --print-architecture)" /opt/household/playwright

FROM ${AGENT_IMAGE}
ARG AGENT_IMAGE
ARG DEBIAN_SNAPSHOT
# What it was built on, read by the lock (scripts/image-lock.ts): the parent the release's image lock pins. And what
# it holds, pinned: the Debian snapshot and the browsers' revisions (the full package list is in scout-image.json).
LABEL org.household.parent="${AGENT_IMAGE}" \
      org.household.scout.debian-snapshot="${DEBIAN_SNAPSHOT}" \
      org.household.scout.browsers="chromium-1260 chromium_headless_shell-1260 ffmpeg-1013" \
      org.household.scout.record="/etc/household/scout-image.json"
USER root
COPY --from=downloads /opt/household/node /opt/household/node
COPY --from=downloads /opt/household/playwright /opt/household/playwright
COPY --from=downloads /yt-dlp /usr/local/bin/yt-dlp
# Playwright at the version and checksums of playwright/package-lock.json (bump with `npm install --package-lock-only`
# there, and browsers.lock with it), no package scripts run; its browsers where AGENT_TOOL_ENV says (core/install-env.ts).
COPY playwright/package.json playwright/package-lock.json /opt/household/scout-tools/
# Household's defaults for Playwright (shim/household-playwright.cjs): the global `playwright` and `playwright-core`
# (every export of theirs, made by shim/forwarders.cjs from the installed packages) and the `playwright` command load
# it, so the browsers are found with no variable (a harness may pass its commands a fixed list of them) and every
# browser launched goes through Household's proxy, with its credentials, for http:// and https:// alike.
COPY shim/ /opt/household/scout-tools/shim/
COPY --chmod=755 apt-snapshot.sh /usr/local/bin/household-apt-snapshot
COPY --chmod=755 tools.sh /usr/local/bin/household-scout-tools
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/household/playwright
# npm installs globals where Debian's would (/usr/local), and Node finds Playwright by name from anywhere through its
# global folder (<prefix>/lib/node), with no NODE_PATH: Household's defaults over the real package. /work is the scout's
# working folder: its home's work folder (a scout's VM runs no setup: the link is the image's).
RUN household-apt-snapshot "$DEBIAN_SNAPSHOT" /etc/household/scout-apt/apt.conf \
 && export APT_CONFIG=/etc/household/scout-apt/apt.conf \
 && for tool in node npm npx corepack; do ln -sf "/opt/household/node/bin/$tool" "/usr/local/bin/$tool"; done \
 && npm config set prefix /usr/local --location=global \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg git jq python3 python3-pip ripgrep unzip \
 && npm ci --prefix /opt/household/scout-tools --omit=dev --ignore-scripts --no-audit --no-fund \
 && node /opt/household/scout-tools/shim/forwarders.cjs /opt/household/scout-tools/shim /opt/household/scout-tools playwright playwright-core \
 && chmod 755 /opt/household/scout-tools/shim/playwright-cli.sh \
 && ln -sf /opt/household/scout-tools/shim/playwright-cli.sh /usr/local/bin/playwright \
 && mkdir -p /opt/household/node/lib/node \
 && ln -sfn /opt/household/scout-tools/shim/playwright /opt/household/node/lib/node/playwright \
 && ln -sfn /opt/household/scout-tools/shim/playwright-core /opt/household/node/lib/node/playwright-core \
 && playwright install-deps chromium \
 && chmod -R a+rX /opt/household/playwright /opt/household/scout-tools \
 && ln -sfn "$(getent passwd agent | cut -d: -f6)/work" /work \
 && DEBIAN_SNAPSHOT="$DEBIAN_SNAPSHOT" household-scout-tools --record /etc/household/scout-image.json \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/* /etc/household/scout-apt /usr/local/bin/household-apt-snapshot
# The parent's user and home: its entrypoint, kept as it was, is the harness's.
USER agent
WORKDIR /home/agent
