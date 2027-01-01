# Isolated Node/Python/Go coding sandbox for magpie-pirten-longrun quality workflows.
# Contains only fixed, pinned efficiency tools and generic engineering skills; no host files.
FROM node:24-bookworm-slim

ARG CODEX_VERSION=latest
ARG PNPM_VERSION=10.20.0
ARG RTK_VERSION=1.4.0
ARG CONTEXT_MODE_VERSION=2.2.26
ARG SKILLS_REF=558baad362af1352fb24c7998d758ba15ed8d581
ARG SKILLS_SHA256=5278d965e7d07d3741e424ca59faa599352c6b3ddab05e0e41a2bc5fa40db192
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

# Install Codex CLI, pnpm and context-mode globally.
RUN npm install -g "@openai/codex@${CODEX_VERSION}" "pnpm@${PNPM_VERSION}" "context-mode@${CONTEXT_MODE_VERSION}" \
  && npm cache clean --force

# Install pinned RTK binary and its upstream licenses.
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) rtk_archive="rtk-x86_64-unknown-linux-musl.tar.gz"; rtk_sha="de84bd34266d0bcf78b7a33c94e603611ad29df3eacf8cc24cec411466d141c9" ;; \
      arm64) rtk_archive="rtk-aarch64-unknown-linux-musl.tar.gz"; rtk_sha="ecea6d948997175637c118f5a083353276cd7f5e9e83b14bf687083121473167" ;; \
      *) echo "Unsupported architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --retry-delay 2 \
      "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/${rtk_archive}" \
      -o /tmp/rtk.tar.gz; \
    echo "${rtk_sha}  /tmp/rtk.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/rtk.tar.gz -C /tmp; \
    install -m 0755 /tmp/rtk /usr/local/bin/rtk; \
    install -d /usr/share/doc/rtk; \
    install -m 0644 /tmp/LICENSE /usr/share/doc/rtk/LICENSE; \
    install -m 0644 /tmp/LICENSE-ENGINE /usr/share/doc/rtk/LICENSE-ENGINE; \
    rm -f /tmp/rtk /tmp/rtk.tar.gz /tmp/LICENSE /tmp/LICENSE-ENGINE; \
    rtk --version

# Create non-root sandbox user (reuse UID 1000 if already taken by node user in base image).
RUN if id -u node >/dev/null 2>&1; then \
      usermod -l sandbox -d /home/sandbox -m node && groupmod -n sandbox node; \
    else \
      useradd -m -s /bin/bash -u 1000 sandbox; \
    fi \
  && mkdir -p /workspace /home/sandbox/.codex/sessions /home/sandbox/.codex/skills \
    /home/sandbox/.codex/context-mode-data /home/sandbox/.codex/rtk /tmp/sandbox \
  && chown -R sandbox:sandbox /workspace /home/sandbox /tmp/sandbox

COPY --chown=sandbox:sandbox sandbox-hooks.json /home/sandbox/.codex/hooks.json
COPY --chown=sandbox:sandbox sandbox-RTK.md /home/sandbox/.codex/RTK.md
COPY --chown=sandbox:sandbox sandbox-AGENTS.md /home/sandbox/.codex/AGENTS.md

# Install pinned generic engineering skills plus context-mode skills.
RUN set -eux; \
    curl -fsSL --retry 3 --retry-delay 2 \
      "https://codeload.github.com/mattpocock/skills/tar.gz/${SKILLS_REF}" \
      -o /tmp/skills.tar.gz; \
    echo "${SKILLS_SHA256}  /tmp/skills.tar.gz" | sha256sum -c -; \
    mkdir -p /tmp/skills; \
    tar -xzf /tmp/skills.tar.gz -C /tmp/skills --strip-components=1; \
    for rel in \
      engineering/code-review \
      engineering/codebase-design \
      engineering/diagnosing-bugs \
      engineering/domain-modeling \
      engineering/implement \
      engineering/implement-spec \
      engineering/improve-codebase-architecture \
      engineering/pr \
      engineering/research \
      engineering/tdd \
      productivity/handoff \
      productivity/writing-for-agents; do \
        test -f "/tmp/skills/skills/${rel}/SKILL.md"; \
        cp -R "/tmp/skills/skills/${rel}" "/home/sandbox/.codex/skills/${rel##*/}"; \
    done; \
    cp -R "$(npm root -g)/context-mode/codex/skills/." /home/sandbox/.codex/skills/; \
    chown -R sandbox:sandbox /home/sandbox/.codex/skills; \
    rm -rf /tmp/skills /tmp/skills.tar.gz

ENV HOME=/home/sandbox \
    CODEX_HOME=/home/sandbox/.codex \
    CONTEXT_MODE_DATA_DIR=/home/sandbox/.codex/context-mode-data \
    RTK_DB_PATH=/home/sandbox/.codex/rtk/history.db \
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

RUN rtk telemetry disable >/dev/null \
  && rtk --version \
  && context-mode --version

ENTRYPOINT ["codex"]
CMD ["--version"]
