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

框架负责收集、调度、隔离、浏览器生命周期、等待、清理和报告；产品 fixture/helper 接入原生生命周期。按独立故障保留、合并或删除测试，并说明仍有意义的产品保障由何处承接。

口播片段编辑、配音、素材、成片、数据完整性、产品兼容及必要资源清理继续受测。必要边界实际运行 HTTP/SQLite、浏览器和媒体进程；配置保持零重试、禁止 `.only`、零收集失败，必要 UI 不用跳过代替通过。资源清理只作用于本次拥有的产品资源。

## CI 完整验收

CI 在自身检出的提交上安装锁定依赖，执行类型检查、全套保留测试和生产构建。以 CI 提交、步骤状态、原生报告及失败附件为依据；失败须传播，必需报告保存失败须可见。真实 CI 未运行时明确待验，本地通过不能替代。

每个 PR 全量执行 `check` 与 `process-trace`，保留手动入口；main push 不自动重复执行。此流程要求 GitHub 分支保护生效：main 必须通过 PR 合并，两项必需检查均由 GitHub Actions 提供并通过，分支合并前与最新 main 同步，管理员同样受约束，禁止强制推送和删除 main。main 前进后，其他 PR 须更新分支并重新检查；保护未生效时不得依赖该流程。

PR 合并结果和手动 ref 的结论分别对应实际检出，不跨运行复用成功结论，也不把 PR 通过表述成 main 提交重新测试通过。保留自动事件去重策略，手动和重跑独立；必要专项仍在合并前执行。发布安装包时针对实际产物独立验证，安装包及实际宿主状态按[插件交付](plugin-delivery.md)分别验证。

执行接线、环境配置与报告位置见[原生 CI 说明](../testing/native-ci.md)，实际触发事件与步骤以[主检查 workflow](../../.github/workflows/check.yml)和[进程追踪 workflow](../../.github/workflows/process-trace.yml)为准。

## 性能与历史参考

性能结论注明实际源码、范围、工具、环境、缓存和配置，计入准备、安装、执行、报告保存与清理，披露 runner 总占用和资源成本。单轮结果只描述观察，不能推断波动或稳定改善。

测试迁移范围、旧机制退出及 #192 一次性性能验收约定见 [ADR0011](../adr/0011-native-test-frameworks.md)，旧机制退出与保障承接清单见 [#200](https://github.com/dulltackle/ClapGrid/issues/200)。这些历史约定不自动成为新任务的测量轮次要求。旧验证协议可查提交 `2f6fa2a` 中的 `docs/agents/verification-protocols.md`，仅用于理解历史证据。历史通过记录不能作为新候选的执行结果。

旧测试命令、参数、报告与后台验收协议已退出，不提供兼容入口。产品制作的 `evidence` / `verify-package` 和插件 `plugin:verify` 仍按[制作命令](../production.md)及[插件交付](plugin-delivery.md)使用。

## 持续交互验收

需要在实际连接的浏览器中交互核对候选面板时，按[持续交互验收指南](../testing/acceptance.md)选择场景、采集结果并停止现场。结论适用于候选源码服务及其独立面板。正式插件交付仍需按[本机插件交付](plugin-delivery.md)核对实际宿主。
