# 原生 CI

合并条件见[检查与验收](../agents/verification.md#ci-完整验收)。[主检查](../../.github/workflows/check.yml)用原生分片缩短 PR 等待，代价是环境准备重复、各片耗时不均。调整并发须在 CI 实测，见 [ADR0017](../adr/0017-parallel-ci-jobs.md)。

## 定位失败

在 Actions 中按失败作业的分片号、运行 ID 和尝试次数下载对应附件。各片保留原生报告，互不合并。

- 按 `<框架>-<分片>-<运行 ID>-<尝试次数>` 查找报告。`vitest` 提供 JSON，`playwright` 提供 JSON、HTML 和失败时的 trace、截图。
- 在报告名前加 `checks-` 查找同一分片的 `source-commit.log`、`environment.log` 和资源记录。静态检查和进程追踪的附件前缀分别为 `checks-static-` 和 `linux-process-trace-`。
- 报告文件检查只确认存在且非空，结果以框架和 Actions 为准。作业耗时看 GitHub job 记录，`/usr/bin/time -v` 的 maxRSS 只反映单进程最大观测值。

### 常见故障

- 超时先查 [Vitest](../../vitest.config.ts) 和 [Playwright](../../playwright.config.ts) 配置。为减少 CPU 竞争，[`bounded-run.test.ts`](../../tests/bounded-run.test.ts) 所在的 `deadline` 项目在同片其他测试结束后独占运行。命令超时专项的外层期限还须容纳终止信号升级和[退出确认](../agents/verification.md#等待与资源清理)。
- 权限断言失败时核对 Vitest 是否使用与工作区属主一致的普通用户。[进程追踪](../../.github/workflows/process-trace.yml)另用 strace 检查真实进程和 FFmpeg 正向对照，同名业务用例无法替代。
- 环境异常先看[环境检查](../../.github/actions/test-environment/action.yml)的 `environment.log`。面板用[完整 Chromium](../agents/verification.md#开发检查)，版本不符时仅在容器内重装并试启动。页面渲染用[预装的 Headless Shell](../../scripts/ci/test-image/check-page-browser.ts)，选中路径和真实路径都须匹配 `/ms-playwright` 下的预期路径。检查完整版本及启动结果，失败时禁止补装或回退（[ADR0031](../adr/0031-ci-page-browser.md)）。

## 测试镜像

镜像定义见 [Dockerfile](../../scripts/ci/test-image/Dockerfile)，实际软件包版本查发布日志中的 `dpkg-query -W`。PR 作业以只读权限按摘要从 GHCR 拉取镜像。仅进程追踪作业授予 `SYS_PTRACE`。

### 发布与切换

核对基础镜像摘要、与 [`.node-version`](../../.node-version) 一致的 Node.js 版本及归档摘要。按需更新锁文件，升级 Headless Shell 时同步核对 [Linux 组件](../linux-components.md#组件升级)和 Dockerfile 摘要。将[镜像发布工作流](../../.github/workflows/test-image.yml)所列路径的改动推到仓库内 `ci-image/` 分支，或从 `main` 手动触发。上游发布不会自动切换镜像。

验收时临时挂载完整源码和锁定依赖。普通用户在 `--network=none` 容器中检查媒体工具、字体和两种浏览器，运行[正式包测试](../../tests/page-package.test.ts)，通过回环服务生成片段合成预览并核对视频像素。仅独立的 strace 检查容器授予 `SYS_PTRACE`。全部通过才推送同一候选镜像。PR 本身不构建或写入注册表。

普通升级通过以上功能验收后，在 PR 中用独立提交将运行摘要给出的 `ghcr.io/…@sha256:…` 同步写入 Vitest、Playwright 和进程追踪的三处引用。合并前在同一 PR 候选提交确认 `check` 与 `process-trace` 均通过。更换基础镜像、拆分镜像或专门优化性能时，切换前另做同一提交的专项对照，分别报告主检查等待及 Runner 总占用。

### 恢复

保留上一份已验证的镜像。发生回归时，先确认旧摘要仍能拉取且兼容当前源码。兼容时通过修复 PR 同步切回三处摘要，重新通过两项必需检查，再单独修复和发布新镜像。旧镜像不可用或不兼容时，直接修复并重新走发布与切换流程。
