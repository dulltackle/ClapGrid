import { previewIdentity, previewInput as reviewInput } from '../shared/review-input.js';
import { exportFileCleanedMessage, segmentMaterials, segmentVideos } from '../shared/contracts.js';
import type { ProjectAccess } from './project-access.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ContactSheetRequest, ExportTask, ExportTasksStatus, ExportStatus, Segment, Snapshot, SpeechStatus, SpeechTimestamp, Voice } from '../shared/contracts.js';
import { validateImage, validateVideo } from './video-media.js';
import { ExportFileCleanedError, exportFiles, latestSuccessfulPreviews } from './export-files.js';
import { collectRenderedLayers, defaultSubtitleHash, discardRenderedLayers } from './page-render-cache.js';
import { blackIntervalWarnings, exportLoudnessWarning, isSilentExportAudio } from './export-checks.js';
import { createContactSheet } from './contact-sheet.js';
import { assembleExport, prepareExportAudio, renderExportSegment, renderExportPreview, type RenderSegment } from './export-render.js';
import { backgroundMusicPath, decodeBackgroundMusic } from './background-music.js';
import { durationsMatch, segmentTiming } from './speech.js';

type ExportInputs = {
  snapshot: () => Snapshot;
  settings: (signal?: AbortSignal) => Promise<ExportStatus>;
  access: ProjectAccess;
  speech: () => SpeechStatus;
  previewSpeech: (segments: Segment[]) => { voice: Voice; bySegment: ReadonlyMap<string, { hasRecording: boolean; taskId?: string }> };
  video: (id: string) => string;
  audio: (id: string) => { path: string; timestamps?: SpeechTimestamp[] };
  verify: () => void;
};

/** 一次任务覆盖完整项目；任务生命周期独立于发起连接。 */
export function exportTasks(db: DatabaseSync, inputs: ExportInputs) {
  db.exec('CREATE TABLE IF NOT EXISTS export_tasks (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const tasks = (): ExportTask[] => db.prepare('SELECT value FROM export_tasks ORDER BY rowid').all().map(row => JSON.parse(String(row.value)));
  const findTask = (id: string): ExportTask | undefined => {
    const row = db.prepare('SELECT value FROM export_tasks WHERE id = ?').get(id);
    return row && JSON.parse(String(row.value));
  };
  const save = (task: ExportTask) => { inputs.verify(); db.prepare('INSERT INTO export_tasks VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(task.id, JSON.stringify(task)); };
  const project = inputs.snapshot();
  const files = exportFiles({ directory: project.project.directory, mediaDirectory: project.storage.mediaDirectory }, inputs.verify);
  let active: ExportTask | undefined;
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let closed = false;
  // 由独立服务所有权保证此处没有前一服务仍在运行；不自动重试中断任务。
  const recovery = tasks().filter(task =>
    !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.state) ||
    (task.state === 'succeeded' && task.renderedCaches && !task.finishedAt));
  if (recovery.length) {
    const release = inputs.access.beginTask('export');
    running = (async () => {
      for (const task of recovery) {
        active = task;
        if (task.state === 'succeeded') { await finishArtifacts(task); continue; }
        task.state = 'cleaning'; task.message = '正在清理中断导出'; save(task);
        await files.recover(task);
        discardRenderedLayers(project.project.directory, task.id);
        task.state = 'interrupted'; task.message = '导出已中断，本次文件已清理；不会自动重试，请重新导出'; save(task);
      }
      active = undefined; release();
    })().catch(error => { if (active) { active.message = `清理失败，项目仍锁定：${(error as Error).message}`; } });
  }
  const previewInput = (segmentId: string) => reviewInput(inputs.snapshot(), segmentId, inputs.speech());
  function previewListInputs() {
    const snapshot = inputs.snapshot();
    const segments = new Map(snapshot.segments.map(segment => [segment.id, segment]));
    const { voice, bySegment } = inputs.previewSpeech(snapshot.segments);
    return (id: string) => previewIdentity(snapshot, segments.get(id), voice, bySegment.get(id)?.taskId);
  }
  function productionInputs(snapshot: Snapshot, previewSegmentId?: string) {
    if (previewSegmentId === undefined) {
      const speech = inputs.speech();
      return { segments: snapshot.segments, speechFor(segmentId: string) {
        const recordings = speech.audio.filter(audio => audio.segmentId === segmentId);
        return { hasRecording: recordings.length > 0, taskId: recordings.filter(audio => audio.valid).at(-1)?.taskId };
      } };
    }
    const segment = snapshot.segments.find(segment => segment.id === previewSegmentId);
    if (!segment) throw new Error('口播片段不存在');
    const segments = [segment];
    const { voice, bySegment } = inputs.previewSpeech(segments);
    const selection = bySegment.get(segment.id)!;
    const preview: ExportTask['preview'] = {
      segmentId: segment.id, storage: 'previews', input: previewIdentity(snapshot, segment, voice, selection.taskId),
      ...(segment.subtitle.mode === 'default' && { defaultSubtitleHash: defaultSubtitleHash() }),
    };
    return { segments, preview, speechFor: () => selection };
  }
  function matchesPreview(preview: NonNullable<ExportTask['preview']>, input: string) {
    return preview.input === input && (preview.defaultSubtitleHash === undefined || preview.defaultSubtitleHash === defaultSubtitleHash());
  }
  const getLatestPreviews = () => latestSuccessfulPreviews(tasks());
  function previewCleaned(task: ExportTask, latest = getLatestPreviews) {
    return task.preview && files.previewMissing(task) && latest().get(task.preview.segmentId) !== task.id;
  }
  function assertPreviewRetained(task: ExportTask) {
    if (previewCleaned(task)) throw new ExportFileCleanedError();
  }
  async function finishArtifacts(task: ExportTask) {
    const errors: string[] = [];
    let history: ExportTask[] = [];
    try {
      history = tasks().filter(task => task.state === 'succeeded');
      const remaining = new Set(inputs.snapshot().segments.map(segment => segment.id));
      const keep = new Set<string>();
      for (const previous of history.slice().reverse()) {
        const segmentIds = previous.preview ? [previous.preview.segmentId] : previous.segmentBoundaries?.map(segment => segment.segmentId) ?? [];
        for (const id of segmentIds) {
          if (remaining.delete(id)) for (const name of previous.renderedCaches?.[id] ?? []) keep.add(name);
        }
        if (!remaining.size) break;
      }
      inputs.verify();
      collectRenderedLayers(project.project.directory, task.id, keep);
    } catch (error) { errors.push((error as Error).message); }
    if (task.preview && latestSuccessfulPreviews(history).get(task.preview.segmentId) === task.id) {
      for (const previous of history) {
        if (!previous.output || previous.id === task.id || previous.preview?.segmentId !== task.preview.segmentId) continue;
        try { await files.removePreview(previous); }
        catch (error) { errors.push((error as Error).message); }
      }
    }
    if (errors.length) {
      task.warnings.push({ field: 'project', message: `片段产物回收失败：${errors.join('；')}` });
    }
    // 已记录缓存且没有结束时间的成功任务，重开时继续完成回收。
    task.finishedAt = new Date().toISOString();
    save(task);
  }
  const api = {
    getExportTasks(): ExportTasksStatus {
      const all = tasks();
      return { locked: inputs.access.getActivity().task === 'export', tasks: all.filter(task => !task.preview).map(task => task.id === active?.id ? structuredClone(active) : task) };
    },
    getVisualPreviews() {
      inputs.verify();
      const previews = tasks().filter(task => task.preview);
      const latest = latestSuccessfulPreviews(previews);
      let inputFor: ((segmentId: string) => string) | undefined;
      return { locked: inputs.access.getActivity().task === 'export', tasks: previews.map(previous => {
        const task = previous.id === active?.id ? structuredClone(active) : previous;
        if (task.state !== 'succeeded') return { ...task, current: false };
        if (task.output && previewCleaned(task, () => latest)) {
          delete task.output;
          return { ...task, current: false, outputStatus: 'cleaned' as const, outputMessage: exportFileCleanedMessage };
        }
        inputFor ??= previewListInputs();
        return { ...task, current: matchesPreview(task.preview!, inputFor(task.preview!.segmentId)) };
      }) };
    },
    submitPreview(segmentId: string) { return api.submitExport(segmentId); },
    submitExport(previewSegmentId?: string): ExportTask {
      if (closed) throw new Error('服务正在退出');
      if (active) { if (active.preview?.segmentId !== previewSegmentId) throw new Error('已有制作任务进行中'); return structuredClone(active); }
      inputs.access.assertAllowed('export');
      const snapshot = inputs.snapshot();
      const { segments, preview, speechFor } = productionInputs(snapshot, previewSegmentId);
      const task: ExportTask = { id: randomUUID(), createdAt: new Date().toISOString(), state: 'accepted', message: '已受理，尚未完成', completed: 0, total: segments.length,
        issues: [], warnings: [], ...(preview && { preview }) };
      const release = inputs.access.beginTask('export');
      try { save(task); } catch (error) { release(); throw error; }
      active = task;
      controller = new AbortController(); const signal = controller.signal;
      running = (async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        const outputFiles = files.open(task, signal);
        const renderedCaches: [string, string[]][] = [];
        let assembled: Awaited<ReturnType<typeof assembleExport>> | undefined;
        try {
          signal.throwIfAborted();
          task.state = 'validating'; task.message = '正在汇总导出问题'; save(task);
          if (!segments.length) task.issues.push({ field: 'project', message: '空项目不能导出' });
          const workspace = await outputFiles.prepare();
          const render: RenderSegment[] = [];
          const videos = new Map<string, { path: string; duration: number; kind?: 'image' | 'video' }>();
          let copyIndex = 0;
          for (const [index, segment] of segments.entries()) {
            signal.throwIfAborted();
            const location = { segmentId: segment.id, order: segment.order };
            const native = segment.materials !== undefined;
            const plan = segment.composition;
            if (native && (!plan || plan.inputVersion !== segment.visualVersion)) task.issues.push({ ...location, field: 'video', message: '画面编排缺失或待更新，请由 agent 根据本句最新内容编排' });
            if (!native && segmentVideos(segment).length > 1) task.issues.push({ ...location, field: 'video', message: '旧多视频素材尚未编排，不能自动均分' });
            if (previewSegmentId && !plan) task.issues.push({ ...location, field: 'video', message: '片段合成预览需要已保存的画面编排' });
            const references = native ? segmentMaterials(segment).map(assetId => ({ assetId, start: 0 })) : segmentVideos(segment);
            const visualInputs: { path: string; duration: number; start: number; assetId: string; kind?: 'image' | 'video' }[] = [];
            if (!references.length && !plan?.layers.some(layer => layer.kind === 'page')) task.issues.push({ ...location, field: 'video', message: '视频缺失' });
            for (const [visualIndex, reference] of references.entries()) {
              let video: { path: string; duration: number; kind?: 'image' | 'video' } | undefined;
              try {
                video = videos.get(reference.assetId);
                if (!video) {
                  const source = inputs.video(reference.assetId);
                  const path = await outputFiles.copy('video', copyIndex++, source);
                  const asset = snapshot.assets.find(asset => asset.id === reference.assetId);
                  if (!asset) throw new Error('素材记录缺失');
                  if (asset.kind === 'image') await validateImage(path, signal);
                  video = { path, duration: asset.kind === 'image' ? Infinity : await validateVideo(path, signal), kind: asset.kind };
                  videos.set(reference.assetId, video);
                }
                visualInputs.push({ ...video, start: reference.start, assetId: reference.assetId });
                if (plan?.layers.some(layer => layer.kind !== 'page' && layer.assetId === reference.assetId && layer.start >= video!.duration)) task.issues.push({ ...location, field: 'start', message: '编排的视频起点超出真实时长' });
              } catch (error) { task.issues.push({ ...location, field: 'video', message: `素材 ${visualIndex + 1} 不可读或不可解码：${(error as Error).message}` }); }
              if (!Number.isFinite(reference.start) || reference.start < 0 || reference.start >= (video?.duration ?? snapshot.assets.find(asset => asset.id === reference.assetId)?.duration ?? Infinity)) {
                task.issues.push({ ...location, field: 'start', message: '视频起点必须大于等于零且严格小于视频时长' });
              }
            }
            const { taskId, hasRecording } = speechFor(segment.id);
            if (!taskId) task.issues.push({ ...location, field: 'speech', message: hasRecording ? '配音待更新' : '配音缺失' });
            else {
              try {
                const { path: source, timestamps } = inputs.audio(taskId);
                const copied = await outputFiles.copy('speech', index, source);
                const { duration, speechDuration } = await segmentTiming(copied, segment.pause, signal);
                const { audio, duration: wavDuration } = await prepareExportAudio(copied, workspace, index, signal);
                if (!durationsMatch(wavDuration, speechDuration)) {
                  task.issues.push({ ...location, field: 'speech', message: `配音转码异常：转码后时长 ${wavDuration} 秒与原配音时长 ${speechDuration} 秒相差超过 1 毫秒` });
                } else if (!previewSegmentId && await isSilentExportAudio(audio, signal)) {
                  task.issues.push({ ...location, field: 'speech', message: '配音为静音，请重新生成' });
                }
                if (visualInputs.length === references.length && (visualInputs.length || plan?.layers.some(layer => layer.kind === 'page'))) {
                  if (plan && !durationsMatch(plan.duration, duration)) task.issues.push({ ...location, field: 'video', message: `编排时长 ${plan.duration} 秒与片段时长 ${duration} 秒不一致，请更新编排` });
                  render.push({ segment, videos: visualInputs, plan, projectDirectory: snapshot.project.directory, assetMimes: Object.fromEntries(snapshot.assets.map(asset => [asset.id, asset.mime ?? (asset.kind === 'image' ? 'image/png' : 'video/mp4')])), audio, duration: Number(duration.toFixed(6)), speechDuration, timestamps });
                  if (visualInputs.some(video => video.duration - video.start < (plan ? Math.max(0, ...plan.layers.filter(layer => layer.kind !== 'page' && layer.assetId === video.assetId).map(layer => layer.to - layer.from + (layer.kind === 'page' ? 0 : layer.start))) : duration))) task.warnings.push({ ...location, field: 'video', message: '视频剩余时长不足，末帧将冻结补足片段时长' });
                }
              } catch (error) { task.issues.push({ ...location, field: 'speech', message: `配音不可读或不可解码：${(error as Error).message}` }); }
            }
          }
          signal.throwIfAborted();
          let backgroundMusic: string | undefined;
          if (!previewSegmentId && snapshot.backgroundMusic) {
            const { id, name } = snapshot.backgroundMusic;
            const duration = render.reduce((total, segment) => total + segment.duration, 0);
            const output = duration > 0 ? { path: join(workspace, 'background-music.pcm'), duration } : undefined;
            try {
              await decodeBackgroundMusic(backgroundMusicPath(snapshot.storage.mediaDirectory, id), signal, output);
              backgroundMusic = output?.path;
            } catch (error) {
              signal.throwIfAborted();
              task.issues.push({ field: 'settings', message: `${name}：${(error as Error).message}` });
            }
          }
          const settings = await inputs.settings(signal);
          task.issues.push(...settings.issues.map(message => ({ field: 'settings' as const, message })));
          signal.throwIfAborted();
          if (task.issues.length) throw new Error('导出校验失败，请修正全部问题后重试');
          task.state = 'rendering';
          for (const [index, input] of render.entries()) {
            signal.throwIfAborted();
            task.segmentId = input.segment.id; task.message = `正在渲染片段 ${input.segment.order}（${index + 1}/${render.length}）`; save(task);
            const caches = await renderExportSegment(input, snapshot.exportSettings, workspace, index, task.id, signal);
            renderedCaches.push([input.segment.id, caches]);
            task.completed++; save(task);
          }
          delete task.segmentId; task.message = previewSegmentId ? '正在拼接并验证片段合成预览' : backgroundMusic ? '正在混入背景乐并标准化响度' : '正在拼接成片并标准化响度'; save(task);
          const result = await assembleExport(render, snapshot.exportSettings, workspace, signal, previewSegmentId ? undefined : {
            backgroundMusic,
            onVerifying: () => { task.message = '正在检查成片响度与黑场'; save(task); },
          });
          task.message = '正在生成播放预览'; save(task);
          const preview = await renderExportPreview(workspace, signal);
          await outputFiles.publish(result.path, preview);
          assembled = result;
        } catch (error) {
          task.message = signal.aborted ? '导出已取消' : (error as Error).message;
          if (task.segmentId) task.issues.push({ segmentId: task.segmentId, order: segments.find(segment => segment.id === task.segmentId)?.order, field: 'video', message: task.message });
        }
        const resultMessage = task.message;
        task.state = 'cleaning'; task.message = '正在停止任务并清理本次临时文件'; save(task);
        await outputFiles.finish(output => {
          if (signal.aborted) { task.state = closed ? 'interrupted' : 'cancelled'; task.message = closed ? '导出已中断，本次文件已清理；不会自动重试' : '导出已取消，本次文件已清理'; }
          else if (output) {
            task.state = 'succeeded'; task.message = task.preview ? '合成成功' : '导出成功';
            task.output = output;
            task.segmentBoundaries = assembled?.segmentBoundaries;
            task.renderedCaches = Object.fromEntries(renderedCaches);
            if (assembled?.technicalChecks) {
              task.technicalChecks = assembled.technicalChecks;
              const warning = exportLoudnessWarning(task.technicalChecks.loudnessAfter);
              if (warning) task.warnings.push(warning);
              task.warnings.push(...blackIntervalWarnings(task.technicalChecks.blackIntervals, assembled.segmentBoundaries));
            }
          } else { task.state = 'failed'; task.message = resultMessage; }
          if (!output) discardRenderedLayers(project.project.directory, task.id);
          save(task);
        });
        try {
          if (task.output) await finishArtifacts(task);
        } finally {
          active = undefined; controller = undefined; release();
        }
      })().catch(error => {
        // 清理或终态持久化失败时保留锁，不把仍存在的半成品说成已清理。
        if (active === task) {
          task.state = 'cleaning'; task.message = `清理或保存失败，项目仍锁定：${(error as Error).message}`;
        }
      });
      return structuredClone(task);
    },
    getExportFile(id: string, kind: 'file' | 'preview' = 'file') {
      const task = findTask(id);
      if (task?.state !== 'succeeded') throw new Error('成片不存在或导出未成功');
      if (task.preview) { inputs.verify(); assertPreviewRetained(task); }
      return files.read(task, kind);
    },
    async contactSheet({ taskId, sampling }: ContactSheetRequest, signal: AbortSignal) {
      inputs.verify();
      const task = findTask(taskId);
      if (!task) throw new Error('导出任务不存在');
      if (task.state !== 'succeeded') throw new Error('导出任务未成功，无法抽帧');
      const checkCurrent = () => {
        inputs.verify();
        assertPreviewRetained(task);
        if (task.preview && !matchesPreview(task.preview, previewInput(task.preview.segmentId))) throw new Error('片段合成预览已过期，请重新制作预览后再抽帧');
      };
      checkCurrent();
      let source: string;
      try { source = files.read(task, 'file'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('导出产物文件已不存在');
        throw error;
      }
      try { return await createContactSheet({ projectDirectory: project.project.directory, task, source, sampling, signal, checkCurrent }); }
      catch (error) {
        if (!signal.aborted) { inputs.verify(); assertPreviewRetained(task); }
        throw error;
      }
    },
    cancelExport(id: string): ExportTask {
      const task = active?.id === id ? active : tasks().find(task => task.id === id);
      if (!task) throw new Error('导出任务不存在');
      if (active?.id === id && task.state !== 'succeeded') { task.state = 'cleaning'; task.message = '正在停止任务并清理本次文件'; save(task); controller?.abort(); }
      return structuredClone(task);
    },
    async close() { closed = true; controller?.abort(); await running; },
  };
  return api;
}
