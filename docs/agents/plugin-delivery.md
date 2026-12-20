# 本机插件交付

源码合并、安装成功和宿主加载是三个独立阶段。涉及本机插件的工作按下列流程收尾；用户已有更新授权时继续执行，受保护路径仍走宿主审批。

仅打开或重开项目时使用已安装的 `open-clapgrid`，按[打开流程](../../plugins/clapgrid/skills/open-clapgrid/SKILL.md#日常快速重开)执行；Linux 缺组件时按[组件准备流程](../../plugins/clapgrid/skills/open-clapgrid/references/linux.md)处理。更新插件后仍须完成本页的实际宿主验收。

## UI 迭代与面板快更新

开发检查与合并验收按[检查与验收](verification.md)执行。样式迭代实际核对面板，稳定后统一更新；安装身份和真实宿主交付按本页流程验证。

schema 2 保留完整包身份，额外标识运行时、面板资源及协议。第一次引入此机制仍需下列完整更新和宿主重载。之后 `plugin:update` 仅在运行时与协议相容时选择面板快更新；旧身份、未知身份或运行时变化继续完整流程。

面板快更新校验完整发布包和读入快照后，原子切换资源代次，保留旧资源及回滚能力；不重启服务／MCP，不改变服务实例、项目或工作空间绑定。只有任务空闲、相关表格均有新鲜的空闲活动报告且没有编辑／播放时才能应用；未知或过期活动同样阻止更新。忙碌返回 `panel:pending`、`complete:false`，保留当前界面和项目，空闲后对相同包重新执行更新命令。

[面板快更新恢复规则](../adr/0029-panel-update-recovery.md)要求服务单独声明 `panelRecovery`。运行时变化仍需完整更新。若已选定快更新却缺少安全恢复能力，命令在改动安装内容前退出。服务按请求 ID 和切换序号确认操作归属，响应丢失时可取消尚未完成的切换，或在确认空闲后撤销本次切换。

命令会同时锁定收据、市场源和安装缓存。快更新失败后，只有生效面板、市场源、相关缓存和收据均回到各自原状态，才会报告 `rollback: restored` 并以失败退出。若确认原请求为待应用，则保留新安装包、原面板和相应收据。

遇 `needs-attention` 或强制中断，保留锁及现场。查看锁中的 `owner.json` 或再次执行返回的 `blockedBy`，按原进程、请求 ID 和恢复目录定位 `recovery.json`。核对执行阶段、已完成操作、原始指纹、目录是否存在及隔离副本，结合实际服务身份和磁盘内容人工处理。确认原进程已退出、状态已核实后才可手动处理残留锁。完成记录落盘后，清理或附加报告失败只列入 `warnings`，按报告路径核对。

应用后已打开的页面显示“刷新面板”，不强制刷新或取消草稿。刷新前再次检查空闲状态，保存当前标签页的稳定勾选身份；重连后只恢复同项目、同实例、目标面板中仍存在的片段。再次断线仍清除旧勾选，空选不会扩大成全项目范围。

面板快更的验收按角色核对：构建／安装核对完整包，实际 MCP／服务核对运行时，实际浏览器核对生效面板，并继续核对协议、工作空间、服务实例及[实际证据](#证据格式)。旧页面未刷新不能通过；收据区分安装目标、已加载运行时和生效面板，不把旧进程报告为已升级。

## 完整插件更新

1. 完成代码检查并记录目标提交。改动涉及 `scripts/build-plugin.mjs` 的打包入口（含渲染 worker）、外部依赖或随包运行资源时，在执行更新前运行 `npm exec vitest -- run tests/page-package.test.ts`，在正式包里实际启动服务并生成页面预览；失败即停在源码阶段修复，不进入安装和重载。用 `codex plugin marketplace list --json`、`codex plugin list --json` 和实际 `clapgrid_host_context` 确认当前安装来源。只更新对应的 ClapGrid 市场条目，保留其他插件与配置。
2. 从干净的目标提交执行 `npm run plugin:update -- --revision <提交> --marketplace-root <市场根目录> --cache-root <Codex 插件缓存根目录> --workspace <当前工作空间> --thread <当前聊天ID>`。参数必须来自当前宿主与安装信息。此命令构建完整包、校验指纹、保存恢复包、通过 `codex plugin add` 安装并正常重启空闲服务。
3. 有任务或编辑占用时保持服务，等待用户结束后再更新。失败以返回的 `backup`、`rollback`、`rollbackError` 为准；`needs-attention` 时保留现场和恢复目录。更新仅操作插件包和服务生命周期，不迁移、删除或重建 `clapgrid/` 项目。
4. 安装成功返回 `host: reload-required`、`complete: false`。重载以第 2 步的返回为门槛：`installed` 与 `service` 均为 `verified`，且 `identity.source.commit` 等于目标提交；任一不满足时按第 3 步处理，不请求重载。满足后使用宿主支持的插件重载入口；若当前工具无法重载，告知用户“安装已完成，宿主仍需重载”，同时写明目标提交和重载后待验的第 5 步动作。用户回复已重载后，先调用实际 `clapgrid_host_context` 核对已加载身份属于目标提交，仍为旧身份时再次请求重载，不进入第 5 步。不能用另起一个 MCP 测试进程代替实际调用证据。
5. 重新调用实际 `clapgrid_host_context` 和 `clapgrid_status`，在实际 Codex 面板中观察表格并采集浏览器证据，核对目标构建、安装包、MCP、服务及面板指纹，以及工作空间、服务实例。保存本次实际观察后运行 `npm run plugin:verify -- --build <构建包> --installed <安装包> --workspace <工作空间> --service-url <服务根地址> --mcp-evidence <宿主证据> --panel-evidence <面板证据>`。按[证据格式](#证据格式)检查来源和有效期，并核对各方身份一致。
6. 最终报告分别列出源码提交／合并状态、本机安装版本、实际宿主验证结果。仅第 5 步退出 0 才称“已更新可用”；其余状态报告尚未完成的具体环节和恢复位置。

## 构建身份诊断

磁盘更新后，旧进程仍报告加载时的身份。用[诊断命令](../../scripts/diagnose-identity.mjs)比较构建包、安装包、实际宿主和现存服务。磁盘包由 [readPluginIdentity](../../scripts/plugin-identity.mjs) 重新计算指纹并核对入口，不能只读清单或比较版本号、提交和路径。指纹只用于核对内容，不能认证发布者。

```sh
npm run diagnose:identity -- --build dist/plugin/clapgrid \
  --installed /明确的安装目录 --mcp-evidence /临时目录/host-evidence.json \
  --workspace /当前工作空间 --service-url http://127.0.0.1:现存端口
```

默认退出码 0 只表示诊断完成。逐项查看状态，缺少基准或证据时不能判定一致。按 `nextSteps` 先核对安装包，再按需重载宿主、重采证据。确认工作空间没有运行任务后，再决定是否重启服务。正式验收仍按[完整插件更新](#完整插件更新)执行。

## 证据格式

“宿主证据”和“面板证据”是本机插件交付的流程术语。证据有效期为 5 分钟，`observedAt` 使用实际采集时间。过期或来自未来的证据判为 `unknown`。来源是采集者的声明，证据只证明采集时刻。需要核对重载时，分别保存重载前后的实际调用原件和汇总结果。

采集宿主证据时，通过当前聊天已加载的 MCP 宿主调用工具，使用实际返回的 `structuredContent`。入口确实不可达时填 `status: "unreachable"`，省略响应字段，保留该项未验证。`controlled-test` 仅用于受控集成测试，正式交付要求实际宿主和实际浏览器来源。

宿主可达时使用 `{ "source": "actual-host", "observedAt": "ISO时间", "status": "reachable", "response": <实际clapgrid_host_context结构化结果>, "serviceStatus": <实际clapgrid_status结构化结果> }`。`serviceStatus` 用于正式交付中关联实际服务。

面板可达时使用 `{ "source": "actual-browser", "observedAt": "ISO时间", "status": "reachable", "response": { "buildIdentity": <已加载页面的 window.__clapgridBuildIdentity>, "instanceId": <该面板绑定地址下 /api/status 响应的 instanceId>, "workspace": <已核对的工作空间> } }`。同时保留表格截图。用面板加载的脚本身份核对面板版本，用该页面正常读取的状态响应核对实例和项目目录。两项证据均在实际浏览器采集。

更新收据位于 `${XDG_DATA_HOME:-$HOME/.local/share}/clapgrid/plugin-update.json`，供新版打开入口和 MCP 检查已加载版本是否过期；从指定源码提交更新时还记录来源仓库，后续已提交的插件代码变化会触发更新提示（纯合并且文件不变不误报）。收据不是宿主成功证据。恢复包默认位于同目录的 `updates/` 下，结果含精确路径。更新锁残留时先检查原更新进程及结果，确认恢复策略后再处理，不自动抢占锁。
