# The development box: every tool AGENTS.md's commands need, so nothing is installed by hand.
# Dependencies are not here; devcontainer.json installs them from the lockfile.
# Nor is the Chromium of scripts/live-demo.ts.
#
# The bun version is ../Dockerfile's and .github/workflows/ci.yml's; change them together.

FROM oven/bun:1.4.4-slim AS bun

FROM mcr.microsoft.com/devcontainers/base:trixie

# ffmpeg: the media tests, as .github/workflows/ci.yml installs it.
# python3: a box does not open without it; exposed ports run over it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
