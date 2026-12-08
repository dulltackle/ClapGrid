import { projectModification } from './project-modification.js';
import { editHandoff, type InlineEdit, type PanelHandoffConnection } from './edit-handoff.js';
import { handoffResultSchema, textHashSchema } from '../shared/edit-handoff.js';
import { SERVICE_CLEANUP_MS, beforeServiceDeadline, ServiceCleanupError } from '../service-cleanup.js';
import { loadPanelRelease, panelDocument, type PanelRelease } from './panel-releases.js';
import { buildIdentity } from '../build-identity.js';
import { readHostWorkspace } from '../host-workspace.js';
import { workspaceProject } from '../workspace-service.js';
import { mediaScope, startMediaGuardian } from '../business/media-guardian.js';
import { z } from 'zod';
import { localSpeechRuntime } from './speech-config.js';
import type { SpeechRuntime } from '../business/speech.js';
import { createHash, createHmac, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, openSync, fstatSync, createReadStream, constants, closeSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { claimProjectService } from '../business/service-ownership.js';
import { openBusiness } from '../business/index.js';
import { ExportFileCleanedError } from '../business/export-files.js';
import { setBackgroundMusicSchema } from '../shared/contracts.js';
import { speechBatchSchema, submitSpeechSchema, voiceSchema, updateExportSettingsSchema, type SegmentScope } from '../shared/contracts.js';
import { checkPageSchema, pageFramesSchema, contactSheetSchema, importPageSchema, setProjectStyleSchema, submitExportSchema, exportTaskRequestSchema, renameMaterialSchema, importMaterialSchema, importVideoSchema, addSegmentSchema, editSegmentSchema, batchSchema, segmentQuerySchema, selectionSchema, scopedOperationSchema, type ServiceStatus } from '../shared/contracts.js';

/** 心跳复用宿主工作空间核对结果的最长时间。 */
const HEARTBEAT_HOST_CHECK_MS = 5000;
const handoffEditSchema = editSegmentSchema.extend({ baseHash: textHashSchema });
const codexEditSchemas: Record<string, z.ZodType | undefined> = {
  '/api/codex/background-music': setBackgroundMusicSchema, '/api/codex/project-style': setProjectStyleSchema,
  '/api/codex/import-style': importPageSchema, '/api/codex/import-page': importPageSchema,
  '/api/codex/export-settings': updateExportSettingsSchema, '/api/codex/rename-material': renameMaterialSchema,
  '/api/codex/import-material': importMaterialSchema, '/api/codex/import-video': importVideoSchema,
  '/api/codex/modify': batchSchema, '/api/codex/process': scopedOperationSchema,
};

export interface ServiceOptions {
  projectDirectory: string;
  workspaceDirectory?: string;
  panelDirectory: string;
  port: number;
  dev?: boolean;
  speechRuntime?: SpeechRuntime;
}

export async function startService(options: ServiceOptions) {
  let releaseProject: () => void;
  try { releaseProject = claimProjectService(options.projectDirectory); }
  catch (error) { throw new ServiceCleanupError([error], false, options.projectDirectory, '项目保护获取失败'); }
  let guardian: Awaited<ReturnType<typeof startMediaGuardian>>;
  try { guardian = await startMediaGuardian(options.projectDirectory); }
  catch (error) {
    const released = (error as { resourcesReleased?: boolean })?.resourcesReleased === true;
    if (released) {
      try { releaseProject(); }
      catch (cleanup) { throw new ServiceCleanupError([error, cleanup], false, options.projectDirectory, '服务初始化失败'); }
    }
    throw new ServiceCleanupError([error], released, options.projectDirectory, '服务初始化失败');
  }
  return mediaScope.run(guardian.run, () => startOwnedService(options, guardian, releaseProject));
}

async function startOwnedService(options: ServiceOptions, guardian: Awaited<ReturnType<typeof startMediaGuardian>>, releaseProject: () => void) {
  let ownedBusiness: ReturnType<typeof openBusiness> | undefined;
  let businessInitializationReleased = true;
  let vite: import('vite').ViteDevServer | undefined;
  let listeningServer: import('node:http').Server | undefined;
  const requests = new Set<Promise<void>>();
  let stopping = false;
  let closeConnections = () => {};
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const deadline = Date.now() + SERVICE_CLEANUP_MS;
    const errors: unknown[] = [];
    const attempt = async (phase: string, run: () => unknown) => {
      try { await beforeServiceDeadline(deadline, phase, run); return true; }
      catch (error) { errors.push(error); return false; }
    };
    stopping = true;
    // 先启动业务取消和请求排空；HTTP/Vite 等待不能耗尽任务获得取消的机会。
    const connectionsStopped = await attempt('连接撤销', closeConnections);
    const businessClosing = ownedBusiness
      ? ownedBusiness.close(deadline, Promise.allSettled([...requests])).then(() => true, error => { errors.push(error); return false; })
      : Promise.resolve(businessInitializationReleased);
    // HMR 复用 HTTP 服务，先释放升级后的 WebSocket，避免 HTTP 关闭等待连接。
    const viteStopped = !vite || await attempt('Vite 关闭', () => vite!.close());
    let httpStopped = true;
    if (listeningServer) httpStopped = await attempt('HTTP 关闭', async () => {
      listeningServer!.closeAllConnections();
      await new Promise<void>((resolve, reject) => listeningServer!.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()));
    });
    const businessStopped = await businessClosing;
    // 即使业务失败，也关闭 guardian 以取消其媒体；未知业务状态下仍保留数据库和服务保护。
    let mediaStopped = false;
    // 即便前面的等待用尽预算，仍发送既有 IPC 关闭请求；不能把它认作退出确认。
    try { await guardian.close(deadline); mediaStopped = true; } catch (error) { errors.push(error); }
    let released = connectionsStopped && httpStopped && viteStopped && businessStopped && mediaStopped;
    if (released) released = await attempt('项目保护释放', () => releaseProject());
    if (errors.length || !released) throw new ServiceCleanupError(errors, released, options.projectDirectory, '服务关闭失败');
  })();
  try {
    try { ownedBusiness = openBusiness(options.projectDirectory, options.speechRuntime ?? localSpeechRuntime(), guardian.verify); }
    catch (error) { businessInitializationReleased = (error as { resourcesReleased?: boolean })?.resourcesReleased !== false; throw error; }
    const business = ownedBusiness;
    const instanceId = randomUUID();
    const bindingKey = randomBytes(32);
    // 每个对话只保留当前代次；重复 MCP 绑定复用它，核对失败删除并使旧 URL 永久失效。
    const bindingGenerations = new Map<string, string>();
    const signature = (value: string) => createHmac('sha256', bindingKey).update(value).digest('base64url');
    // 每次宿主核对都要启动一个 codex app-server；心跳只负责发现失联与工作空间变化，
    // 因此同一对话同一绑定代次的所有长连接共享核对结果，并限制频率。受理操作仍逐次重新核对。
    const heartbeatChecks = new Map<string, { binding: string; at: number; check: Promise<string> }>();
    const readHeartbeatWorkspace = (threadId: string, binding: string) => {
      const cached = heartbeatChecks.get(threadId);
      if (cached?.binding === binding && Date.now() - cached.at < HEARTBEAT_HOST_CHECK_MS) return cached.check;
      const check = readHostWorkspace(threadId);
      heartbeatChecks.set(threadId, { binding, at: Date.now(), check });
      check.catch(() => { if (heartbeatChecks.get(threadId)?.check === check) heartbeatChecks.delete(threadId); });
      return check;
    };
    const workspace = options.workspaceDirectory ? workspaceProject(options.workspaceDirectory).workspace : undefined;
    if (workspace && workspaceProject(workspace).project !== business.getSnapshot().project.directory) throw new Error('项目不属于指定工作空间。');
    const startedAt = new Date().toISOString();
    const files = new Map<string, Buffer>();
    if (!options.dev) {
      // 显式白名单只包含构建产物，项目数据库与媒体永不经静态路由暴露。
      for (const file of readdirSync(options.panelDirectory, { recursive: true, withFileTypes: true })) {
        if (file.isFile()) {
          const absolute = join(file.parentPath, file.name);
          const relative = absolute.slice(options.panelDirectory.length).replaceAll('\\', '/');
          files.set(relative, readFileSync(absolute));
        }
      }
      if (!files.has('/index.html')) throw new Error('面板构建缺失，请先运行 npm run build。');
    }
    let activePanelIdentity = buildIdentity;
    const releases = new Map<string, PanelRelease>();
    if (buildIdentity.state === 'known' && buildIdentity.panelFingerprint) releases.set(buildIdentity.panelFingerprint.slice(7), { identity: buildIdentity, files: new Map(files) });
    const panelActivity = new Map<string, { busy: boolean; at: number }>();
    const status = (): ServiceStatus => ({
      application: 'clapgrid', apiVersion: 1, instanceId, pid: process.pid, buildIdentity, activePanelIdentity, idleStopSupported: true,
      startedAt, snapshot: business.getSnapshot(), ...business.getActivity(),
    });
    const tableSessions = new Map<string, PanelHandoffConnection & { close: () => void }>();
    const modification = projectModification(business, status);
    const handoff = editHandoff(tableSessions, business.getActivity, modification.userSession,
      segmentId => business.getSnapshot().segments.find(segment => segment.id === segmentId)?.text);
    const finishTable = (id: string) => {
      business.disconnectTable(id);
      panelActivity.delete(id);
      const close = tableSessions.get(id);
      tableSessions.delete(id);
      if (close) { handoff.disconnect(close); close.close(); }
    };
    closeConnections = () => {
      const errors: unknown[] = [];
      const revoke = (run: () => void) => { try { run(); } catch (error) { errors.push(error); } };
      for (const id of tableSessions.keys()) revoke(() => finishTable(id));
      revoke(() => modification.revokeAll());
      if (errors.length) throw new AggregateError(errors, '连接撤销失败');
    };
    const closeService = close;
    const requestStop = (interrupt = false, idleOnly = false) => {
      if (!interrupt && (business.getActivity().taskLocked || (idleOnly && business.getActivity().modification))) return { outcome: 'kept', message: '有任务正在执行或项目正在编辑，默认保持服务。仅明确选择“中断任务并退出”才停止。' };
      stopping = true;
      setImmediate(() => { void closeService().catch(error => console.error('服务清理失败，不能确认已退出：', error)); });
      return { outcome: 'stopping', message: '正在停止服务，等待任务结束和清理。' };
    };
    const handleRequest = async (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => {
      if (stopping) { response.writeHead(503); response.end('服务正在退出'); return; }
      const host = `127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      const reject = (status: number, message: string) => {
        response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: message }));
      };
      if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        reject(403, '仅允许本机同源访问。'); return;
      }
      let url: URL;
      try {
        url = new URL(request.url ?? '/', `http://${host}`);
      } catch {
        reject(400, '请求路径无效。'); return;
      }
      let path = url.pathname;
      let bindingPrefix = '';
      let tableOwner: string | undefined;
      let verifyBinding = async (_read = readHostWorkspace) => {};
      const match = /^\/binding\/([^/]+)(\/.*)?$/.exec(path);
      if (match) {
        const token = match[1]!;
        const [threadId, generation, signed, extra] = token.split('.');
        const expected = threadId && generation ? signature(`${threadId}.${generation}`) : '';
        if (!workspace || extra || !threadId || !generation || bindingGenerations.get(threadId) !== generation || !signed || !/^[A-Za-z0-9_-]{43}$/.test(signed) || signed.length !== expected.length || !timingSafeEqual(Buffer.from(signed), Buffer.from(expected))) {
          reject(409, '工作空间或服务身份已改变，请关闭重开 ClapGrid。'); return;
        }
        verifyBinding = async (read = readHostWorkspace) => {
          try {
            if (await read(threadId) !== workspace || bindingGenerations.get(threadId) !== generation) throw new Error('当前工作空间已改变，请关闭重开。');
          } catch (error) {
            if (bindingGenerations.get(threadId) === generation) bindingGenerations.delete(threadId);
            // 清理该代次的面板，避免重新绑定后在下一次心跳前读取旧勾选或持有旧修改权。
            const revoked = `/binding/${token}`;
            if (heartbeatChecks.get(threadId)?.binding === revoked) heartbeatChecks.delete(threadId);
            for (const [id, session] of tableSessions) if (session.binding === revoked) finishTable(id);
            modification.revokeBinding(revoked);
            throw error;
          }
        };
        try { await verifyBinding(); } catch { reject(409, '当前工作空间已改变或无法核对，请关闭重开 ClapGrid。'); return; }
        // 宿主核对期间可能已经断线，不能在错过 close 事件后再取得会话或修改权。
        if (response.destroyed) return;
        bindingPrefix = `/binding/${token}`;
        tableOwner = threadId;
        path = match[2] ?? '/';
      }
      if (workspace && !bindingPrefix && path !== '/api/identity' && path !== '/api/binding' && !path.startsWith('/assets/') && !path.startsWith('/panel-release/')) {
        reject(409, '缺少工作空间绑定，请通过插件入口重新打开。'); return;
      }
      const json = (body: unknown) => {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(body, (key, value) => bindingPrefix && (key === 'url' || key === 'previewUrl') && typeof value === 'string' && /^\/(api|media)\//.test(value) ? `${bindingPrefix}${value}` : value));
      };
      const runCodex = <T,>(work: () => T) => handoff.run(bindingPrefix, response, verifyBinding, work);
      const captureTargets = (scope: SegmentScope | z.infer<typeof speechBatchSchema>['scope']) => {
        if (scope.kind !== 'selected' && scope.kind !== 'query') return undefined;
        const result = business.querySegments(scope, tableOwner);
        if (result.availability !== 'available') throw new Error(result.message);
        return {
          ids: result.segments.map(segment => segment.id),
          tableId: scope.kind === 'selected' ? scope.tableId ?? result.tables[0]?.tableId : undefined,
        };
      };
      const checkTable = (targets: ReturnType<typeof captureTargets>) => {
        if (targets?.tableId) business.assertTableOwner(targets.tableId, tableOwner);
      };
      if (path === '/api/identity' && request.method === 'GET') {
        json({ application: 'clapgrid', workspace, projectDirectory: business.getSnapshot().project.directory,
          projectId: business.getSnapshot().project.id, instanceId, buildIdentity, activePanelIdentity }); return;
      }
      if (path === '/api/binding') {
        if (!workspace || request.method !== 'POST') { reject(409, '此服务不支持工作空间绑定。'); return; }
        const timeout = setTimeout(() => request.destroy(), 5000);
        try {
          let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 4096) throw new Error('请求过大'); }
          const input = z.object({ threadId: z.uuid(), workspace: z.string(), projectId: z.string(), instanceId: z.string() }).strict().parse(JSON.parse(body));
          if (input.workspace !== workspace || input.projectId !== business.getSnapshot().project.id || input.instanceId !== instanceId || await readHostWorkspace(input.threadId) !== workspace) {
            throw new Error('工作空间或服务身份不一致。');
          }
          const generation = bindingGenerations.get(input.threadId) ?? randomUUID();
          bindingGenerations.set(input.threadId, generation);
          const value = `${input.threadId}.${generation}`;
          json({ binding: `${value}.${signature(value)}` });
        } catch { reject(409, '无法核对工作空间绑定，请关闭重开。'); }
        finally { clearTimeout(timeout); }
        return;
      }
      if (path === '/api/panel-activity' || path === '/api/panel-release') {
        if (request.method !== 'POST' || !bindingPrefix) { reject(405, '需要当前工作空间绑定的 POST'); return; }
        if (stopping) { reject(503, '服务正在退出，不能更新面板'); return; }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') { reject(415, '请使用 application/json。'); return; }
        const timeout = setTimeout(() => request.destroy(), 5000);
        try {
          let text = ''; for await (const chunk of request) { text += chunk; if (text.length > 8192) throw new Error('请求过大'); }
          const input = JSON.parse(text);
          if (path === '/api/panel-activity') {
            const value = z.object({ tableId: z.uuid(), busy: z.boolean() }).strict().parse(input);
            business.assertTableOwner(value.tableId, tableOwner);
            panelActivity.set(value.tableId, { busy: value.busy, at: Date.now() });
            json({ accepted: true }); return;
          }
          const value = z.object({ packageDirectory: z.string().optional(), rollbackFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(), instanceId: z.uuid(), expectedPanelFingerprint: z.string() }).strict().refine(value => !!value.packageDirectory !== !!value.rollbackFingerprint).parse(input);
          if (value.instanceId !== instanceId || activePanelIdentity.state !== 'known' || activePanelIdentity.panelFingerprint !== value.expectedPanelFingerprint) throw new Error('面板代次或服务实例已改变');
          const next = value.packageDirectory ? await loadPanelRelease(value.packageDirectory, business.getSnapshot().project.directory) : releases.get(value.rollbackFingerprint!.slice(7));
          if (!next) throw new Error('回滚面板代次不存在');
          await verifyBinding();
          const busy = () => business.getActivity().taskLocked || !!business.getActivity().modification || [...tableSessions.keys()].some(id => {
            const activity = panelActivity.get(id); return !activity || activity.busy || Date.now() - activity.at > 6000;
          });
          if (busy()) { json({ outcome: 'pending', reason: '项目有任务、编辑、播放或面板状态尚未确认', activePanelIdentity }); return; }
          if (activePanelIdentity.state !== 'known' || activePanelIdentity.panelFingerprint !== value.expectedPanelFingerprint) throw new Error('面板代次已改变');
          if (next.identity.state !== 'known' || !next.identity.panelFingerprint) throw new Error('面板身份无效');
          releases.set(next.identity.panelFingerprint.slice(7), next);
          files.clear(); for (const [path, bytes] of next.files) files.set(path, bytes);
          activePanelIdentity = next.identity;
          json({ outcome: 'applied', activePanelIdentity, instanceId }); return;
        } catch (error) { if (!response.destroyed) reject(409, error instanceof Error ? error.message : '面板更新未确认'); }
        finally { clearTimeout(timeout); }
        return;
      }
      const heartbeat = (finish: () => void) => {
        let checking = false;
        return setInterval(() => {
          if (response.destroyed) { finish(); return; }
          if (checking) return;
          checking = true;
          void verifyBinding(threadId => readHeartbeatWorkspace(threadId, bindingPrefix)).then(() => { if (!response.destroyed) response.write('\n'); }, finish).finally(() => { checking = false; });
        }, 1000);
      };
      if (stopping && request.method !== 'GET') { reject(503, '服务正在退出，不能受理新操作'); return; }
      if (path === '/api/service/stop') {
        if (request.method !== 'POST') { reject(405, '请使用 POST。'); return; }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') { reject(415, '请使用 application/json。'); return; }
        const timer = setTimeout(() => request.destroy(), 5000);
        try {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 4096) { reject(413, '请求内容过大'); return; }
            chunks.push(Buffer.from(chunk));
          }
          const input = z.object({ instanceId: z.uuid(), interrupt: z.boolean().default(false), idleOnly: z.boolean().default(false) }).strict().parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          await verifyBinding();
          if (input.instanceId !== instanceId) { reject(409, '服务实例已改变，请重新查询再决定退出'); return; }
          json(requestStop(input.interrupt, input.idleOnly));
        } catch { if (!response.destroyed) reject(400, '退出请求无效'); }
        finally { clearTimeout(timer); }
        return;
      }
      const actionPath = path.replace(/^\/api\/codex\//, '/api/');
      if (actionPath === '/api/page/check' || actionPath === '/api/page/frames' || path === '/api/exports/contact-sheet' || actionPath === '/api/visual-previews/submit' || actionPath === '/api/exports/submit' || path === '/api/exports/cancel') {
        if (request.method !== 'POST') { reject(405, '请使用 POST。'); return; }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') { reject(415, '请使用 application/json。'); return; }
        const timeout = setTimeout(() => request.destroy(), 5000);
        try {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 4096) { reject(413, '请求内容过大'); return; }
            chunks.push(Buffer.from(chunk));
          }
          clearTimeout(timeout);
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          await verifyBinding();
          if (response.destroyed) return;
          if (actionPath === '/api/page/check' || actionPath === '/api/page/frames' || path === '/api/exports/contact-sheet') {
            const controller = new AbortController();
            const abort = () => controller.abort();
            response.once('close', abort);
            try {
              if (response.destroyed) return;
              const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60 * 1000)]);
              if (path === '/api/exports/contact-sheet') {
                const result = await business.contactSheet(contactSheetSchema.parse(input), signal);
                if (!response.destroyed) json(result);
              } else {
                const parsed = (actionPath === '/api/page/check' ? checkPageSchema : pageFramesSchema).parse(input);
                const inspect = () => business.inspectPage(parsed, signal);
                const result = path === actionPath ? await inspect() : await runCodex(inspect);
                if (!response.destroyed) json(result);
              }
            } finally { response.off('close', abort); }
          } else if (actionPath === '/api/visual-previews/submit' || actionPath === '/api/exports/submit') {
            const segmentId = actionPath === '/api/visual-previews/submit' ? z.object({ segmentId: z.uuid() }).strict().parse(input).segmentId : undefined;
            if (!segmentId) submitExportSchema.parse(input);
            const submit = () => segmentId ? business.submitPreview(segmentId) : business.submitExport();
            json(path === actionPath ? submit() : await runCodex(submit));
          }
          else { json(business.cancelExport(exportTaskRequestSchema.parse(input).taskId)); }
        } catch (error) { if (!response.destroyed) reject(error instanceof ExportFileCleanedError ? 410 : 400, error instanceof Error ? error.message : '导出请求未受理'); }
        finally { clearTimeout(timeout); }
        return;
      }
      if (actionPath === '/api/speech/submit' || actionPath === '/api/speech/voice' || actionPath === '/api/speech/batch') {
        if (request.method !== 'POST') { reject(405, '请使用 POST。'); return; }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') { reject(415, '请使用 application/json。'); return; }
        const timeout = setTimeout(() => request.destroy(), 5000);
        try {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 16384) { reject(413, '请求内容过大'); return; }
            chunks.push(Buffer.from(chunk));
          }
          clearTimeout(timeout);
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          await verifyBinding();
          if (response.destroyed) return;
          if (actionPath.endsWith('/batch')) {
            const parsed = speechBatchSchema.parse(input);
            const replay = business.replaySpeechBatch(parsed);
            if (replay) { json(replay); return; }
            const targets = path !== actionPath ? captureTargets(parsed.scope) : undefined;
            const submit = () => {
              checkTable(targets);
              return business.submitSpeechBatch(parsed, tableOwner, targets?.ids);
            };
            json(path === actionPath ? submit() : await runCodex(submit));
          } else if (actionPath.endsWith('/submit')) {
            const parsed = submitSpeechSchema.parse(input);
            const replay = business.replaySpeech(parsed);
            if (replay) { json(replay); return; }
            const submit = () => business.submitSpeech(parsed);
            json(path === actionPath ? submit() : await runCodex(submit));
          } else {
            const voice = voiceSchema.parse(input);
            const saveVoice = () => business.setVoice(voice);
            json(path === actionPath ? saveVoice() : await runCodex(saveVoice));
          }
        } catch (error) { if (!response.destroyed) reject(409, error instanceof Error ? error.message : '配音请求未受理'); }
        finally { clearTimeout(timeout); }
        return;
      }
      if (path === '/api/table-session') {
        if (request.method !== 'POST') { reject(405, '请使用 POST 连接表格。'); return; }
        const tableId = business.connectTable(tableOwner);
        const supportsHandoff = !!bindingPrefix && url.searchParams.get('handoff') === '1';
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        response.write(JSON.stringify({ tableId, ...(supportsHandoff && { handoff: 1 }) }) + '\n');
        const timer = heartbeat(() => finishTable(tableId));
        tableSessions.set(tableId, {
          binding: bindingPrefix,
          close: () => { clearInterval(timer); response.end(); },
          sendHandoff: supportsHandoff ? message => {
            if (response.destroyed || response.writableEnded) throw new Error('面板连接已断开。');
            response.write(JSON.stringify(message) + '\n');
          } : undefined,
        });
        response.on('close', () => finishTable(tableId));
        return;
      }
      if (path === '/api/table-session/release' || path === '/api/table-selection' || path === '/api/segments/query' || path === '/api/table-handoff' || path === '/api/codex/prepare-edit') {
        if (request.method !== 'POST') { reject(405, '请使用 POST。'); return; }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') { reject(415, '请求必须使用 application/json。'); return; }
        const timeout = setTimeout(() => request.destroy(), 5000);
        try {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) { reject(413, '请求内容过大。'); return; }
            chunks.push(Buffer.from(chunk));
          }
          clearTimeout(timeout);
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          await verifyBinding();
          if (response.destroyed) return;
          if (path === '/api/segments/query') {
            json(business.querySegments(segmentQuerySchema.parse(input).scope, tableOwner));
          } else if (path === '/api/codex/prepare-edit') {
            const { scope } = segmentQuerySchema.parse(input);
            const targets = scope.kind === 'selected' ? captureTargets(scope) : undefined;
            json(await runCodex(() => {
              const activity = business.getActivity();
              if (activity.modification || activity.taskLocked) throw new Error('项目正被编辑或任务占用，无法准备改稿。');
              checkTable(targets);
              return business.querySegments(targets ? { kind: 'ids', ids: targets.ids } : scope, tableOwner);
            }));
          } else if (path === '/api/table-handoff') {
            const { tableId, id, result } = z.object({ tableId: z.uuid(), id: z.uuid(), result: handoffResultSchema }).strict().parse(input);
            json({ accepted: handoff.reply(tableId, bindingPrefix, id, result) });
          } else if (path === '/api/table-selection') {
            const { tableId, ids } = selectionSchema.parse(input);
            business.selectSegments(tableId, ids, tableOwner); json({ updated: true });
          } else {
            const { tableId } = selectionSchema.pick({ tableId: true }).parse(input);
            business.assertTableOwner(tableId, tableOwner);
            finishTable(tableId); json({ released: true });
          }
        } catch (error) { if (!response.destroyed) reject(400, path === '/api/codex/prepare-edit' && error instanceof Error ? error.message : '查询或勾选请求无效，表格连接可能已断开。'); }
        finally { clearTimeout(timeout); }
        return;
      }
      let targets: ReturnType<typeof captureTargets>;
      const modificationContext = {
        request, response, binding: bindingPrefix, verifyBinding,
        claimHandoffSave: (inline: InlineEdit | undefined, id: string, input: unknown) => {
          const parsed = handoffEditSchema.safeParse(input);
          return path === '/api/segments/edit' && parsed.success && handoff.claimSave(bindingPrefix, inline, id, parsed.data.id);
        },
        acquireCodex: bindingPrefix ? (input: unknown, acquire: () => string) => {
          if (!codexEditSchemas[path]?.safeParse(input).success) return Promise.resolve(acquire());
          if (path === '/api/codex/process') {
            const { scope } = scopedOperationSchema.parse(input);
            if (scope.kind === 'selected') targets = captureTargets(scope);
          }
          return runCodex(() => { checkTable(targets); return acquire(); });
        } : undefined,
      };
      if (path === '/api/edit-session') {
        const tableId = url.searchParams.get('tableId');
        const draftId = url.searchParams.get('draftId');
        let inline;
        if (tableId !== null || draftId !== null) {
          const parsed = z.object({ tableId: z.uuid(), draftId: z.uuid() }).safeParse({ tableId, draftId });
          const table = parsed.success ? tableSessions.get(parsed.data.tableId) : undefined;
          if (!parsed.success || !bindingPrefix || table?.binding !== bindingPrefix || !table.sendHandoff) {
            reject(409, '原位文案编辑的面板连接已失效，请关闭重开。'); return;
          }
          inline = parsed.data;
        }
        modification.openSession(modificationContext, () => verifyBinding(threadId => readHeartbeatWorkspace(threadId, bindingPrefix)), inline);
        return;
      }
      if (path === '/api/edit-session/release') {
        modification.releaseSession(modificationContext);
        return;
      }
      if (path === '/api/background-music' || path === '/api/codex/background-music') {
        const codex = path.startsWith('/api/codex/');
        const upload = !codex && request.headers['content-type']?.split(';')[0]?.trim() === 'application/octet-stream';
        await modification.handle(modificationContext, codex ? 'codex' : 'user', async (token, input) => {
          try {
            if (upload) {
              const expected = url.searchParams.get('expected');
              const name = url.searchParams.get('name');
              if (expected === null || !name) throw new Error('请提供当前背景乐身份与文件名');
              const backgroundMusic = await business.setBackgroundMusic(token, expected || null, { name, bytes: request });
              return { data: { backgroundMusic } };
            }
            const { expected, sourcePath } = setBackgroundMusicSchema.parse(input);
            if (!codex && sourcePath !== null) throw new Error('请在面板中选择背景乐文件');
            return { data: { backgroundMusic: await business.setBackgroundMusic(token, expected, sourcePath) } };
          } catch (error) { return { status: 400, error: (error as Error).message }; }
        }, upload ? 'application/octet-stream' : 'application/json');
        return;
      }
      if (Object.hasOwn(codexEditSchemas, path) || path === '/api/project-style' || path === '/api/style/import' || path === '/api/page/import' || (path === '/api/export-settings' && request.method !== 'GET') || path === '/api/material/rename' || path === '/api/material/import' || path === '/api/video/import' || path === '/api/segments/add' || path === '/api/segments/edit' || path === '/api/segments/modify') {
        const codex = path.startsWith('/api/codex/');
        await modification.handle(modificationContext, codex ? 'codex' : 'user', async (token, input) => {
          if (path === '/api/codex/project-style' || path === '/api/project-style') {
            const parsed = setProjectStyleSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '请提供当前 expected 与目标 styleId，空值用 null 表示' };
            try { return { data: { projectStyle: await business.setProjectStyle(token, parsed.data) } }; }
            catch (error) { return { status: 409, error: (error as Error).message }; }
          } else if (path === '/api/codex/import-style' || path === '/api/style/import') {
            const parsed = importPageSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '请提供风格源目录绝对路径' };
            try { return { data: { style: await business.importStyle(token, parsed.data.sourceDirectory, options.workspaceDirectory ?? dirname(options.projectDirectory)) } }; }
            catch (error) { return { status: 400, error: (error as Error).message }; }
          } else if (path === '/api/codex/import-page' || path === '/api/page/import') {
            const parsed = importPageSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '请提供页面源目录绝对路径' };
            try { return { data: { page: await business.importPage(token, parsed.data.sourceDirectory, options.workspaceDirectory ?? dirname(options.projectDirectory)) } }; }
            catch (error) { return { status: 400, error: (error as Error).message }; }
          } else if (path === '/api/export-settings' || path === '/api/codex/export-settings') {
            try {
              const settings = await business.setExportSettings(token, input as import('../shared/contracts.js').UpdateExportSettings);
              return { data: { settings } };
            } catch (error) { return { status: 400, error: (error as Error).message }; }
          } else if (path === '/api/material/rename' || path === '/api/codex/rename-material') {
            const parsed = renameMaterialSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '请提供素材身份、原名称及 1 至 255 个字符的新名称' };
            try { return { data: { asset: await business.renameMaterial(token, parsed.data) } }; }
            catch (error) { return { status: 409, error: (error as Error).message }; }
          } else if (path === '/api/material/import' || path === '/api/codex/import-material' || path === '/api/video/import' || path === '/api/codex/import-video') {
            const material = path.includes('material');
            const parsed = (material ? importMaterialSchema : importVideoSchema).safeParse(input);
            if (!parsed.success) return { status: 400, error: material ? '请提供素材路径和有效的派生来源' : '请提供用户明确指定的视频路径' };
            try {
              const asset = await (material ? business.importMaterial(token, parsed.data) : business.importVideo(token, parsed.data));
              return { data: { asset } };
            } catch (error) { return { status: 400, error: (error as Error).message }; }
          } else if (path === '/api/codex/process') {
            const parsed = scopedOperationSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '请提供明确范围、查询快照和有效操作。' };
            try {
              checkTable(targets);
              return { data: await business.processScope(token, parsed.data, tableOwner, targets?.ids) };
            } catch (error) { return { status: 409, error: (error as Error).message }; }
          } else if (codex || path === '/api/segments/modify') {
            const parsed = batchSchema.safeParse(input);
            if (!parsed.success) return { status: 400, error: '批量修改格式无效；修改和删除必须提供查询时的目标快照。' };
            return { data: await business.modifyBatch(token, parsed.data) };
          } else {
            if (path.endsWith('/add')) {
              const parsed = addSegmentSchema.safeParse(input);
              if (!parsed.success) return { status: 400, error: '请提供文案，不允许提交其他字段。' };
              business.addSegment(parsed.data.text, token);
            } else if (request.headers['x-edit-handoff']) {
              const { id, text, baseHash } = handoffEditSchema.parse(input);
              const current = business.getSnapshot().segments.find(segment => segment.id === id);
              if (!current) return { status: 409, error: '口播片段已删除，草稿仍保留，请复制后放弃。' };
              if (createHash('sha256').update(current.text).digest('hex') !== baseHash) return { status: 409, error: '文案已被其他操作修改，草稿仍保留，请复制后放弃。' };
              business.editSegment(id, text, token);
            } else {
              const parsed = editSegmentSchema.safeParse(input);
              if (!parsed.success) return { status: 400, error: '请提供有效的片段身份及文案，不允许修改其他状态。' };
              business.editSegment(parsed.data.id, parsed.data.text, token);
            }
            return {};
          }
        });
        return;
      }
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET'); reject(405, '此接口仅提供查询。'); return;
      }
      const exportFile = /^\/api\/exports\/([a-f0-9-]{36})\/(file|preview)$/.exec(path);
      const speechAudio = /^\/api\/speech\/audio\/([a-f0-9-]{36})$/.exec(path);
      const media = /^\/api\/media\/([a-f0-9-]{36})\/(preview|thumbnail|original)$/.exec(path);
      if (media || speechAudio || exportFile) {
        let descriptor: number | undefined;
        try {
          const image = media && business.getSnapshot().assets.find(asset => asset.id === media[1] && asset.kind === 'image');
          if (media?.[2] === 'original' && !image) throw new Error('仅图片提供原件查看');
          const kind = exportFile ? exportFile[2] === 'preview' ? 'preview' : 'export' : speechAudio ? 'audio' : media![2] as 'preview' | 'thumbnail';
          descriptor = openSync(exportFile ? business.getExportFile(exportFile[1]!, exportFile[2] as 'file' | 'preview') : speechAudio ? business.getSpeechAudio(speechAudio[1]!) : business.getMedia(media![1]!, media![2] === 'original' ? 'source' : kind as 'preview' | 'thumbnail'), constants.O_RDONLY | constants.O_NOFOLLOW);
          const stat = fstatSync(descriptor);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error('媒体文件无效');
          const size = stat.size;
          let start = 0; let end = size - 1;
          const range = request.headers.range;
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match || (!match[1] && !match[2])) { reject(416, '范围无效'); return; }
            start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
            end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
            if (start > end || start >= size) { response.setHeader('Content-Range', `bytes */${size}`); reject(416, '范围无效'); return; }
            response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
          }
          response.writeHead(range ? 206 : 200, { 'Content-Type': image && kind !== 'thumbnail' ? image.mime ?? 'image/png' : kind === 'export' ? 'video/mp4' : kind === 'audio' ? 'audio/mpeg' : kind === 'preview' ? 'video/webm' : 'image/png', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
          const stream = createReadStream('', { fd: descriptor, autoClose: true, start, end });
          descriptor = undefined;
          stream.on('error', () => response.destroy());
          response.on('close', () => stream.destroy());
          stream.pipe(response);
        } catch (error) {
          if (response.headersSent) response.destroy();
          else if (error instanceof ExportFileCleanedError) reject(410, error.message);
          else reject(404, '素材不可读取');
        }
        finally { if (descriptor !== undefined) closeSync(descriptor); }
      } else if (path === '/api/project-style/poster') {
        try {
          const poster = business.getProjectStylePoster(url.searchParams.get('styleId') ?? '');
          if (!poster) { reject(404, '没有可用的风格海报'); return; }
          response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': poster.length });
          response.end(poster);
        } catch { reject(404, '没有可用的风格海报'); }
      } else if (/^\/api\/visual-context\/[a-f0-9-]{36}$/.test(path)) {
        try { json(await business.getVisualContext(path.split('/').at(-1)!)); } catch (error) { reject(400, (error as Error).message); }
      } else if (path === '/api/visual-previews') {
        json(business.getVisualPreviews());
      } else if (path === '/api/exports') {
        try { json(business.getExportTasks()); } catch { reject(500, '读取导出任务失败'); }
      } else if (path === '/api/export-settings') {
        try { json(await business.getExportStatus()); } catch { reject(500, '读取导出设置失败'); }
      } else if (path === '/api/speech') {
        try { json(business.getSpeechStatus()); } catch { reject(500, '读取配音状态失败'); }
      } else if (path === '/api/status') {
        try {
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify(status()));
        } catch {
          reject(500, '读取项目状态失败。');
        }
      } else if (path.startsWith('/api/')) {
        reject(404, '接口不存在。');
      } else if (vite) {
        vite.middlewares(request, response);
      } else {
        const generation = /^\/panel-release\/([a-f0-9]{64})(\/.*)$/.exec(path);
        const release = generation ? releases.get(generation[1]!) : undefined;
        const selectedFiles = generation ? release?.files : files;
        const filePath = generation ? generation[2]! : path === '/' ? '/index.html' : path;
        const raw = selectedFiles?.get(filePath);
        const file = raw && /\.(html|js|css)$/.test(filePath) ? panelDocument(raw, release?.identity ?? activePanelIdentity) : raw;
        if (!file) { reject(404, '文件不存在。'); return; }
        const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
        response.writeHead(200, { 'Content-Type': `${types[extname(path === '/' ? 'index.html' : path)] ?? 'application/octet-stream'}; charset=utf-8` });
        response.end(file);
      }
    };
    const server = listeningServer = createServer((request, response) => {
      const pending = handleRequest(request, response);
      requests.add(pending);
      void pending.catch(error => { console.error('服务请求失败', error); response.destroy(); }).finally(() => requests.delete(pending));
    });
    if (options.dev) {
      const { createServer: createViteServer } = await import('vite');
      vite = await createViteServer({ server: { middlewareMode: true, ws: { server } }, appType: 'spa' });
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, '127.0.0.1', () => {
        server.off('error', reject); resolve();
      });
    });
    const port = (server.address() as import('node:net').AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    if (workspace) {
      const project = business.getSnapshot().project;
      const record = JSON.stringify({ workspace, projectDirectory: project.directory, projectId: project.id, instanceId, url });
      const temporary = join(project.directory, `service-${instanceId}.json`);
      writeFileSync(temporary, record, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, join(project.directory, 'service.json'));
    }
    return { url, close: closeService, requestStop };

  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new ServiceCleanupError([error, cleanup], false, options.projectDirectory, '服务启动失败'); }
    // openBusiness 本身若无法确认释放，不因外层清理成功而抹掉该状态。
    const released = (error as { resourcesReleased?: boolean })?.resourcesReleased !== false;
    throw new ServiceCleanupError([error], released, options.projectDirectory, '服务启动失败');
  }
}
