# One image per CLI harness: the published npm package, unmodified, plus the tools an agent expects.
# No credentials go in here: they reach a job at run time only (exchange/compute/plans.mjs, exchange/compute/sandbox.mjs).
#   npm run compute:images -- codex opencode
FROM node:22-bookworm-slim
ARG PACKAGE
ARG BIN
# a nearby Debian mirror, e.g. mirrors.aliyun.com (packages are still checked against Debian's signatures)
ARG APT_MIRROR=deb.debian.org
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Retries=3 update -o APT::Update::Error-Mode=any \
 && apt-get install -y --no-install-recommends ca-certificates git python3 ripgrep \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g --no-fund --no-audit "$PACKAGE" && npm cache clean --force && command -v "$BIN"
USER 65534:65534
WORKDIR /work
