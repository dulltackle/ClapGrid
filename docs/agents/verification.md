# 检查与验收

采用 [ADR0011：直接使用 Vitest 和 Playwright](../adr/0011-native-test-frameworks.md)。

文档新增、移动与整理遵循[文档维护约定](documentation.md)，由 [docs-commands 契约测试](../../tests/docs-commands.test.ts)随 `npm test` 与 CI 校验。

## 开发检查

使用仓库声明的 Node 版本与锁定依赖，并准备实际测试需要的浏览器、FFmpeg/ffprobe、Fontconfig 和中文字体。检查使用夹具和本地服务，不传入真实供应商凭据或发起收费调用。

直接使用 Vitest 运行逻辑与服务测试，使用 Playwright 运行浏览器测试；过滤、watch 和调试使用框架原生 CLI。按变更执行定向测试及必要类型检查、构建。非导入资源、外部程序或配置变化需显式扩大范围，不能假定相关选测覆盖所有依赖。样式和 UI 变更同时实际核对面板。

当前命令定义以 [`package.json`](../../package.json) 为准。常用入口：

```bash
npm test                                      # Vitest 全套逻辑与服务测试
npm exec vitest -- run tests/business.test.ts   # 定向业务测试
npm exec vitest -- --watch tests/project-editing.test.ts
npm run test:ui                                # Playwright 全套浏览器测试
npm exec playwright -- test tests/editing.spec.ts --debug
npm run check                                  # 类型检查、两套原生测试与生产构建
```

面板测试在本地和 [CI 镜像](../../scripts/ci/test-image/Dockerfile)中都通过 `channel: 'chromium'` 使用 [Playwright 完整 Chromium](https://playwright.dev/docs/browsers#chromium)，忽略 `CHROME_BIN`。[启动检查](../../scripts/ci/test-image/panel-chromium.ts)从锁文件安装的 `playwright-core/browsers.json` 读取 `chromium` 的 `browserVersion`，试启动浏览器并核对完整版本号。缺少浏览器时自动安装，`--list` 不触发下载。

本地缓存版本不符时测试会停止，保留共享缓存。可将 `PLAYWRIGHT_BROWSERS_PATH` 指向新的空目录后重试。离线运行前可用 `npm exec playwright -- install --no-remove --no-shell chromium` 预装，安装和测试须使用同一缓存目录。页面渲染的 Headless Shell 和持续交互验收独立于此选择。

定向样式检查使用 `npm exec vitest -- run tests/style-collisions.test.ts`。改动菜单、列顺序或布局时运行 `npm exec playwright -- test tests/layout.spec.ts tests/row-actions.spec.ts`；涉及面板与聊天之间的焦点或修改权交接时运行 `npm exec playwright -- test tests/workspace-panel-handoff.spec.ts tests/workspace-panel-recovery-media.spec.ts tests/segment-draft.spec.ts`。本机全量检查按 `npm run check` 的顺序串行执行两套测试。

口播片段表格的编辑、勾选或拖动交互变更（如 `src/panel/segment-*`、`text-editor.tsx` 及 `app.tsx` 中的编辑状态）时，定向运行 `npm exec playwright -- test tests/editing-stability.spec.ts tests/editing.spec.ts tests/editing-selection.spec.ts tests/drag.spec.ts`。这些用例覆盖编辑切换时的逐帧布局、连点与相邻双击的保存顺序、修改权与勾选保持，以及状态刷新后的键盘焦点。本地允许未提交内容，中断后可重跑，结论限于实际执行范围；取消和未执行不能算通过。

## 测试保障

产品夹具接入框架原生生命周期，不另建通用等待器、执行器、报告格式或结果认证。按独立故障保留、合并或删除测试，说明仍有意义的产品保障由何处承接。

口播片段编辑、配音、素材、成片、数据完整性、产品兼容及必要资源清理继续受测。必要边界实际运行 HTTP/SQLite、浏览器和媒体进程；配置保持零重试、禁止 `.only`、零收集失败，必要 UI 不用跳过代替通过。资源清理只作用于本次拥有的产品资源。

### 等待与资源清理

- 使用 [Vitest 配置](../../vitest.config.ts)的有限期限。提交、启动、写入只执行一次，用 `expect.poll` 或 `vi.waitFor` 等待本次操作完成。竞态、心跳、连接存活及迟到写入观察须覆盖完整窗口。不要靠加时、重试、注入时钟或新增产品事件掩盖竞态。
- Vitest 从[资源夹具](../../tests/helpers/resource-test.ts)取用本例的工厂和命令，显式传给辅助函数。只登记本例创建的目录，在工厂内建立连接、登记服务关闭入口和进程出生身份。阻止服务退出的请求、阻塞门及故障数据库连接交给连接夹具释放，等到 `onTestFinished` 已太晚。
- 外部命令接入测试取消信号，异步执行，在启动时记录进程身份。遗留异步操作不能借用清理预算。[每例清理](../../tests/helpers/project-resources.ts)共用一个截止时间，各阶段的独立资源都要尝试释放。只终止身份已确认的自有进程，发出信号后仍须确认退出。同步编码器替身仅设超时并发送 SIGTERM 不能保证返回。
- [浏览器项目](../../tests/helpers/project.ts)须确认旧服务关闭后才能执行离线操作和恢复启动，恢复失败不自动重试。[绑定项目](../../tests/helpers/bound-project.ts)独立拥有工作空间和绑定。[服务关闭预算](../../src/service-cleanup.ts)考虑了请求处理、宿主核对和媒体进程退出，与测试清理期限独立，不能保证抢占同步操作或覆盖串行最坏耗时。
- 超时、异常退出或启动失败均不能证明资源已释放。启动失败时跨构建按 `resourcesReleased` 字段判断，只有明确为真才可删目录。任务结束未确认时保留数据库。任何必要资源释放未确认时，测试失败并报告保留目录，保存归属证据，维持项目保护至服务进程退出，不强杀 guardian。

异常退出与取消见[限时运行](../../tests/bounded-run.test.ts)和[命令退出](../../tests/command-exit.test.ts)。外层须观察实际退出，兜底终止算失败。用 Vitest 的 `cancelCurrentRun('keyboard-input')` 验证协作取消，直接中断或强杀进程不能证明已清理。重启与释放见[项目生命周期](../../tests/project-lifecycle.spec.ts)、[服务启动](../../tests/service-startup.test.ts)、[服务收尾](../../tests/service-cleanup.test.ts)和[退出等待](../../tests/service-exit-wait.test.ts)。

## CI 完整验收

每个 PR 都须通过 GitHub Actions 的 [check](../../.github/workflows/check.yml) 和 [process-trace](../../.github/workflows/process-trace.yml)。main 必须通过 PR 合并，合并前与最新 main 同步，管理员同样受约束，禁止强推和删除 main。允许单人维护，审核与合并授权按会话要求执行。main 前进后更新分支并重跑。分支保护生效才可省去 main push 的重复检查。

CI 在实际检出提交上安装锁定依赖，执行类型检查、保留的全套测试和生产构建。任一阶段失败、取消或跳过均使汇总检查失败。已启动的测试即使失败或取消也须尝试保存报告，必需报告缺失或为空视为失败。未启动的测试不补造报告。

自动事件去重，手动触发与重跑独立。结论仅适用于实际检出的 PR 合并结果或手动指定版本，不能跨运行复用或宣称已重测 main。未运行的 CI 明确待验。合并前仍须执行必要专项，发布时独立验证实际产物和[宿主交付](plugin-delivery.md)。故障定位见[原生 CI](../testing/native-ci.md)。

## 性能与历史参考

性能结论注明实际源码、范围、工具、环境、缓存和配置，计入准备、安装、执行、报告保存与清理，披露 runner 总占用和资源成本。单轮结果只描述观察，不能推断波动或稳定改善。

旧测试协议已退出，历史结果不能证明当前版本通过。迁移与一次性测量约定见 [ADR0011](../adr/0011-native-test-frameworks.md) 和 [#200](https://github.com/dulltackle/ClapGrid/issues/200)。[制作验收](../production.md)和[插件交付](plugin-delivery.md)各自保留独立验证。

## 持续交互验收

需要在实际连接的浏览器中交互核对候选面板时，按[持续交互验收指南](../testing/acceptance.md)选择场景、采集结果并停止现场。结论适用于候选源码服务及其独立面板。正式插件交付仍需按[本机插件交付](plugin-delivery.md)核对实际宿主。
