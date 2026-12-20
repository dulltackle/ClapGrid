FROM ubuntu:24.04@sha256:2cdbdced2e493da98397988c0b9d4da21e8d4e4294a9bda51ee17d2df95e246a

ARG NODE_VERSION=22.23.4
ARG NODE_SHA256=1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce
ARG UBUNTU_MIRROR=https://archive.ubuntu.com/ubuntu/
ENV PATH="/opt/clapgrid-node/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

LABEL org.opencontainers.image.source="https://github.com/dulltackle/ClapGrid" \
      org.opencontainers.image.description="ClapGrid CI test environment"

# 先从 Ubuntu 签名源安装证书，再使用 HTTPS 镜像源。
RUN set -eux; \
    apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=2 update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"; \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/clapgrid-node; \
    tar -xJf /tmp/node.tar.xz -C /opt/clapgrid-node --strip-components=1; \
    rm /tmp/node.tar.xz; \
    hardlink --respect-name --respect-xattrs /opt/clapgrid-node/include; \
    test "$(node -p 'process.versions.node')" = "$NODE_VERSION"

# 使用锁文件安装的 playwright-core，构建结束后不将 npm 依赖写入镜像。
RUN --mount=type=bind,from=playwright-core,target=/tmp/node_modules/playwright-core \
    set -eux; \
    sed -i "s|^URIs:.*|URIs: ${UBUNTU_MIRROR}|" /etc/apt/sources.list.d/ubuntu.sources; \
    node /tmp/node_modules/playwright-core/cli.js install-deps chromium; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ffmpeg fontconfig fonts-noto-cjk git strace time unzip zstd; \
    rm -rf /var/lib/apt/lists/*

# 两种浏览器独立安装，在同一层合并内容相同的同名资源，保留各自的路径。
ARG HEADLESS_SHA256=c3e50596aef52c58f8fda3c6b3411c33d34c88b177b3ed1c2243359fd3b8ba20
RUN --mount=type=bind,from=playwright-core,target=/tmp/node_modules/playwright-core \
    --mount=type=bind,source=panel-chromium.ts,target=/tmp/panel-chromium.ts \
    --mount=type=bind,from=business,source=page-browser.ts,target=/tmp/page-browser.ts \
    set -eux; \
    node --input-type=module -e 'import { preparePanelChromium } from "/tmp/panel-chromium.ts"; await preparePanelChromium({ replaceMismatch: true });'; \
    HEADLESS_VERSION="$(node -p "require('/tmp/page-browser.ts').pageBrowserVersion")"; \
    HEADLESS_REVISION="$(node -p "require('/tmp/page-browser.ts').pageBrowserRevision")"; \
    curl -fsSL --retry 3 -o /tmp/headless.zip "https://storage.googleapis.com/chrome-for-testing-public/${HEADLESS_VERSION}/linux64/chrome-headless-shell-linux64.zip"; \
    echo "${HEADLESS_SHA256}  /tmp/headless.zip" | sha256sum -c -; \
    directory="$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-${HEADLESS_REVISION}"; \
    unzip -q /tmp/headless.zip -d "$directory"; \
    rm /tmp/headless.zip; \
    hardlink --respect-name --respect-xattrs --ignore-time "$PLAYWRIGHT_BROWSERS_PATH"/chromium-* "$directory"; \
    node --input-type=module -e 'import { readPageBrowserVersion, requirePageBrowserVersion } from "/tmp/page-browser.ts"; requirePageBrowserVersion(readPageBrowserVersion(process.argv[1]));' "$directory/chrome-headless-shell-linux64/chrome-headless-shell"
