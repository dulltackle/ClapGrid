# Linux 用户目录运行组件

首次打开或明确离线时，按[组件准备流程](../plugins/clapgrid/skills/open-clapgrid/references/linux.md)检查和补齐组件；日常在线重开按[打开流程](../plugins/clapgrid/skills/open-clapgrid/SKILL.md#日常快速重开)执行。本页说明组件来源与维护。

版本、下载地址及摘要以 [Linux 安装入口](../plugins/clapgrid/scripts/runtime-linux.sh)为准，实际版本看 `check` 输出。分别复用系统中可用的 FFmpeg 和 ffprobe，避免补装其中一个时遮蔽另一个。设计依据见 [ADR0012](adr/0012-user-linux-components.md)。

## 固定第三方来源

- Node：官方发行包。
- FFmpeg/ffprobe：BtbN 自动构建的 GPL linux64/linuxarm64 原包。静态链接第三方媒体依赖，仍需要 glibc 2.28+ 与兼容内核。FFmpeg 的 GPL 许可在原包 LICENSE.txt 中。
- Chrome Headless Shell 来自 Google 的 Chrome for Testing 原包，保留完整目录中的 `LICENSE.headless_shell` 和第三方许可。Chromium 采用 BSD 风格许可，Playwright 采用 Apache-2.0。
- 字体：notofonts/noto-cjk 固定 Release 的 `NotoSansCJKsc-Regular.otf` 单字重；SIL OFL 1.1 文本随插件并随字体安装。

因 BtbN 的[保留策略](https://github.com/BtbN/FFmpeg-Builds#release-retention-policy)会清理旧构建，[固定组件 Release](https://github.com/dulltackle/ClapGrid/releases/tag/linux-components-2026-10-21) 长期保存原包、对应 FFmpeg 及依赖源码、构建脚本、许可与摘要。源码分卷拼接见该 Release 说明。

## 升级与排障

- [面板测试](agents/verification.md#开发检查)使用 Playwright 配套的完整 Chromium。[页面渲染](../src/business/page-browser.ts)要求指定版本的 Headless Shell。本机可用 `CLAPGRID_HEADLESS_SHELL` 指向同版文件。缺少系统共享库导致试运行失败时，按报错补齐后重试。
- 升级渲染浏览器时同步更新独立安装脚本中的版本及两种架构的摘要，核对 [CI 镜像](testing/native-ci.md#测试镜像)的归档摘要。两处版本须一致，原因见 [ADR0031](adr/0031-ci-page-browser.md)。
- 更换固定组件时保留相应源码、构建脚本与许可，核对两个架构的原包摘要，安装后试运行并检查媒体能力。容器结果与[实际宿主交付](agents/plugin-delivery.md)分别记录。
