# The `container` sandbox's image (docs/plugins/sandbox.md, container): git, node and the claude CLI, nothing else.
# Build once on the host, then reuse it warm for every run:
#   docker build -t software-factory-sandbox:latest src/impl/sandbox/container
# No credential, no source and no node_modules are baked in: the run folder (read-write), the toolchain caches and
# the factory repo's .git/objects (read-only) are mounted per run. The run-deps cache is never mounted: the host
# clones the lock file's entry into the run folder.
FROM node:22-bookworm-slim

LABEL software-factory.sandbox="image"

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @anthropic-ai/claude-code \
  && npm cache clean --force

# The image is rebuilt, never updated in place, so a warm image stays the same from run to run.
# (Claude Code's own OS sandbox is turned off per command by the plugin, owner decision 3, not here.)
ENV DISABLE_AUTOUPDATER=1
