# The computer the owner's agent works on (agent/computer.mjs): one long-lived container per conversation, with the
# conversation's workspace mounted at /work. It is the workspace's Python (documents, data, charts) plus what a
# coding agent needs: Node, git, ripgrep, a shell, and a real browser it drives through Playwright MCP.
#   npm run agent:images
#   APT_MIRROR=mirrors.aliyun.com PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple NPM_REGISTRY=https://registry.npmmirror.com npm run agent:images
#
# What runs in it is written by a model that reads the open web, so the container is the wall: no capabilities, no
# new privileges, memory / CPU / process limits, an unprivileged user, and a firewall that init.sh closes before
# anything else runs (the internet stays reachable; this machine, the local network and cloud metadata do not).
ARG BASE=agentland/workspace-python:1
FROM node:20.19.0-bookworm-slim AS node
FROM ${BASE}
ARG APT_MIRROR=deb.debian.org
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG NPM_REGISTRY=https://registry.npmjs.org
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends git ripgrep curl ca-certificates procps iptables unzip zip jq less chromium fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" python-pptx requests \
 && python -c "import pptx, requests"
# the browser's driver (the Playwright MCP server and the playwright-core it is built on); the browser itself is
# Debian's Chromium above, so nothing is downloaded here
COPY workbench/package.json /opt/agentland/package.json
RUN cd /opt/agentland \
 && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund --registry "$NPM_REGISTRY" \
 && npm cache clean --force >/dev/null 2>&1
# the programs the agent service runs in here (after the driver, so changing one does not install it again)
COPY workbench/ /opt/agentland/
RUN chmod +x /opt/agentland/*.sh /opt/agentland/term.py \
 && mkdir -p /home/agent && chmod 1777 /home/agent \
 && git config --system user.name "Agent" && git config --system user.email "agent@agentland.local" \
 && git config --system init.defaultBranch main && git config --system --add safe.directory '*' \
 && git config --system advice.detachedHead false
# whoever the container runs as (the uid that owns the workspace on the host) lives in /home/agent and installs
# its own tools there: pip install → ~/.local, npm install -g → ~/.npm-global
ENV HOME=/home/agent \
    PATH=/home/agent/.local/bin:/home/agent/.npm-global/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin \
    NPM_CONFIG_PREFIX=/home/agent/.npm-global NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false \
    PIP_USER=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore \
    LANG=C.UTF-8 TERM=xterm-256color PYTHONUNBUFFERED=1 MPLBACKEND=Agg \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 CI=1
WORKDIR /work
ENTRYPOINT ["/opt/agentland/init.sh"]
CMD ["filtered"]
