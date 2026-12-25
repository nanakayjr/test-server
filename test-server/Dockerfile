ARG BUILD_FROM=ghcr.io/home-assistant/aarch64-base-debian:bookworm
FROM ${BUILD_FROM}

ARG NODE_MAJOR=22

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    SHARE_DIR=/share/test-server \
    APP_USER=appuser \
    INGRESS_ONLY=1

# Install system dependencies, Python 3, git, build tools, unzip, and Node.js 22 LTS
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      gnupg \
      build-essential \
      python3 \
      python3-venv \
      python3-pip \
      postgresql-client \
      unzip \
      tar \
      rsync \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && corepack enable && corepack prepare pnpm@latest --activate \
    && curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Create dedicated non-root user for running hosted apps
RUN groupadd -r appuser && useradd -r -g appuser -m -d /home/appuser -s /bin/bash appuser

WORKDIR /opt/test-server
COPY control-plane/ /opt/test-server/control-plane/
COPY run.sh /opt/test-server/run.sh
RUN chmod +x /opt/test-server/run.sh

EXPOSE 8099 3001 3002 3003 7001

CMD ["/opt/test-server/run.sh"]
