FROM ghcr.io/puppeteer/puppeteer:25.19.0

# CVE-2026-111497 (Brotli decoder out-of-bounds write, CISA KEV since
# 2026-10-27) forced this overlay: the base image's own Node version is not
# contractual (25.16.0 shipped the unfixed v24.21.0). Keep overlaying the
# toolchain from the official node image (same bookworm base, installs into
# /usr/local). Pin 24.24.0 for the 2026-12-09 Node security fixes; the guard
# below only checks CVE-2026-111497.
COPY --from=node:24.24.0-bookworm /usr/local /usr/local

# fail the build loudly if the runtime Node is ever an unfixed line again
# (fixed: 22.23.4 / 24.22.1 / 26.12.1 or later on those lines; unknown future
# lines fail closed, extend the check when bumping onto them)
RUN node -e 'const [maj, min, pat] = process.versions.node.split(".").map(Number); const fixed = (maj === 22 && (min > 23 || (min === 23 && pat >= 4))) || (maj === 24 && (min > 22 || (min === 22 && pat >= 1))) || (maj === 26 && (min > 12 || (min === 12 && pat >= 1))); if (!fixed) { console.error("unfixed Node " + process.versions.node + " for CVE-2026-111497 (need >=22.23.4, >=24.22.1, or >=26.12.1)"); process.exit(1) }'

EXPOSE 5678

USER root
WORKDIR /home/pptruser

ENV PUPPETEER_SKIP_DOWNLOAD true
COPY ./package*.json ./
RUN npm ci

COPY . .

ADD https://deb.debian.org/debian/pool/main/f/fonts-noto-color-emoji/fonts-noto-color-emoji_0~20200916-1_all.deb fonts-noto-color-emoji.deb
RUN dpkg -i fonts-noto-color-emoji.deb
# images >= v22 dropped the google-chrome-stable apt package; Chrome-for-Testing
# lives in the pptruser cache. capture/index.js launches 'google-chrome-stable',
# so bridge it with a symlink.
# Chrome stable 159.0.8154.112 (CfT stable channel, 2026-12-17) is newer than
# the build the base image ships (158.0.8127.88), so install the current
# stable CfT build explicitly. Drop this block and bump FROM once a released
# puppeteer image pins >= 159.0.8154.112. The build fails unless the archive
# hashes to CHROME_SHA256 and the installed browser reports exactly
# CHROME_VERSION. Only the defaults are known to include the CVE-2026-134401
# and CVE-2026-155242 fixes: a matching pair of --build-arg overrides builds
# whatever they name.
ARG CHROME_VERSION=159.0.8154.112
ARG CHROME_SHA256=6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb
RUN curl -fsSL -o /tmp/cft.zip "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip" \
    && echo "${CHROME_SHA256}  /tmp/cft.zip" | sha256sum -c - \
    && rm -rf /home/pptruser/.cache/puppeteer/chrome \
    && mkdir -p "/home/pptruser/.cache/puppeteer/chrome/linux-${CHROME_VERSION}" \
    && unzip -q /tmp/cft.zip -d "/home/pptruser/.cache/puppeteer/chrome/linux-${CHROME_VERSION}" \
    && rm /tmp/cft.zip \
    && chown -R pptruser:pptruser /home/pptruser/.cache/puppeteer \
    && ln -sf "/home/pptruser/.cache/puppeteer/chrome/linux-${CHROME_VERSION}/chrome-linux64/chrome" /usr/local/bin/google-chrome-stable \
    && test "${CHROME_VERSION}" = "$(google-chrome-stable --version | grep -oE '[0-9]+(\.[0-9]+){3}')"
CMD [ "node", "index.js" ]
USER pptruser
