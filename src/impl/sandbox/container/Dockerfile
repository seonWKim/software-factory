# The `container` sandbox's image (docs/plugins/sandbox.md, container): git, node and the claude CLI, nothing else.
# Build once on the host, then reuse it warm for every run:
#   docker build -t software-factory-sandbox:latest src/impl/sandbox/container
# No credential, no source and no node_modules are baked in: the run folder, the toolchain caches, the factory
# repo's .git/objects and the run-deps cache entry are mounted per run, read-only except the run folder.
FROM node:22-bookworm-slim

LABEL software-factory.sandbox="image"

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @anthropic-ai/claude-code \
  && npm cache clean --force

# Claude Code's own OS sandbox stays off inside the container (owner decision 3): the container is the one boundary.
ENV DISABLE_AUTOUPDATER=1
