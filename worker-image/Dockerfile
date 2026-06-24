# syntax=docker/dockerfile:1
ARG NODE_VERSION=24-bookworm-slim
ARG PI_VERSION=0.79.9

FROM node:${NODE_VERSION}
ARG PI_VERSION

LABEL io.pi-cloud.worker="true" \
      io.pi-cloud.worker.protocol="1" \
      io.pi-cloud.worker.pi-version="${PI_VERSION}"

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@earendil-works/pi-coding-agent@${PI_VERSION}"

RUN groupadd --gid 10001 pi-cloud \
  && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/pi-cloud --shell /bin/bash pi-cloud \
  && mkdir -p /workspace /workspace/repo /pi-cloud/agent/sessions /pi-cloud/agent/control /home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle \
  && chown -R 10001:10001 /workspace /pi-cloud /home/pi-cloud

COPY --chown=10001:10001 lifecycle-extension/index.ts /home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle/index.ts
COPY pi-cloud-git-askpass.sh /usr/local/bin/pi-cloud-git-askpass
RUN chmod 0755 /usr/local/bin/pi-cloud-git-askpass

ENV HOME=/home/pi-cloud \
    GIT_ASKPASS=/usr/local/bin/pi-cloud-git-askpass \
    GIT_TERMINAL_PROMPT=0

USER 10001:10001
WORKDIR /workspace
CMD ["sleep", "infinity"]
