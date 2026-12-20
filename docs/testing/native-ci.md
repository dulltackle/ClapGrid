# 原生 CI

合并条件见[检查与验收](../agents/verification.md#ci-完整验收)。[主检查](../../.github/workflows/check.yml)用原生分片缩短 PR 等待，代价是环境准备重复、各片耗时不均。调整并发须在 CI 实测，见 [ADR0017](../adr/0017-parallel-ci-jobs.md)。

## 定位失败

1. 在 Actions 找到失败阶段、分片和重跑次数，用对应日志附件中的 `source-commit.log` 核对提交。按分片查看 Vitest JSON 或 Playwright HTML、JSON、trace 和截图。报告不合并，文件非空只说明已保存，结果看框架与步骤状态。
2. 超时先查 [Vitest](../../vitest.config.ts) 和 [Playwright](../../playwright.config.ts) 配置。为减少 CPU 竞争，`deadline` 在同片其他测试结束后独占运行。命令超时专项的外层期限还须容纳终止信号升级和退出确认。比较耗时看 job 记录，`maxRSS` 只反映单进程峰值。
3. 权限断言失败时核对 Vitest 是否使用与工作区属主一致的普通用户。[进程追踪](../../.github/workflows/process-trace.yml)另用 strace 检查真实进程和 FFmpeg 正向对照，同名业务用例无法替代。
4. 环境异常先看[环境检查](../../.github/actions/test-environment/action.yml)的 `environment.log`。面板用[完整 Chromium](../agents/verification.md#开发检查)，版本不符时仅在容器内重装并试启动。页面渲染用[预装的 Headless Shell](../../scripts/ci/test-image/check-page-browser.ts)，核对选中路径、真实路径、完整版本和启动阶段，失败时禁止补装或回退。

## 测试镜像

组件和摘要见 [Dockerfile](../../scripts/ci/test-image/Dockerfile)。升级 Node.js 时与 [.node-version](../../.node-version) 保持一致，升级页面浏览器时同步核对[Linux 组件](../linux-components.md#升级与排障)。浏览器检查规则见 [ADR0031](../adr/0031-ci-page-browser.md)。

### 发布与切换

维护者主动选择基础镜像摘要、Node.js 版本及归档摘要，按需更新锁文件或页面浏览器声明。上游发布不会自动切换作业使用的镜像。将镜像定义推到仓库内 `ci-image/` 分支以构建，或从 `main` 手动运行[镜像发布工作流](../../.github/workflows/test-image.yml)。

验收时临时挂载完整源码和锁定依赖。普通用户在 `--network=none` 容器中检查媒体工具、字体和两种浏览器，运行[正式包测试](../../tests/page-package.test.ts)，通过回环服务生成片段合成预览并核对视频像素。仅独立的 strace 检查容器授予 `SYS_PTRACE`。全部通过才推送同一候选镜像。PR 本身不构建或写入注册表。

普通升级通过以上功能验收后，在 PR 中用独立提交将运行摘要给出的 `ghcr.io/…@sha256:…` 同步写入 Vitest、Playwright 和进程追踪的三处引用。合并前在同一 PR 候选提交确认 `check` 与 `process-trace` 均通过。更换基础镜像、拆分镜像或专门优化性能时，切换前另做同一提交的专项对照，分别报告主检查等待及 Runner 总占用。

### 恢复

保留上一份已验证的镜像。发生回归时，先确认旧摘要仍能拉取且兼容当前源码。兼容时通过修复 PR 同步切回三处摘要，重新通过两项必需检查，再单独修复和发布新镜像。旧镜像不可用或不兼容时，直接修复并重新走发布与切换流程。
