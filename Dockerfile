FROM quay.io/oauth2-proxy/oauth2-proxy:latest AS oauth2-proxy
FROM docker.io/library/almalinux:10

COPY --from=oauth2-proxy /bin/oauth2-proxy /usr/local/bin/oauth2-proxy
RUN dnf -y install --setopt=install_weak_deps=False ca-certificates catatonit git-core nodejs24 nodejs24-npm openssl \
    && dnf clean all \
    && ln -s /usr/bin/node-24 /usr/local/bin/node \
    && ln -s /usr/bin/npm-24 /usr/local/bin/npm \
    && ln -s /usr/bin/npx-24 /usr/local/bin/npx \
    && groupadd --gid 1000 node \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/node --shell /bin/bash node \
    && install -d -o node -g node -m 0700 /run/dsh-anywhere \
    && install -d -o node -g node -m 0755 /home/node/workspace
RUN npm install --global --prefix /usr/local --no-audit --no-fund @deepseek-ai/dsh@latest \
    && npm install --global --prefix /usr/local --no-audit --no-fund --ignore-scripts pnpm@latest \
    && npm cache clean --force

COPY entrypoint.mjs session-bridge.mjs startup.sh /usr/local/lib/dsh-anywhere/
COPY templates/sign_in.html /usr/local/lib/dsh-anywhere/templates/sign_in.html
COPY AGENTS.md /usr/local/share/dsh-anywhere/agents/AGENTS.md
ENV HOME=/home/node \
    DSH_HOME=/home/node/workspace/.dsh \
    DSH_AGENTS_HOME=/usr/local/share/dsh-anywhere/agents
USER node
WORKDIR /home/node/workspace
RUN dsh --help >/dev/null && oauth2-proxy --version && pnpm --version \
    && node --check /usr/local/lib/dsh-anywhere/entrypoint.mjs

EXPOSE 4180
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s \
    CMD node /usr/local/lib/dsh-anywhere/entrypoint.mjs healthcheck
ENTRYPOINT ["/usr/libexec/catatonit/catatonit", "--", "node", "/usr/local/lib/dsh-anywhere/entrypoint.mjs"]
