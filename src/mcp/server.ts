import { verifyLoadedPlugin } from '../plugin-release.js';
import { preparePanel } from '../prepare-panel.js';
import { buildIdentity, compatibleRuntime } from '../build-identity.js';
import { readHostWorkspace, hostThreadId } from '../host-workspace.js';
import { bindWorkspace } from '../workspace-service.js';
import { z } from 'zod';
import { setBackgroundMusicSchema } from '../shared/contracts.js';
import { prepareEdit, setBackgroundMusic } from '../shared/client.js';
import { checkPageSchema, pageFramesSchema, contactSheetSchema, exportTaskRequestSchema, submitExportSchema, speechBatchSchema, updateExportSettingsSchema, submitSpeechSchema, voiceSchema, importPageSchema, setProjectStyleSchema, importMaterialSchema, importVideoSchema, batchSchema, segmentQuerySchema, scopedOperationSchema } from '../shared/contracts.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { checkPage, pageFrames, contactSheet, importStyle, setProjectStyle, importPage, queryVisualContext, importMaterial, previewSegment, queryVisualPreviews, submitExport, queryExports, cancelExport, submitSpeechBatch, queryExportSettings, saveExportSettings, localServiceUrl, querySpeech, submitSpeech, setVoice, queryStatus, importVideo, modifyBatch, querySegments, processSegments } from '../shared/client.js';

export function createBusinessMcp(url?: string) {
  const baseUrl = url === undefined ? undefined : localServiceUrl(url);
  const connection = async (meta: Record<string, unknown> | undefined) => {
    if (baseUrl) return baseUrl;
    await verifyLoadedPlugin();
    const threadId = hostThreadId(meta);
    const bound = await bindWorkspace(await readHostWorkspace(threadId), threadId);
    if (buildIdentity.state === 'known') {
      const current = (await queryStatus(bound)).buildIdentity;
      if (current?.state !== 'known' || !compatibleRuntime(current, buildIdentity)) throw new Error('服务版本与插件不一致，请执行插件更新流程后重试。');
    }
    return bound;
  };
  const server = new McpServer({ name: 'clapgrid', version: '0.2.0' });
  let rootChanges = 0;
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, () => { rootChanges++; });
  server.registerTool('clapgrid_host_context', {
    description: '只读检查实际 MCP 宿主提供的上下文能力，供工作空间绑定诊断。不会启动或连接项目服务；进程目录不是用户工作空间，诊断结果不代表已绑定项目。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    const capabilities = server.server.getClientCapabilities()?.roots;
    let roots: {
      state: 'unsupported' | 'available' | 'unavailable';
      listChanged: boolean;
      changeNotifications: number;
      entries?: { uri: string; name?: string }[];
    } = { state: 'unsupported', listChanged: capabilities?.listChanged === true, changeNotifications: rootChanges };
    if (capabilities) {
      try {
        const result = await server.server.listRoots({}, { timeout: 3000, signal: extra.signal });
        roots = { ...roots, state: 'available', entries: result.roots.map(({ uri, name }) => ({ uri, ...(name ? { name } : {}) })) };
      } catch {
        // 诊断失败不是「没有工作空间」；不回显宿主错误中的任意元数据。
        roots = { ...roots, state: 'unavailable' };
      }
    }
    let workspace: string | null = null;
    try { workspace = await readHostWorkspace(hostThreadId(extra._meta)); } catch { /* 未核对不等于没有工作空间。 */ }
    const client = server.server.getClientVersion();
    const context = {
      client: client ? { name: client.name, version: client.version } : null,
      processDirectory: process.cwd(),
      buildIdentity,
      roots,
      workspace,
      bindingReady: false,
    };
    return { content: [{ type: 'text', text: JSON.stringify(context) }], structuredContent: context };
  });
  server.registerTool('clapgrid_prepare_panel', {
    description: '快速打开当前聊天工作空间的 ClapGrid：一次核对已加载插件、宿主目录、在线服务和版本，ready 返回完整面板 URL；needs-start 才进入组件准备和启动流程。异常停止，不启动服务、不修改片段或制作任务。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try {
      const result = await preparePanel(extra._meta);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '快速打开未确认，请检查连接。' }] };
    }
  });
  server.registerTool('clapgrid_status', {
    description: '查询 ClapGrid 独立本地服务及当前项目状态。仅查询，不启动服务或修改业务状态。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try {
      const status = await queryStatus(await connection(extra._meta));
      return { content: [{ type: 'text', text: JSON.stringify(status) }], structuredContent: status };
    } catch (error) {
      if (error instanceof Error && /^(插件|服务版本)/.test(error.message)) return { isError: true, content: [{ type: 'text', text: error.message }] };
      return { isError: true, content: [{ type: 'text', text: `ClapGrid 服务不可用或身份不匹配（${baseUrl ?? '当前工作空间'}）。请通过插件入口经宿主允许启动服务后重试。` }] };
    }
  });
  server.registerTool('clapgrid_modify', {
    description: [
      '批量新增、粘贴、修改、删除或重排口播片段，也可确认素材归属和保存画面编排。',
      'materials 操作携带 {expected,assetIds}，只确认本句素材，不指定时间。composition 操作携带 {expected,plan:{duration,layers}}，duration 须与本句片段时长一致（秒）。',
      '图层共有 role（background/overlay）、from/to（相对本句起点的秒数）、x/y/width/height（相对 1920×1080 画布的比例）和 z（背景为 0，叠加为正数）。素材图层使用 kind=asset（旧编排可省略）、assetId 和 start（源起点秒）。页面图层使用 kind=page、pageId 和 assetIds，无 start。页面声明的 assetIds 必须是本句素材，并计入本句素材覆盖校验。',
      '背景连续覆盖片段时长，全部本句素材须被使用。透明角色用原生透明 PNG，叠加区间按本句内容确定，不默认均分、贯穿或跨句。普通制作请求须继续生成合成预览，先准备素材时停在归属阶段。',
      'edit 必须提供 text（文案），空字符串清空。',
      'pause 操作携带 {expected,seconds}，设置 0～5 秒的开口前停顿，最多两位小数。修改后现有编排和片段合成预览待更新，原配音仍有效。任务锁期间拒绝修改。',
      'videos 操作携带完整 expected 和按顺序排列的 videos: [{assetId,start}]，空数组解除全部关联。快照的 video 保存第一份素材，additionalVideos 保存其余素材。旧 video 操作替换全部关联，携带完整 expected、assetId 和 start（秒）；assetId 为 null 解除关联，使用同一 assetId 可只调整起点。两种兼容写入口都确认素材归属并清空旧编排，须继续显式 composition 后才能制作。',
      'paste 按非空行创建片段。reorder 必须提供查询时项目顺序 expectedIds 和全部身份的新顺序 ids。修改或删除必须携带完整 expected 片段快照。同一聊天可自动交接原位文案。根据原文拟稿前先调用 clapgrid_prepare_edit；提交发现文案变化时重新读取并重新拟稿，不能给旧改稿换快照后提交。目标变化或删除逐项跳过。断线后先查询，不自动重试。',
    ].join(' '),
    inputSchema: batchSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try {
      const result = await modifyBatch(await connection(extra._meta), input, extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '修改失败，结果未知，请查询项目；不会自动重试。' }] };
    }
  });
  server.registerTool('clapgrid_query_segments', {
    description: '按 all、明确 ids、文案包含条件 query 或表格当前勾选 selected 查询片段。返回项目顺序、稳定身份、文案、开口前停顿 pause（秒）及当前对话面板的勾选。selected 没有选择、关联缺失或已断开返回 unavailable；当前对话多个面板返回 ambiguous。关联不明时请用户明确指定片段，不能猜测其他对话面板；tableId 仍须属于当前对话。不会扩大为全项目。',
    inputSchema: segmentQuerySchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input, extra) => {
    try {
      const result = await querySegments(await connection(extra._meta), input.scope);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '查询失败' }] };
    }
  });
  server.registerTool('clapgrid_prepare_edit', {
    description: '收到用户的具体改稿指令且需要依据原文拟稿时，先按指定范围交接同一聊天的原位文案编辑，返回最新目标片段和快照。可能保存面板草稿，完成后不持有修改权。普通讨论和查询使用 clapgrid_query_segments。根据返回的文案生成改稿，再提交对应快照；提交若遇到文案变化，应在原范围内重新读取并重新拟稿。',
    inputSchema: segmentQuerySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ scope }, extra) => {
    try {
      const result = await prepareEdit(await connection(extra._meta), scope, extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '未能准备改稿，请核对面板草稿。' }] };
    }
  });
  server.registerTool('clapgrid_process_segments', {
    description: '按明确范围修改文案或删除片段。edit 必须提供 text，空字符串清空。提交会交接同一聊天的原位草稿；依赖原文的改稿先用 clapgrid_prepare_edit 再拟稿。必须携带 expected 片段快照；提交时固定目标，后续勾选变化不影响操作。空选择/断开拒绝，新增勾选未查询过则拒绝；内容过时逐项跳过。不会自动扩大范围或重试。',
    inputSchema: scopedOperationSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try {
      const result = await processSegments(await connection(extra._meta), input, extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '修改失败，请查询项目确认结果' }] };
    }
  });
  server.registerTool('clapgrid_import_style', {
    description: 'sourceDirectory 指定当前工作空间内的风格绝对目录（STYLE.md、lib/subtitle.js、example/index.html），返回不可变 styleId。STYLE.md 头部可选 summary（非空单行风格简介）、uses（风格用途的单行行内列表，短语内无英文逗号，列表无空项或重复项）和 needs（行内列表，取值仅 image-generation）。格式错误或未知能力拒绝导入。可选海报放在风格根目录 poster.jpg。最多 256 文件、32 MiB，拒绝链接。修改风格后重新导入，再设置为项目风格。',
    inputSchema: importPageSchema,
  }, async (input, extra) => {
    try { const result = await importStyle(await connection(extra._meta), input.sourceDirectory, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_set_project_style', {
    description: '按项目状态的 projectStyle.styleId 提交 expected，指定已导入的 styleId 设置项目风格，传 null 清空。未设置时 expected 为 null。遵循项目修改权。',
    inputSchema: setProjectStyleSchema,
  }, async (input, extra) => {
    try { const result = await setProjectStyle(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_import_page', {
    description: 'sourceDirectory 指定当前工作空间内包含 index.html 的绝对目录；按内容摘要保存不可变副本，重复内容返回相同 pageId。页面暴露 DUR、render(t)、READY；经 /style/ 使用项目风格。仅能读取自身、项目风格及页面图层 assetIds 声明的本句素材。',
    inputSchema: importPageSchema,
  }, async (input, extra) => {
    try { const result = await importPage(await connection(extra._meta), input.sourceDirectory, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_check_page', {
    description: '交接同一聊天的原位文案后，锁定项目并对当前口播片段的页面图层执行制作者自检，返回文字停留、出框、字幕遮挡和跨实例确定性警告。layerIndex 是编排 layers 的零基下标，省略则检查所有页面图层。文字和确定性检查的时间以图层起点为零，无 TEXTS(t) 时文字未检查。每层 cueAlignment 核对可选 CUES 的关键动作，t 为图层局部秒数，segmentTime 和 speechTime 为片段内秒数，delta 为动作减配音的偏差，绝对值超过 0.2 秒时警告。即使结果为 passed，也要逐条核对 text.incidental。自检不阻止预览，结果不属于审阅证据。',
    inputSchema: checkPageSchema,
  }, async (input, extra) => {
    try { const result = await checkPage(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_page_frames', {
    description: '交接同一聊天的原位文案后，锁定项目并从一个页面图层抽取最多 60 张 PNG（透明图层保留透明），返回图层局部时间和项目缓存绝对路径。sampling 传 {times:[…]} 或 {from,to,interval}。时间为图层局部秒数，须在 [0, DUR) 内。区间要求 from 不大于 to 且 interval 大于 0，从 from 采样至不超过 to 的最后一个等间隔时间点。多个页面图层时须用 layerIndex 指定编排 layers 的零基下标。',
    inputSchema: pageFramesSchema,
  }, async (input, extra) => {
    try { const result = await pageFrames(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_contact_sheet', {
    description: '按 taskId 从已成功的成片或当前片段合成预览解码合成画面。sampling 传 {times:[…]} 或 {from,to,interval}，单位为秒，分别使用全片或片段内时间 [0, 时长)，最多 60 帧。返回接触印样、每帧的时间与片段归属及 1920×1080 PNG 缓存路径。结果只用于制作者自检，不是审阅证据，不写入项目记录，也不阻止预览或导出。',
    inputSchema: contactSheetSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await contactSheet(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_import_material', {
    description: '导入用户指定的原生 PNG（含透明）、JPEG 或视频，复制原件到项目并返回素材身份。sourcePath 为用户指定的文件绝对路径，也可使用本回合 imagegen 工具返回的 savedPath，此路径来自工具输出，无需扫描或猜测。可附带 derivation 声明派生来源，记录 method（generate/edit/matte）、executor（Codex 生图填 codex-imagegen）、实际 model、prompt 和 inputs（本项目的直接输入素材 ID，纯文字生图填空数组）。时间由服务记录。不自动关联或编排。',
    inputSchema: importMaterialSchema,
  }, async (input, extra) => {
    try { const result = await importMaterial(await connection(extra._meta), input, undefined, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_visual_context', {
    description: '返回页面画布 1920×1080、导出帧率、/assets/<assetId> 原件地址及导入上限；返回项目风格身份、来源、简介和用途；以 /style/lib/ 导入项目风格模块。页面视口按图层尺寸取偶数，render(t) 使用图层局部时间，DUR 等于 to-from。查询指定片段当前文案、素材和已保存编排。duration 是片段时长，等于开口前停顿 pause 加有效配音的精确解码时长 speechDuration，单位为秒。timestamps 返回加上 pause 后的段内字级时间戳，null 表示无时间戳。先完成配音，再据此 duration 提交编排；缺失或待更新的配音会明确拒绝。',
    inputSchema: z.object({ segmentId: z.uuid() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await queryVisualContext(await connection(extra._meta), input.segmentId); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_preview_segment', {
    description: '请求本句真实合成，返回任务标识不代表成功。先用 clapgrid_visual_context 查询本句素材及片段时长，再提交 materials 归属及 composition 编排；需要有效配音和覆盖片段时长的编排。通过 clapgrid_visual_previews 查询终态，仅 succeeded 且 current 才可审阅。普通素材制作请求默认完成准备、编排和预览；明确先准备素材时不调用本工具。取消使用 clapgrid_cancel_export。',
    inputSchema: z.object({ segmentId: z.uuid() }).strict(),
  }, async (input, extra) => {
    try { const result = await previewSegment(await connection(extra._meta), input.segmentId, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_visual_previews', {
    description: '查询片段合成任务、错误、可播放结果和已记录的片段边界（序号、身份、起点、时长，时间单位为秒）。outputStatus 为 cleaned 时，outputMessage 显示「文件已清理」。current 为 false 的旧结果不能当作当前编排；修改文案、开口前停顿、素材、编排、声音或设置后须重新制作。', inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try { const result = await queryVisualPreviews(await connection(extra._meta)); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_import_video', {
    description: '导入用户明确指定的单个本地视频绝对路径（可在项目外），复制原件到项目并生成静音预览与缩略图。只能传入用户已授权的具体来源，不扫描或猜测路径。持有普通修改权直至完成；返回素材身份供多个片段复用。失败不自动重试。',
    inputSchema: importVideoSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try {
      const result = await importVideo(await connection(extra._meta), input.sourcePath, undefined, extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '导入失败，请查询项目确认结果' }] };
    }
  });
  server.registerTool('clapgrid_submit_speech', {
    description: '为一个明确片段生成配音。同一聊天的原位文案交接确认后，向 TokenDance seed-tts-2.0 提交最新文案。一次操作固定 UUID requestId；重发必须复用，仅明确的新操作使用新标识。返回已受理不代表成功。生成期间项目锁定；不会自动重试。',
    inputSchema: submitSpeechSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input, extra) => {
    try { const result = await submitSpeech(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_submit_speech_batch', {
    description: '按用户明确范围批量配音或重试。同一聊天的原位文案交接确认后，向 TokenDance 提交最新输入，可能计费。mode 为 generate 或 retry；scope 支持 ids、selected（仅当前对话面板，关联不明请明确指定片段）、all、query、missing_or_stale、failed_operation（必填上次 operationId）及 failed_project。只有用户明确要求全项目失败项才用 failed_project；“刚才失败的片段”必须用对应 failed_operation，先查询操作标识。失败范围必须 mode=retry，重试采用最新输入。提交时固定稳定身份与输入，空选择不扩大范围；删除、已成功或生成中的目标不重复提交并逐项反馈。一次操作固定 UUID requestId，断线或重发复用原标识和参数，返回已有任务/结果；只有用户明确新生成或重试才换标识。返回 accepted 不是成功，使用 clapgrid_speech_status 的 operations 查询逐项终态与汇总；已有任务 existing、跳过 skipped、拒绝 rejected 均有原因。整批结束才解锁，局部失败继续，不自动重试或补生成。',
    inputSchema: speechBatchSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input, extra) => {
    try { const result = await submitSpeechBatch(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_speech_status', {
    description: '查询批量 operations（id 为重试范围的 operationId）、逐片段反馈与完成/成功/失败/已中断/待完成汇总，以及配音任务标识、请求标识、输入快照、进度和结果、完整音频试听路径，以及统一声音和凭据是否配置；不回显密钥。',
    inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try { const result = await querySpeech(await connection(extra._meta)); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }; }
    catch { return { isError: true, content: [{ type: 'text', text: '配音状态查询失败，请检查本地服务' }] }; }
  });
  server.registerTool('clapgrid_set_voice', {
    description: '保存项目统一音色和语速（speechRate 整数 -50 至 100，0 为原速）。先交接同一聊天的原位文案。其他编辑占用或任务锁期间拒绝。不自动生成配音。',
    inputSchema: voiceSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await setVoice(await connection(extra._meta), input, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_export_settings', {
    description: '读取项目全片导出的编码、帧率、背景乐与媒体环境校验问题。固定 16:9、1920×1080、MP4。普通查询不持有修改权。',
    inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try { const result = await queryExportSettings(await connection(extra._meta)); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_set_export_settings', {
    description: '修改并自动保存全片导出设置，必须携带查询所得 expected 与完整 settings。编码 libx264/mpeg4；帧率 24/25/30/50/60。取得普通修改权后重读并拒绝过时设置，任务锁期间拒绝；不生成配音或修改已有成片。',
    inputSchema: updateExportSettingsSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await saveExportSettings(await connection(extra._meta), input, undefined, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_set_background_music', {
    description: '设置仅在全片导出时混入的一条项目背景乐。expected 填查询所得背景乐 ID，未设置时填 null。sourcePath 填用户明确指定的本机音频绝对路径，文件会复制到项目；填 null 移除设置并保留素材文件。任务锁期间拒绝修改。',
    inputSchema: setBackgroundMusicSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await setBackgroundMusic(await connection(extra._meta), input, undefined, extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_submit_export', {
    description: '先交接同一聊天的原位文案，再按项目顺序导出完整粗剪，筛选及勾选不改变范围。同项目运行期间重发返回已有任务。已受理后用 clapgrid_export_status 查询校验与终态，向用户汇总配音待更新等问题及对应片段。校验失败不跳片段、不自动配音。每次成功生成新文件。',
    inputSchema: submitExportSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (_input, extra) => {
    try { const result = await submitExport(await connection(extra._meta), extra.signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: `${(error as Error).message}；请先查询导出任务确认是否已受理` }] }; }
  });
  server.registerTool('clapgrid_export_status', {
    description: '查询全片导出任务标识、校验问题及对应片段、完成片段数、警告、取消清理与最终结果。succeeded 才代表成功；output 包含成片绝对路径及本地服务打开路径。segmentBoundaries 记录片段序号、身份、精确合成起点 start、包含开口前停顿的片段时长 duration 和帧对齐的画面切点 visualStart，单位为秒。technicalChecks 记录标准化前后实测响度（LUFS、dBTP、LU）和全片黑场区间（秒），用于制作者自检；旧任务可能缺少这些字段。',
    inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (_input, extra) => {
    try { const result = await queryExports(await connection(extra._meta)); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  server.registerTool('clapgrid_cancel_export', {
    description: '取消指定导出任务。返回 cleaning 表示正在停止媒体进程并清理临时文件，尚未解锁；查询直到 cancelled。成功成片和其他历史成片不会被删除。',
    inputSchema: exportTaskRequestSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input, extra) => {
    try { const result = await cancelExport(await connection(extra._meta), input.taskId); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: (error as Error).message }] }; }
  });
  return server;
}
