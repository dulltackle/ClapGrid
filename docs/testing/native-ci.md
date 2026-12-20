# 原生 CI

合并门槛、实际检出范围与失败判定见[检查与验收](../agents/verification.md#ci-完整验收)。[主检查](../../.github/workflows/check.yml)和[进程追踪](../../.github/workflows/process-trace.yml)共用[测试环境](../../.github/actions/test-environment/action.yml)。`process-trace` 用 strace 观察真实进程并以 FFmpeg 作正向对照，全套测试中的同名业务用例不能替代这项检查。

## 并发选择

按 [ADR0017](../adr/0017-parallel-ci-jobs.md)，主检查以各作业重复准备环境的成本换取更短的 PR 等待时间。类型检查与生产构建在宿主 runner 上运行。测试使用框架原生 `--shard`，按文件路径分片，耗时可能不均，不按历史耗时自建调度。

分片数见[主检查矩阵](../../.github/workflows/check.yml)，并发数见 [Vitest](../../vitest.config.ts) 和 [Playwright](../../playwright.config.ts) 配置。提高并发曾使真实媒体导出更易超时，调整前须按 CI 实测比较等待时间、runner 总占用与失败情况（[#212](https://github.com/dulltackle/ClapGrid/issues/212)、[#215](https://github.com/dulltackle/ClapGrid/issues/215)）。

[`bounded-run.test.ts`](../../tests/bounded-run.test.ts) 依靠短期限触发取消和退出，作为 `deadline` 项目在所在分片最后独占运行，减少 CPU 竞争。保留夹具自身的故障期限，外层测试须容纳命令超时后的终止等待与[退出确认](bounded-waits.md#预算依据)。

## 报告与失败状态

在 Actions 中按失败作业的分片号、运行 ID 和尝试次数下载对应附件。各片保留原生报告，互不合并。

- 按 `<框架>-<分片>-<运行 ID>-<尝试次数>` 查找报告。`vitest` 提供 JSON，`playwright` 提供 JSON、HTML 和失败时的 trace、截图。
- 在报告名前加 `checks-` 查找同一分片的 `source-commit.log`、`environment.log` 和资源记录。静态检查和进程追踪的附件前缀分别为 `checks-static-` 和 `linux-process-trace-`。
- 报告文件检查只确认存在且非空，结果以框架和 Actions 为准。作业耗时看 GitHub job 记录，`/usr/bin/time -v` 的 maxRSS 只反映单进程最大观测值。

## 测试镜像

镜像定义见 [Dockerfile](../../scripts/ci/test-image/Dockerfile)，实际软件包版本查发布日志中的 `dpkg-query -W`。PR 作业以只读权限按摘要从 GHCR 拉取镜像。Vitest 用与工作区 UID 一致的普通用户运行，以验证只读文件权限。仅进程追踪作业授予 `SYS_PTRACE`。

浏览器故障先查 `environment.log`。同一修订号可能对应不同补丁，须核对完整版本。

- **面板 Chromium。** [启动检查](../../scripts/ci/test-image/panel-chromium.ts)按锁定的 Playwright 核对版本。构建镜像和准备 Playwright 分片时允许在临时容器内重装不匹配的版本，再次启动仍不符则失败。本地按[开发检查](../agents/verification.md#开发检查)处理共享缓存。
- **页面渲染 Headless Shell。** 发布和使用镜像时都运行[同一检查](../../scripts/ci/test-image/check-page-browser.ts)。按[渲染源码](../../src/business/page-browser.ts)的修订号与目标架构核对 `/ms-playwright` 下的预期路径、选中路径与真实路径，三者须一致。依次检查 `--version`、启动同一文件和 `browser.version()` 的结果。任一步失败立即停止，禁止补装或回退（[ADR0031](../adr/0031-ci-page-browser.md)）。

### 发布与切换

核对基础镜像摘要、与 [`.node-version`](../../.node-version) 一致的 Node.js 版本及归档摘要。按需更新锁文件，升级 Headless Shell 时同步核对 [Linux 组件](../linux-components.md#组件升级)和 Dockerfile 摘要。将[镜像发布工作流](../../.github/workflows/test-image.yml)所列路径的改动推到仓库内 `ci-image/` 分支，或从 `main` 手动触发。上游发布不会自动切换镜像。

验收时临时挂载完整源码和锁定依赖。普通用户在 `--network=none` 容器中检查媒体工具、字体和两种浏览器，运行[正式包测试](../../tests/page-package.test.ts)，通过回环服务生成片段合成预览并核对视频像素。仅独立的 strace 检查容器授予 `SYS_PTRACE`。全部通过才推送同一候选镜像。PR 本身不构建或写入注册表。

普通升级通过以上功能验收后，在 PR 中用独立提交将运行摘要给出的 `ghcr.io/…@sha256:…` 同步写入 Vitest、Playwright 和进程追踪的三处引用。合并前在同一 PR 候选提交确认 `check` 与 `process-trace` 均通过。更换基础镜像、拆分镜像或专门优化性能时，切换前另做同一提交的专项对照，分别报告主检查等待及 Runner 总占用。

### 恢复

保留上一份已验证的镜像。发生回归时，先确认旧摘要仍能拉取且兼容当前源码。兼容时通过修复 PR 同步切回三处摘要，重新通过两项必需检查，再单独修复和发布新镜像。旧镜像不可用或不兼容时，直接修复并重新走发布与切换流程。
