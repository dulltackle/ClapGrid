# Linux 用户目录运行组件

首次打开或明确离线时，按[组件准备流程](../plugins/clapgrid/skills/open-clapgrid/references/linux.md)检查和补齐组件；日常在线重开按[打开流程](../plugins/clapgrid/skills/open-clapgrid/SKILL.md#日常快速重开)执行。本页说明组件来源与维护。

[Linux 安装与启动脚本](../plugins/clapgrid/scripts/runtime-linux.sh)固定下载地址、版本、SHA-256 和目录布局，`check` 输出实际使用的版本。按 [ADR0012](adr/0012-user-linux-components.md) 逐个复用兼容组件。ffmpeg 与 ffprobe 各用独立的 PATH 目录，补齐其一时不遮蔽另一项系统程序。

## 固定第三方来源

- Node：官方发行包。
- FFmpeg/ffprobe：BtbN 自动构建的 GPL linux64/linuxarm64 原包。静态链接第三方媒体依赖，仍需要 glibc 2.28+ 与兼容内核。FFmpeg 的 GPL 许可在原包 `LICENSE.txt` 中，安装时随 ffmpeg 和 ffprobe 各保存一份。
- Chrome Headless Shell 来自 Google 的 Chrome for Testing 原包，保留完整目录中的 `LICENSE.headless_shell` 和第三方许可。Chromium 采用 BSD 风格许可，Playwright 采用 Apache-2.0。
- 字体：notofonts/noto-cjk 固定 Release 的 `NotoSansCJKsc-Regular.otf` 单字重；SIL OFL 1.1 文本随插件并随字体安装。

因 BtbN 的[保留策略](https://github.com/BtbN/FFmpeg-Builds#release-retention-policy)会清理旧构建，[固定组件 Release](https://github.com/dulltackle/ClapGrid/releases/tag/linux-components-2026-10-21) 长期保存原包、对应 FFmpeg 及依赖源码、构建脚本、许可与摘要。源码分卷拼接见该 Release 说明。

## 浏览器选择与排障

- **面板测试**使用 Playwright 配套的完整 Chromium。版本依据、缓存排障与离线安装见[检查与验收](agents/verification.md#开发检查)。
- **页面渲染**使用 Chrome Headless Shell。完整版本和修订号以[渲染源码](../src/business/page-browser.ts)为准，选型与用法见 [ADR0015](adr/0015-page-rendering.md) 和[页面图层](../plugins/clapgrid/skills/open-clapgrid/references/composition.md#页面图层)。Linux 插件依次检查 `CLAPGRID_HEADLESS_SHELL` 指定的文件、用户运行目录和 PATH，只接受版本匹配的文件。

找不到可用的 Headless Shell 时，`check` 返回 10。执行 `install` 补齐组件，脚本会在安装前校验摘要并试运行。若缺少系统共享库导致试运行失败，`install` 返回 13。先补齐浏览器所需的共享库，再重试 `install` 并运行 `check` 核对版本。

## 组件升级

保留对应源码、构建脚本和许可，核对两个架构的原包摘要，安装后试运行并检查媒体能力。升级 Headless Shell 时按 [ADR0031](adr/0031-ci-page-browser.md) 同步核对渲染源码、独立安装脚本的固定版本和双架构摘要，以及 [CI 测试镜像](testing/native-ci.md#测试镜像)的归档摘要。容器结果与[实际 Codex 宿主验收](agents/plugin-delivery.md#完整插件更新)分开记录（[#219](https://github.com/dulltackle/ClapGrid/issues/219)）。
