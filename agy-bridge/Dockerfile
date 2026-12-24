ARG BUILD_FROM=ubuntu:22.04
FROM ${BUILD_FROM}

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    bash \
    jq \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Install Antigravity CLI (agy)
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash

ENV PATH="/root/.local/bin:/root/.antigravity/bin:${PATH}"

WORKDIR /app
COPY app/package.json app/server.mjs ./
COPY run.sh /run.sh
RUN chmod +x /run.sh

EXPOSE 8766

CMD ["/run.sh"]
