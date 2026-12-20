# Ubuntu 24.04 / amd64，含与锁文件一致的 Playwright 浏览器及系统库。
FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:ee15712262f017b8157421b212b12099146645f44b1bc5c0514cbbe6a229b1d0

ARG NODE_VERSION=22.23.4
ARG NODE_SHA256=1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce
ARG UBUNTU_MIRROR=https://mirrors.edge.kernel.org/ubuntu/
ENV PATH="/opt/clapgrid-node/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

LABEL org.opencontainers.image.source="https://github.com/dulltackle/ClapGrid" \
      org.opencontainers.image.description="ClapGrid CI test environment"

RUN set -eux; \
    sed -i "s|^URIs:.*|URIs: ${UBUNTU_MIRROR}|" /etc/apt/sources.list.d/ubuntu.sources; \
    rm -f /etc/apt/sources.list.d/nodesource.list; \
    apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=2 update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl ffmpeg fontconfig fonts-noto-cjk git strace time unzip xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"; \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/clapgrid-node; \
    tar -xJf /tmp/node.tar.xz -C /opt/clapgrid-node --strip-components=1; \
    rm /tmp/node.tar.xz; \
    test "$(node -p 'process.versions.node')" = "$NODE_VERSION"

# 使用锁文件安装的 playwright-core，构建结束后不将 npm 依赖写入镜像。
RUN --mount=type=bind,from=playwright-core,target=/tmp/node_modules/playwright-core \
    --mount=type=bind,source=panel-chromium.ts,target=/tmp/panel-chromium.ts \
    node --input-type=module -e 'import { preparePanelChromium } from "/tmp/panel-chromium.ts"; await preparePanelChromium({ replaceMismatch: true });'

# 页面渲染使用独立的 Headless Shell。
ARG HEADLESS_SHA256=c3e50596aef52c58f8fda3c6b3411c33d34c88b177b3ed1c2243359fd3b8ba20
RUN --mount=type=bind,from=business,source=page-browser.ts,target=/tmp/page-browser.ts \
    set -eux; \
    HEADLESS_VERSION="$(node -p "require('/tmp/page-browser.ts').pageBrowserVersion")"; \
    HEADLESS_REVISION="$(node -p "require('/tmp/page-browser.ts').pageBrowserRevision")"; \
    curl -fsSL --retry 3 -o /tmp/headless.zip "https://storage.googleapis.com/chrome-for-testing-public/${HEADLESS_VERSION}/linux64/chrome-headless-shell-linux64.zip"; \
    echo "${HEADLESS_SHA256}  /tmp/headless.zip" | sha256sum -c -; \
    directory="$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-${HEADLESS_REVISION}"; \
    rm -rf "$directory"; \
    unzip -q /tmp/headless.zip -d "$directory"; \
    rm /tmp/headless.zip; \
    node --input-type=module -e 'import { readPageBrowserVersion, requirePageBrowserVersion } from "/tmp/page-browser.ts"; requirePageBrowserVersion(readPageBrowserVersion(process.argv[1]));' "$directory/chrome-headless-shell-linux64/chrome-headless-shell"
