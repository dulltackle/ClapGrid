---
name: open-clapgrid
description: 打开当前本地工作空间固定项目的 ClapGrid 口播片段表格；检查组件、自动连接服务并在 Codex 右侧制作视频。
---

# 打开 ClapGrid

插件根目录为本技能目录的 `../..`；先解析绝对路径。全程中文沟通。

## 制作、局部修改与审阅

开始制作、局部修改或审阅时，先读取实际宿主工作空间根目录的 `video.md`，沿用当前项目的整体观感、参考与关键做法。缺少文档时，在 ClapGrid 源码目录运行 `node scripts/production.mjs init --project <宿主工作空间绝对路径>`，从[公共模板](https://github.com/dulltackle/ClapGrid/blob/main/docs/templates/video.md)初始化独立副本；引用检查使用同一入口的 `refs` 命令。制作命令的路径参数只定位当前项目文件，项目仍按既有工作空间归属规则识别。

需要深入设计动作、比较关系或制作卡时按需读取[通用制作指南 #102](https://github.com/dulltackle/ClapGrid/issues/102)；[视觉参考 #103](https://github.com/dulltackle/ClapGrid/issues/103)供项目选用。动态样片确认范围与完整成片审阅要求以当前项目 `video.md` 为准。

批量制作前，先展示能代表本项目素材、主要动作及转场的动态样片，取得真实用户视觉方向确认，并记录样片、采用方案的内容身份、原用户来源和范围。运行统一入口的 `sample` 命令，只有 `batchAllowed: true` 才按该方案与范围批量制作；待审、否决、错误版本与受控测试保持未许可。样片与方案的内容、范围未变时显式复用确认，实质变化后重新展示受影响范围。样片确认不替代其他画面、领域判断、发音听审或完整成片终审。记录格式按需读取[样片接入说明](https://github.com/dulltackle/ClapGrid/blob/main/docs/production-sample.md)。

### 制作文件存放

- 一次性临时文件放在系统临时目录，工作空间只保留需要引用或继续编辑的产物。
- 将制作清单或审阅记录引用的、由 agent 生成的派生媒体（如无音轨装配素材）放在工作空间根目录的 `renders/`。如果工作空间根目录的 `.gitignore` 缺少 `renders/` 条目，就补上这一行。`clapgrid/` 由 ClapGrid 管理，agent 不在其中新建文件或目录。
- 原地修改计划和审阅草稿，用 git 提交保留版本，禁止另存 `-vN` 文件。

### 选用项目风格

推荐或用户点名风格时，按[推荐风格](references/composition.md#推荐风格)查用途和所需能力。[选用风格](references/composition.md#选用风格)说明如何复制、导入、设为项目风格并在页面中引用。修改已有风格时，按[修改项目风格](references/composition.md#修改项目风格)处理简介、用途、海报和动态样片确认。风格的编写规则见[内置风格](../../styles/README.md)。导出前必须设置项目风格；旧项目格式需另建项目，保留旧项目文件。

### 逐句画面素材

用户要求为指定口播片段搭配画面或添加 IP 时，默认完成素材准备、逐句编排及可审阅合成结果；明确“先准备素材”才在导入与确认归属后停止。沿用已确认的视觉方向和范围；每句只加入对应素材，不擅自应用全片，不要求用户操作剪辑器。编排规则、页面运行约定、导入边界和自检流程见[画面编排制作约定](references/composition.md)。

1. 查询当前片段快照，导入素材并确认本句归属。
2. 准备有效配音，调用 `clapgrid_visual_context` 取得精确时长与输入，核对最新片段快照后提交编排；不默认均分、贯穿整句或跨句套用。
3. 需要动画背景、镜头推拉或透明标注时，编写并导入页面，以页面图层提交；修改页面后重新导入并提交新身份。交付前对页面图层做制作者自检。
4. 生成片段合成预览并查询终态，只有 `succeeded` 且 `current: true` 才提供本句可播放的合成结果。重新生成成功后，将制作清单中指向该片段旧预览的 `review` 改为新预览路径。ClapGrid 会回收旧预览，`production check` 会报告旧引用指向的文件缺失。失败报告原因，未知结果先查询，不自动重发写操作。
5. 用户通过对话要求修改时，重读该句输入、提交新编排并重新生成预览，保留无关片段和项目原件。全片导出读取同一已保存编排。

## 日常快速重开

用户明确要求迁入旧项目时，先走下方完整流程的迁入步骤。其他打开请求首先调用实际宿主的 `clapgrid_prepare_panel`，无需先执行 shell 检查或读取 Linux 准备流程。

- `state: ready`：用返回的完整 `url`、`threadId`、`project.id` 和 `instanceId` 直接进入「定位右侧表格」。不再检查组件或调用 `workspace-status`、`clapgrid_status`。
- `state: needs-start`：只有此结果表示明确离线。使用返回的 `workspace` 和 `threadId` 执行下方启动流程。
- 工具错误：按具体原因处理过期插件、版本不一致或身份异常，停止快速路径；不以异常为由自动启动或更换服务。
- 工具未加载：重载插件；组件缺失导致 MCP 无法加载时读取 Linux 准备流程。不得用命令行模拟 MCP 成功。

同一聊天、同一工作空间已有打开请求在进行时，合并后续请求，共用原来的启动、面板请求和等待截止时间。只读宿主查询临时断开由入口内部最多重试一次，外层不重复执行命令。报告失败环节及已知原因。

## 首次打开或明确离线

1. 从当前宿主上下文取得本地工作空间根目录和当前聊天 ID（本地执行环境的 `CODEX_THREAD_ID`）。没有本地工作空间时提示先选择或创建工作空间，停止打开；不使用插件目录、临时目录或上次项目。不可让用户另选 ClapGrid 项目目录或端口。
2. 用户明确要求从旧项目迁入时，在首次 open 前读取并完成[显式迁入流程](references/import.md)，取得成功结果后继续日常打开；目标已存在时遵循拒绝结果。
3. Linux 经宿主执行审批直接运行 `bash <插件根目录>/scripts/runtime-linux.sh open --workspace <宿主工作空间绝对路径> --thread <当前聊天ID>`。一次调用完成组件检查、发现或启动服务、核对绑定和就绪状态，不单跑 `check`。只有退出 10 明确未启动时才按[组件准备流程](references/linux.md)另行审批安装，安装成功再单独审批启动。其他系统检查 Node.js 至少 22.13 及 FFmpeg/ffprobe，将脚本入口替换为 `node <插件根目录>/dist/runtime.js`。
4. 审批拒绝、身份异常、版本不符或启动未确认时停止，保留运行任务，不绕过审批或自动重新启动。成功时核对返回的 `workspace`、`threadId`、`snapshot.project.directory`（工作空间下的 `clapgrid/`）、`snapshot.project.id`、`instanceId` 和已知 `buildIdentity`。用完整 `url` 进入下方流程。独立 `workspace-status` 与实际 `clapgrid_status`、`clapgrid_host_context`、面板指纹核对保留给诊断和仓库 `docs/agents/plugin-delivery.md` 的更新验收。不得配置 `CLAPGRID_SERVICE_URL`。

## 定位右侧表格

1. 在当前聊天连接 `iab = await cua.getBrowser({ id: "iab" })`，用 `cua.listTabs({ browser: "iab" })` 查找完整 `url` 相同的标签页，保留整个 `/binding/…`，不能只比端口、标题或项目。已有一页时原地聚焦；多页时只选 `iab.tabs.selected()` 返回的活动匹配页。无法确定时提示用户选择，停止，不新开、不关闭、不合并草稿或勾选。用 `open_in_codex` 的 `placement: "right"`、`target: { type: "browser", tabId: providerTabId }` 聚焦，已在右侧可见且活动时省去聚焦。缺少 `providerTabId` 时不以 URL 替代。不要向有效页传 URL、导航、刷新、滚动或点击表格。
2. 未匹配时先看本聊天是否已有相同绑定的待确认请求，包括上次超时的请求。有则只观察迟到的标签页。没有时检查本聊天旧绑定页（路径以 `/binding/<threadId>.` 开头，项目 ID 相同）。仅当旧绑定已失效、唯一且刚读到 `main[data-draft="false"]` 时，用该页公开的 `goto(url)` 导航到新绑定，再按原标签页标识聚焦。草稿存在、状态未知或无法安全复用时保留旧页供复制或放弃。不要向旧页提交改动。
3. 确需新开时只提交一次 `open_in_codex`，参数为 `placement: "right"`、`target: { type: "browser", url }`。提交前在当前聊天记住绑定和截止时间。自首次面板请求起最多等 15 秒，`queued` 也只观察。用当前聊天的标签页列表找相同 URL，再通过 `cua.getTab` 读取；使用剩余时间等待下面的就绪条件。超时报告「右侧表格尚未确认打开」，保留待确认记录，不能推断请求取消，不补开浏览器。迟到的页出现后沿用原页。
4. **成功条件**：右侧浏览器实际可见（`await (await iab.capabilities.get("visibility")).get()`）、活动标签页和完整地址匹配、页面可见，且该页 `main` 的 `data-project-id`、`data-instance-id` 与本次核对值一致。`data-clapgrid-table` 必须为 `rows`（视口内有口播片段）或 `empty`（成功读到空项目且空态可见）。用公开的 Playwright 定位器读取属性。任务锁和修改权占用允许只读查看。确认后清除待确认记录，按宿主规则用 `markDeliverable()` 保留交付页，简短报告已打开。
5. `loading`、`rendering`、`connecting`、`disconnected`、`error`、仅有旧行或框架均不算成功。有效页临时断线时等待原页恢复，必要时用原页「重新连接勾选」重试一次，提示用户重新勾选。无法确认身份、可见性、版本或连接时说明具体缺口，停止操作。

宿主提供会话级 `store` 和 `load` 时，第 3 步使用以下保护。以本次核对结果填入变量，完整绑定仅留在会话内，不写文件或日志。第 4 步成功后仅清除同一绑定的记录。会话重置后若聊天中仍有未确认请求，继续观察，不自动补发。

```js
const key = `clapgrid:opening:${threadId}:${projectId}`;
const pending = load(key);
if (pending?.url === url) {
  text({ pending: true, deadline: pending.deadline });
} else {
  const deadline = Date.now() + 15000;
  store(key, { url, deadline });
  const reply = await tools.mcp__codex_app__open_in_codex({ placement: "right", target: { type: "browser", url } });
  text({ deadline, error: !!reply.isError });
}
```

打开不发起配音、导出或片段写入。关闭面板或 MCP 不终止已受理任务。工作空间改变后保留旧页，重新核对当前工作空间，不重发制作请求。

用户要求退出服务时执行 `workspace-stop`，使用当前 workspace/thread 参数。有任务返回 `kept`，保持服务；仅用户明确选择“中断任务并退出”后加 `--interrupt`。`stopping` 仅表示已受理，继续查询至旧实例离线。普通 SIGTERM/SIGINT 也默认保持任务，不强制终止。恢复中断任务遵循现有清理与锁规则，不删除锁文件或媒体运行标记。

诊断宿主关联时可调用 `clapgrid_host_context`；roots 不支持不等于没有本地工作空间，进程目录也不是工作空间。旧位置项目仅按显式迁入流程复制，不以 `--project` 作为日常切换入口。
