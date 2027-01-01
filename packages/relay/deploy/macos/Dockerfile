# syntax=docker/dockerfile:1
#
# The relay as a container for the Mac (DECISIONS.md D-016).
# Built by deploy/macos/install.sh with packages/relay as the context, after
# "pnpm --filter @eido/relay build" has written dist/mcp-relay.mjs.
#
# The image holds the relay only: no code of the app behind it, and none of
# its secrets. compose.yaml runs it read-only, as a non-root user,
# with every capability dropped.

# node:22-alpine, pinned to the multi-arch index digest (arm64 and amd64).
# Bump deliberately: docker buildx imagetools inspect node:22-alpine
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /opt/mcp-relay
# The relay runs node and nothing else: drop npm and yarn from the image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
# The relay and its libraries are this one file, built on the host from the
# repository's lockfile (build.ts). The image installs and compiles nothing.
COPY dist/mcp-relay.mjs ./mcp-relay.mjs

# Owner-only directories the two named volumes mount over. A new volume
# copies this owner and mode, so the relay's own permission checks pass.
RUN mkdir -p /var/lib/mcp-relay/state /var/lib/mcp-relay/credentials \
 && chown node:node /var/lib/mcp-relay/state /var/lib/mcp-relay/credentials \
 && chmod 700 /var/lib/mcp-relay/state /var/lib/mcp-relay/credentials

USER node

# Inside the container the listeners bind eth0, the container's own private
# address; compose publishes them on the Mac's 127.0.0.1 only. Tailscale on
# the Mac is the one proxy in front, so trust exactly one hop.
ENV MCP_RELAY_LISTEN=@eth0:8787 \
    MCP_RELAY_AGENT_LISTEN=@eth0:8788 \
    MCP_RELAY_STATE_DIR=/var/lib/mcp-relay/state \
    MCP_RELAY_CREDENTIALS_DIR=/var/lib/mcp-relay/credentials \
    MCP_RELAY_TRUST_PROXY=1

EXPOSE 8787 8788
ENTRYPOINT ["node", "mcp-relay.mjs"]
CMD ["serve"]
