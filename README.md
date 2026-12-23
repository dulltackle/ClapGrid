# ClapGrid

通过 Codex 右侧表格组织口播视频。产品契约见 [docs/product-contract.md](docs/product-contract.md)，术语见 [GLOSSARY.md](GLOSSARY.md)。

在表格中编辑口播片段、管理素材、生成配音并审阅成片。通过对话让 Codex 编排画面或批量处理片段。Linux 插件可自动准备组件，各平台的验收进度见[交付门槛](docs/product-contract.md#开发门槛与交付门槛)。

## 使用入口

| 要做的事 | 当前说明 |
| --- | --- |
| 在 Codex 中打开项目 | 使用已安装的 `open-clapgrid`，按[打开流程](plugins/clapgrid/skills/open-clapgrid/SKILL.md#日常快速重开)重开、首次打开、离线启动或迁入旧项目 |
| 准备缺失的 Linux 组件 | [组件准备流程](plugins/clapgrid/skills/open-clapgrid/references/linux.md)；版本、来源与维护说明见 [Linux 用户目录运行组件](docs/linux-components.md) |
| 构建用于安装的插件包 | [业务 MCP 与插件](#业务-mcp-与插件) |
| 更新已安装插件并核对宿主 | [本机插件交付](docs/agents/plugin-delivery.md)，区分面板快更新与完整更新 |

## 运行条件

- Node.js 版本要求见 [package.json](package.json)，开发与构建另需 npm。项目使用内置的 `node:sqlite`，无需单独编译扩展。
- 视频处理要求 PATH 中有 FFmpeg 和 ffprobe。接触印样还需要支持 Fontconfig 的 `drawtext` 滤镜和中文字体。开发模式缺失组件时需自行补齐，预览与导出要求见[媒体检查](src/business/export-media.ts)。
- Codex 桌面端须有右侧内置浏览器与宿主命令执行能力。外部浏览器仅可辅助开发，不能替代右侧验收。
- 首次 `npm ci` 需要联网。宿主限制安装、文件写入或后台启动时遵守其审批；拒绝后停止，不改变安全配置或替换执行路径。

## 开发与构建

在仓库根目录执行：

```bash
npm ci
npm run dev -- --project /绝对路径/验证项目
```

开发模式在 `http://127.0.0.1:48762` 同源提供 Vite 页面与 API，前端修改支持热更新，HMR WebSocket 复用当前 HTTP 端口。多个开发预览可通过不同的 `--project` 和 `--port` 同时运行，无需额外分配热更新端口；服务端修改需重新运行。开发模式是前台进程，Ctrl+C 正常停止。

检查命令与范围见[检查与验收](docs/agents/verification.md#开发检查)。构建并运行：

```bash
npm run build
npm run start -- --project /绝对路径/验证项目
```

`start` 是构建后的前台服务。独立后台服务的命令见[服务退出与中断恢复](#服务退出与中断恢复)。

## 项目目录与安全边界

一个工作空间对应一个项目。正式插件将数据放在工作空间的 `clapgrid/`，备份时复制整个目录。成片在 `exports/`，启动日志在 `service.log`。旧格式项目请用原版本打开，新版会拒绝打开并保留原件。[项目格式与目录](src/business/project-paths.ts)和[绑定与恢复规则](docs/product-contract.md#运行保存与恢复)可供排障时查阅。

按[项目数据管理约定](docs/adr/0023-project-data-version-boundary.md)，项目数据不进版本库。ClapGrid 只补齐缺失的 `clapgrid/.gitignore`，已有忽略规则和跟踪记录仍然有效。工作空间里的文案、制作卡、页面和字幕模块源码、制作清单仍由你用 Git 管理。

服务仅监听 `127.0.0.1` 并核对 Host 和 Origin，同机进程仍可访问。预览通过已登记的素材身份提供，导入使用用户指定的来源，运行配置与密钥存放在项目外。文件访问规则见[本地文件与素材](docs/product-contract.md#本地文件与素材)。

## 画面素材与编排

在表格中打开本句的素材托盘，可导入素材或从项目选取。通过对话请 Codex 编排画面，再审阅片段合成预览。表格操作见[审阅与决策台](docs/ui-components.md#审阅与决策台)，制作流程见[画面编排制作约定](plugins/clapgrid/skills/open-clapgrid/references/composition.md)。

每段都可以有自己的画面设计。同一画面可以用多个页面图层叠加，也可以在一页内混合绘制。字幕默认开启。通过对话可为单段、勾选范围或全片关闭字幕、使用自定义模块或恢复默认。

## 业务 MCP 与插件

```bash
npm run mcp
npm run plugin:build
```

按用途列举常用工具。完整清单与参数见 [MCP 工具定义](src/mcp/server.ts)，返回数据结构见[共享类型](src/shared/contracts.ts)。

- 打开与诊断用 `clapgrid_prepare_panel`、`clapgrid_host_context`。
- 片段改稿用 `clapgrid_prepare_edit`、`clapgrid_modify`。
- 画面编排用 `clapgrid_visual_context`、`clapgrid_preview_segment`。
- 配音用 `clapgrid_submit_speech`、`clapgrid_speech_status`。
- 全片导出用 `clapgrid_export_settings`、`clapgrid_set_background_music`、`clapgrid_submit_export`、`clapgrid_export_status`。

设置背景乐前先读取当前导出设置。业务规则见[修改权与任务锁](docs/product-contract.md#修改权与任务锁)和[表格与业务 MCP 的反馈](docs/product-contract.md#表格与业务-mcp-的反馈)。

`npm run plugin:build` 将 `plugins/clapgrid/` 的插件源与服务、MCP 及面板打包到 `dist/plugin/clapgrid/`。将完整目录接入个人插件市场并安装后，在新对话使用 `open-clapgrid`。安装与宿主验证见[本机插件交付](docs/agents/plugin-delivery.md)。

## 单片段配音

在用户主目录的 `~/.config/clapgrid/.env` 配置 `TOKENDANCE_KEY`。在「统一声音设置」中选择音色和语速，修改会影响全项目。通过 TokenDance 生成配音可能产生费用。

在表格对应行选择「生成配音」。需要在开口前留出画面交接时间时，在「配音更多操作」中设置开口前停顿。生成、试听、重试和停顿规则见[配音与统一声音](docs/product-contract.md#配音与统一声音)，密钥和异常处理见[凭据与在线服务异常](docs/product-contract.md#凭据与在线服务异常)。

## 全片导出

在「更多 → 导出设置」选择「编辑设置」，调整编码、帧率或导入背景乐。保存后选择「导出全片」。设置随项目保存，下次导出生效。

在页脚「任务详情」展开成功的导出，查看实测响度和真峰值。若提示黑场，按全片时间回看涉及的片段，确认是否符合设计。旧任务可能没有检测结果。背景乐、预检、警告与取消规则见[全片导出](docs/product-contract.md#全片导出)。

## 服务退出与中断恢复

维护构建后的独立服务时，可在仓库根目录分开执行以下命令。启动后通过状态查询核对项目目录、实例和 PID。

```bash
npm run runtime -- start --project /绝对路径/验证项目
npm run runtime -- status --project /绝对路径/验证项目
npm run runtime -- stop --project /绝对路径/验证项目
```

明确选择中断任务并退出时，在停止命令末尾加 `--interrupt`。使用自定义端口时，各命令均附加原 `--port`。退出和重开行为见[运行、保存与恢复](docs/product-contract.md#运行保存与恢复)。

## 授权

ClapGrid 的源码、插件包、技能说明与文档采用 [MIT 许可](LICENSE)，理由见 [ADR0032](docs/adr/0032-mit-license.md)。

第三方内容沿用各自许可，不受上述授权覆盖。安装包内的 `THIRD-PARTY-NOTICES.txt` 在构建时按实际打包的依赖生成。Node、FFmpeg、Chrome Headless Shell 和字体由安装脚本单独下载，来源与许可见 [Linux 组件](docs/linux-components.md#固定第三方来源)。

## 自动检查与本地复现

按[检查与验收](docs/agents/verification.md)选择检查范围，按[原生 CI](docs/testing/native-ci.md)定位失败分片和报告。
