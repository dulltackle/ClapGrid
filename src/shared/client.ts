import { projectRoutes } from './project-routes.js';
import { statusSchema, type ServiceStatus, type Batch, type BatchResult, queryResultSchema, type SegmentScope, type ScopedOperation } from './contracts.js';
import type { BackgroundMusic, SetBackgroundMusic, UpdateExportSettings, ImportMaterial, RenameMaterial } from './contracts.js';
import { HANDOFF_MS, handoffMessageSchema, type HandoffMessage, type HandoffResult } from './edit-handoff.js';

export async function queryStatus(baseUrl: string): Promise<ServiceStatus> {
  const response = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.error === 'string' ? body.error : `服务查询失败：HTTP ${response.status}`);
  }
  return statusSchema.parse(await response.json());
}

export function localServiceUrl(value = 'http://127.0.0.1:48762'): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('服务地址必须为 http://127.0.0.1:<端口>。');
  }
  return url.origin;
}

function requireEditToken(token: string) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('缺少修改权凭据，请重新取得修改权。');
  return token;
}

/** 成功响应表示事务已提交；超时/断线的结果未知，不自动重发。 */
export async function saveSegment(baseUrl: string, change: { text: string; id?: string }, token: string, handoff?: { id: string; baseHash: string }): Promise<ServiceStatus> {
  const response = await fetch(`${baseUrl}${change.id ? projectRoutes.editSegment.panel : projectRoutes.addSegment.panel}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Edit-Token': requireEditToken(token), ...(handoff ? { 'X-Edit-Handoff': handoff.id } : {}) },
    body: JSON.stringify(handoff ? { ...change, baseHash: handoff.baseHash } : change), signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  if (!response.ok) {
    const body = await response.json();
    throw new Error(typeof body.error === 'string' ? body.error : `保存失败：HTTP ${response.status}`);
  }
  return statusSchema.parse(await response.json());
}

function checksMedia(batch: Batch) {
  return batch.changes.some(change => change.kind === 'video' || change.kind === 'videos' || change.kind === 'materials' || change.kind === 'composition');
}

export async function modifyBatch(baseUrl: string, batch: Batch, signal?: AbortSignal): Promise<BatchResult> {
  const response = await fetch(`${baseUrl}${projectRoutes.modifyBatch.codex}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(batch),
    signal: signal ?? (checksMedia(batch) ? undefined : AbortSignal.timeout(30000)), redirect: 'error',
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `修改失败：HTTP ${response.status}`);
  return { ...body, status: statusSchema.parse(body.status) };
}

export type EditSession = { token: string; status: ServiceStatus; close: () => Promise<void>; closed: Promise<void> };

/** 连接覆盖整个编辑过程；不自动重连，失联后旧凭据不可用于保存。 */
export async function beginEdit(baseUrl: string, inline?: { tableId: string; draftId: string }): Promise<EditSession> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const params = inline ? `?${new URLSearchParams(inline)}` : '';
    const response = await fetch(`${baseUrl}/api/edit-session${params}`, { method: 'POST', signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error((await response.json()).error ?? '无法取得修改权');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let initial = '';
    while (!initial.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('编辑连接已断开');
      initial += decoder.decode(chunk.value, { stream: true });
    }
    const data = JSON.parse(initial.split('\n')[0]!);
    const status = statusSchema.parse(data.status);
    const token: string = data.token;
    clearTimeout(timeout);
    const closed = (async () => {
      try { while (!(await reader.read()).done) { /* 消费连接心跳。 */ } }
      catch { /* 调用方通过 closed 处理断线，释放后也会正常结束。 */ }
    })();
    return {
      token, status, closed,
      async close() {
        try {
          await fetch(`${baseUrl}/api/edit-session/release`, {
            method: 'POST', headers: { 'X-Edit-Token': token }, signal: AbortSignal.timeout(3000), keepalive: true,
          });
        } finally { controller.abort(); }
      },
    };
  } catch (error) { controller.abort(); throw error; }
  finally { clearTimeout(timeout); }
}

async function postJson(baseUrl: string, path: string, input: unknown, token?: string, signal?: AbortSignal | null) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Edit-Token': token } : {}) },
    body: JSON.stringify(input), signal: signal === null ? undefined : signal ?? AbortSignal.timeout(30000), redirect: 'error',
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `请求失败：HTTP ${response.status}`);
  return body;
}

export async function querySegments(baseUrl: string, scope: SegmentScope) {
  return queryResultSchema.parse(await postJson(baseUrl, projectRoutes.querySegments.shared, { scope }));
}
export async function prepareEdit(baseUrl: string, scope: SegmentScope, signal: AbortSignal) {
  return queryResultSchema.parse(await postJson(baseUrl, projectRoutes.prepareEdit.codex, { scope }, undefined, signal));
}
export async function processSegments(baseUrl: string, input: ScopedOperation, signal?: AbortSignal): Promise<BatchResult> {
  const body = await postJson(baseUrl, projectRoutes.processSegments.codex, input, undefined, signal);
  return { ...body, status: statusSchema.parse(body.status) };
}
export async function modifyUserBatch(baseUrl: string, input: Batch, token: string, signal?: AbortSignal): Promise<BatchResult> {
  // 媒体校验由服务端逐进程限时；不能沿用短文本编辑的 30 秒总超时。
  const body = await postJson(baseUrl, projectRoutes.modifyBatch.panel, input, requireEditToken(token), signal ?? (checksMedia(input) ? null : undefined));
  return { ...body, status: statusSchema.parse(body.status) };
}

export type TableSession = { tableId: string; handoff?: boolean; select: (ids: string[]) => Promise<void>; activity?: (busy: boolean) => Promise<void>; close: () => Promise<void>; closed: Promise<void> };

/** 表格连接只保存临时勾选，不占用项目修改权；失联后禁止沿用旧选择。 */
export async function connectTable(baseUrl: string, onHandoff?: (message: Exclude<HandoffMessage, { kind: 'cancel' }>, signal: AbortSignal) => Promise<HandoffResult>): Promise<TableSession> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const handoff = onHandoff && new URL(baseUrl).pathname.startsWith('/binding/');
    const response = await fetch(`${baseUrl}/api/table-session${handoff ? '?handoff=1' : ''}`, { method: 'POST', signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error('表格选择连接失败');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let initial = '';
    while (!initial.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('表格选择连接已断开');
      initial += decoder.decode(chunk.value, { stream: true });
    }
    const first = JSON.parse(initial.split('\n')[0]!);
    const tableId: string = first.tableId;
    clearTimeout(timeout);
    const handoffs = new Map<string, { request: AbortController; deadline: number }>();
    const handleLine = (line: string) => {
      if (!line || !onHandoff) return;
      const parsed = handoffMessageSchema.safeParse(JSON.parse(line));
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.kind === 'cancel') { handoffs.get(message.id)?.request.abort(); return; }
      const now = Date.now();
      for (const [id, state] of handoffs) if (state.deadline <= now) handoffs.delete(id);
      if (handoffs.has(message.id) || message.deadline <= now) return;
      const request = new AbortController();
      handoffs.set(message.id, { request, deadline: message.deadline });
      void onHandoff(message, request.signal).catch(error => ({ kind: 'failed' as const, message: (error as Error).message }))
        .then(async result => {
          if (!request.signal.aborted) await postJson(baseUrl, '/api/table-handoff', { tableId, id: message.id, result }, undefined,
            AbortSignal.any([request.signal, AbortSignal.timeout(5000)]));
        }).catch(() => {});
    };
    const closed = (async () => {
      let buffer = initial.slice(initial.indexOf('\n') + 1);
      try {
        while (true) {
          const lines = buffer.split('\n');
          buffer = lines.pop()!;
          for (const line of lines) handleLine(line);
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
      } catch { controller.abort(); }
      finally { for (const { request } of handoffs.values()) request.abort(); handoffs.clear(); }
    })();
    // 顺序发送勾选变化，避免较早的请求迟到覆盖新选择。
    let queue = Promise.resolve();
    let active = true;
    return {
      tableId, closed, handoff: first.handoff === 1,
      async activity(busy) { await postJson(baseUrl, '/api/panel-activity', { tableId, busy }, undefined, AbortSignal.timeout(3000)); },
      select(ids) {
        const snapshot = [...ids];
        queue = queue.then(async () => {
          if (!active) throw new Error('表格选择连接已断开');
          await postJson(baseUrl, '/api/table-selection', { tableId, ids: snapshot }, undefined, AbortSignal.timeout(5000));
        });
        return queue;
      },
      async close() {
        active = false;
        controller.abort();
        await fetch(`${baseUrl}/api/table-session/release`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tableId }),
          signal: AbortSignal.timeout(3000), keepalive: true, redirect: 'error',
        }).catch(() => {});
      },
    };
  } catch (error) { controller.abort(); throw error; }
  finally { clearTimeout(timeout); }
}

/** 导入仅接收用户明确指定的文件；不自动扫描路径或重试。 */
async function importVideo(baseUrl: string, path: string, sourcePath: string, token: string | undefined, signal?: AbortSignal) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Edit-Token': token } : {}) },
    body: JSON.stringify({ sourcePath }), signal, redirect: 'error',
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '视频导入失败');
  return { asset: body.asset as import('./contracts.js').VideoAsset, status: statusSchema.parse(body.status) };
}

export async function querySpeech(baseUrl: string): Promise<import('./contracts.js').SpeechStatus> {
  const response = await fetch(`${baseUrl}/api/speech`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.error === 'string' ? body.error : '配音状态查询失败');
  }
  return response.json();
}

export function panelClient(baseUrl: string) {
  return {
    ...projectActions(baseUrl, 'panel'),
    async importVideo(input: string, token: string, signal?: AbortSignal) {
      return importVideo(baseUrl, projectRoutes.importVideo.panel, input, requireEditToken(token), signal);
    },
    async importMaterial(input: string | ImportMaterial, token: string, signal?: AbortSignal) {
      return importMaterial(baseUrl, projectRoutes.importMaterial.panel, input, requireEditToken(token), signal);
    },
    async renameMaterial(input: RenameMaterial, token: string, signal?: AbortSignal) {
      return renameMaterial(baseUrl, projectRoutes.renameMaterial.panel, input, requireEditToken(token), signal);
    },
    async saveExportSettings(input: UpdateExportSettings, token: string, signal?: AbortSignal) {
      return saveExportSettings(baseUrl, projectRoutes.saveExportSettings.panel, input, requireEditToken(token), signal ?? AbortSignal.timeout(45000));
    },
    async setBackgroundMusic(input: SetBackgroundMusic | { expected: string | null; file: File }, token: string, signal?: AbortSignal) {
      return setBackgroundMusic(baseUrl, projectRoutes.setBackgroundMusic.panel, input, requireEditToken(token), signal);
    },
  };
}

export function codexClient(baseUrl: string) {
  return {
    ...projectActions(baseUrl, 'codex'),
    importVideo(input: string, signal?: AbortSignal) {
      return importVideo(baseUrl, projectRoutes.importVideo.codex, input, undefined, signal);
    },
    importMaterial(input: string | ImportMaterial, signal?: AbortSignal) {
      return importMaterial(baseUrl, projectRoutes.importMaterial.codex, input, undefined, signal);
    },
    renameMaterial(input: RenameMaterial, signal?: AbortSignal) {
      return renameMaterial(baseUrl, projectRoutes.renameMaterial.codex, input, undefined, signal);
    },
    saveExportSettings(input: UpdateExportSettings, signal?: AbortSignal) {
      return saveExportSettings(baseUrl, projectRoutes.saveExportSettings.codex, input, undefined, signal ?? AbortSignal.timeout(45000 + HANDOFF_MS));
    },
    setBackgroundMusic(input: SetBackgroundMusic, signal?: AbortSignal) {
      return setBackgroundMusic(baseUrl, projectRoutes.setBackgroundMusic.codex, input, undefined, signal);
    },
  };
}

function projectActions(baseUrl: string, source: 'panel' | 'codex') {
  const speechTimeout = source === 'panel' ? 5000 : 30000;
  return {
    async submitSpeech(input: { requestId: string; segmentId: string }, signal?: AbortSignal): Promise<import('./contracts.js').SpeechTask> {
      let response: Response; let body: any;
      try {
        response = await fetch(`${baseUrl}${projectRoutes.submitSpeech[source]}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
          signal: signal ?? AbortSignal.timeout(speechTimeout), redirect: 'error',
        });
        body = await response.json();
      } catch {
        throw new Error(`提交未确认，请使用同一请求标识 ${input.requestId} 查询或重发；不会自动生成新请求。`);
      }
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '配音请求被拒绝');
      return body;
    },
    async setVoice(input: import('./contracts.js').Voice, signal?: AbortSignal) {
      return postJson(baseUrl, projectRoutes.setVoice[source], input, undefined, signal ?? AbortSignal.timeout(speechTimeout));
    },
    async submitSpeechBatch(input: import('./contracts.js').SpeechBatchRequest, signal?: AbortSignal): Promise<import('./contracts.js').SpeechBatchResult> {
      return postJson(baseUrl, projectRoutes.submitSpeechBatch[source], input, undefined, signal);
    },
    async submitExport(signal?: AbortSignal): Promise<import('./contracts.js').ExportTask> {
      return postJson(baseUrl, projectRoutes.submitExport[source], {}, undefined, signal);
    },
    async previewSegment(segmentId: string, signal?: AbortSignal): Promise<import('./contracts.js').ExportTask> {
      return postJson(baseUrl, projectRoutes.previewSegment[source], { segmentId }, undefined, signal);
    },
    checkPage(input: import('./contracts.js').CheckPage, signal?: AbortSignal) {
      return postJson(baseUrl, projectRoutes.checkPage[source], input, undefined, signal ?? null);
    },
    pageFrames(input: import('./contracts.js').PageFrames, signal?: AbortSignal) {
      return postJson(baseUrl, projectRoutes.pageFrames[source], input, undefined, signal ?? null);
    },
  };
}

export async function queryExportSettings(baseUrl: string): Promise<import('./contracts.js').ExportStatus> {
  const response = await fetch(`${baseUrl}/api/export-settings`, { signal: AbortSignal.timeout(45000), redirect: 'error' });
  if (!response.ok) throw new Error('读取导出设置失败，请检查本地服务');
  return response.json();
}
async function saveExportSettings(baseUrl: string, path: string, input: UpdateExportSettings, token: string | undefined, signal: AbortSignal): Promise<{ settings: import('./contracts.js').ExportSettings; status: ServiceStatus }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Edit-Token': token } : {}) },
    body: JSON.stringify(input), signal, redirect: 'error',
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '导出设置保存失败，请重新查询确认结果');
  return { settings: body.settings, status: statusSchema.parse(body.status) };
}

async function setBackgroundMusic(baseUrl: string, path: string, input: SetBackgroundMusic | { expected: string | null; file: File }, token: string | undefined, signal?: AbortSignal): Promise<{ backgroundMusic: BackgroundMusic | null; status: ServiceStatus }> {
  let body;
  if ('file' in input) {
    if (!token) throw new Error('请在面板中选择背景乐文件');
    const query = new URLSearchParams({ expected: input.expected ?? '', name: input.file.name });
    const response = await fetch(`${baseUrl}${path}?${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Edit-Token': token },
      body: input.file, signal, redirect: 'error',
    });
    body = await response.json();
    if (!response.ok) throw new Error(body.error ?? '背景乐导入失败');
  } else {
    body = await postJson(baseUrl, path, input, token, signal ?? null);
  }
  return { backgroundMusic: body.backgroundMusic, status: statusSchema.parse(body.status) };
}

export async function queryExports(baseUrl: string): Promise<import('./contracts.js').ExportTasksStatus> {
  const response = await fetch(`${baseUrl}/api/exports`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) throw new Error('读取导出任务失败');
  return response.json();
}
export async function cancelExport(baseUrl: string, taskId: string): Promise<import('./contracts.js').ExportTask> {
  return postJson(baseUrl, projectRoutes.cancelExport.shared, { taskId });
}

async function importMaterial(baseUrl: string, path: string, input: string | ImportMaterial, token: string | undefined, signal?: AbortSignal) {
  const request = typeof input === 'string' ? { sourcePath: input } : input;
  const body = await postJson(baseUrl, path, request, token, signal ?? null);
  return { asset: body.asset as import('./contracts.js').VideoAsset, status: statusSchema.parse(body.status) };
}
async function renameMaterial(baseUrl: string, path: string, input: RenameMaterial, token: string | undefined, signal?: AbortSignal) {
  const body = await postJson(baseUrl, path, input, token, signal);
  return { asset: body.asset as import('./contracts.js').VideoAsset, status: statusSchema.parse(body.status) };
}
export async function queryVisualPreviews(baseUrl: string): Promise<import('./contracts.js').ExportTasksStatus> {
  const response = await fetch(`${baseUrl}/api/visual-previews`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.error === 'string' ? body.error : '读取片段合成预览失败');
  }
  return response.json();
}

export async function queryVisualContext(baseUrl: string, segmentId: string): Promise<{ projectStyle: import('./contracts.js').ProjectStyle | null; segment: import('./contracts.js').Segment; assets: import('./contracts.js').VideoAsset[]; duration: number; pause: number; speechDuration: number; timestamps: import('./contracts.js').SpeechTimestamp[] | null; compositionCurrent: boolean; page: { canvas: { width: number; height: number }; fps: number; assetUrls: Record<string, string>; limits: { files: number; bytes: number }; readyTimeoutSeconds: number } }> {
  const response = await fetch(`${baseUrl}/api/visual-context/${segmentId}`, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  const body = await response.json(); if (!response.ok) throw new Error(body.error ?? '读取制作输入失败'); return body;
}

export async function setProjectStyle(baseUrl: string, input: import('./contracts.js').SetProjectStyle, signal?: AbortSignal) {
  const body = await postJson(baseUrl, projectRoutes.setProjectStyle.codex, input, undefined, signal);
  const status = statusSchema.parse(body.status);
  return { projectStyle: status.snapshot.projectStyle, status };
}

export async function importStyle(baseUrl: string, sourceDirectory: string, signal?: AbortSignal) {
  const body = await postJson(baseUrl, projectRoutes.importStyle.codex, { sourceDirectory }, undefined, signal);
  return { style: body.style as { styleId: string; fileCount: number; bytes: number }, status: statusSchema.parse(body.status) };
}

export async function importPage(baseUrl: string, sourceDirectory: string, signal?: AbortSignal) {
  const body = await postJson(baseUrl, projectRoutes.importPage.codex, { sourceDirectory }, undefined, signal);
  return { page: body.page as import('./contracts.js').ImportedPage, status: statusSchema.parse(body.status) };
}

export function contactSheet(baseUrl: string, input: import('./contracts.js').ContactSheetRequest, signal?: AbortSignal): Promise<import('./contracts.js').ContactSheet> {
  return postJson(baseUrl, projectRoutes.contactSheet.shared, input, undefined, signal ?? null);
}
