# Isolated Node/Python/Go coding sandbox for magpie-pirten-longrun quality workflows.
# Contains NO host files, NO personal Codex config/MCP/skills, and runs as non-root user.
FROM node:22-bookworm-slim

ARG CODEX_VERSION=latest
ARG PNPM_VERSION=10.20.0
ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    golang-go \
    jq \
    python3 \
    python3-pip \
    python3-pytest \
    python3-venv \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

# Install Codex CLI globally so isolated tasks run with the exact same CLI interface.
RUN npm install -g "@openai/codex@${CODEX_VERSION}" "pnpm@${PNPM_VERSION}" \
  && npm cache clean --force

# Create non-root sandbox user (reuse UID 1000 if already taken by node user in base image).
RUN if id -u node >/dev/null 2>&1; then \
      usermod -l sandbox -d /home/sandbox -m node && groupmod -n sandbox node; \
    else \
      useradd -m -s /bin/bash -u 1000 sandbox; \
    fi \
  && mkdir -p /workspace /home/sandbox/.codex/sessions /tmp/sandbox \
  && chown -R sandbox:sandbox /workspace /home/sandbox /tmp/sandbox

ENV HOME=/home/sandbox \
    CODEX_HOME=/home/sandbox/.codex \
    GIT_TERMINAL_PROMPT=0 \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_AUTHOR_NAME=sandbox \
    GIT_AUTHOR_EMAIL=sandbox@example.com \
    GIT_COMMITTER_NAME=sandbox \
    GIT_COMMITTER_EMAIL=sandbox@example.com \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    TERM=dumb

WORKDIR /workspace
USER sandbox

ENTRYPOINT ["codex"]
CMD ["--version"]
