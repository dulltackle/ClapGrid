import type { Check, ReviewedPreview } from './review-state.js';
import { CheckCircledIcon, ExclamationTriangleIcon, ListBulletIcon, ReloadIcon } from '@radix-ui/react-icons';
import { Button } from '@/components/ui/index.js';
import { panelServiceUrl } from './service-url.js';
import { useState } from 'react';
import { panelClient, cancelExport } from '../shared/client.js';
import type { ExportTask, ExportTasksStatus, Segment, SpeechStatus, SpeechTask } from '../shared/contracts.js';

export function useExportTasks(refresh: () => Promise<ExportTasksStatus>, refreshStatus: () => void, accept: (task: ExportTask) => void) {
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState('');
  const run = async (taskId?: string) => {
    setBusy(true); setOperationError('');
    try {
      const task = taskId ? await cancelExport(panelServiceUrl(), taskId) : await panelClient(panelServiceUrl()).submitExport();
      accept(task);
      await refresh();
      refreshStatus();
    } catch (error) { setOperationError(`${(error as Error).message}；请查询任务确认是否已受理，不会自动重发。`); }
    finally { setBusy(false); }
  };
  return { busy, operationError, run };
}

type Progress = { label: string; task?: ExportTask; batch?: boolean; warning?: boolean };

export const isTaskInProgress = (task: ExportTask) => ['accepted', 'validating', 'rendering', 'cleaning'].includes(task.state);

function speechProgress(speech: SpeechStatus, segments: Segment[]): Progress | undefined {
  const pending = speech.tasks.filter(task => task.state === 'accepted' || task.state === 'running');
  const current = pending[0];
  if (!current) return;
  // 重复提交只引用已有任务。沿受理任务的身份找到创建它的原批次。
  const batch = speech.operations.find(operation => operation.results.some(item => item.outcome === 'accepted' && item.taskId === current.id));
  if (batch) {
    const { completed, pending, failed, interrupted } = batch.summary;
    const label = [`批量配音中，已处理 ${completed}/${completed + pending}`, failed && `${failed} 项失败`, interrupted && `${interrupted} 项中断`].filter(Boolean).join('，');
    return { label, batch: true, warning: !!(failed || interrupted) };
  }
  const order = segments.find(segment => segment.id === current.segmentId)?.order;
  if (pending.length === 1 && order) return { label: `片段 ${order} 配音中` };
}

type TaskReports = { submitted?: SpeechTask | ExportTask; speech?: SpeechStatus; exports?: ExportTasksStatus; previews?: ExportTasksStatus };

export function taskProgress({ submitted, speech, exports, previews }: TaskReports, segments: Segment[], locked: boolean): Progress | undefined {
  const rendering = exports?.locked || previews?.locked;
  const unknown = { label: '制作任务进行中' };
  if (submitted) {
    if (!('requestId' in submitted)) return exportProgress(submitted);
    const order = segments.find(segment => segment.id === submitted.segmentId)?.order;
    return order ? { label: `片段 ${order} 配音中` } : unknown;
  }
  if (!locked && !speech?.locked && !rendering) return;
  if (speech?.locked) return rendering ? unknown : speechProgress(speech, segments) ?? unknown;
  if (!rendering) return unknown;
  // 两个接口共用导出锁，只有活动明细能区分全片和片段预览。
  const active = [exports, previews].flatMap(report => report?.locked ? report.tasks.filter(task =>
    isTaskInProgress(task) || (task.state === 'succeeded' && task.renderedCaches && !task.finishedAt)) : []);
  const task = active[0];
  return task && active.length === 1 ? exportProgress(task) : unknown;
}

function exportProgress(task: ExportTask): Progress {
  const name = task.preview ? '片段合成预览' : '全片导出';
  if (task.state === 'cleaning') return { label: name + '正在清理' };
  if (task.state === 'succeeded') return { label: name + '正在收尾' };
  if (task.total > 0 && task.completed === task.total) return { label: name + '正在收尾', task };
  const count = task.total > 0 ? `，已渲染 ${task.completed}/${task.total}` : '';
  return { label: name + '中' + count, task };
}

export const isTaskProblem = (task: ExportTask) => task.state === 'failed' || task.state === 'interrupted';

export function latestPreviewTask(previews: ExportTask[], segmentId: string) {
  return previews.filter(task => task.preview?.segmentId === segmentId && task.state !== 'cancelled').at(-1);
}

function formatLoudnessValue(value: number) { return value.toFixed(1).replace('-', '−'); }

export function TaskDetails({ description, speechCheck, previewCheck, progress, speechProblems, exportProblems, exportTasks, visualPreviews, segments, cancel, cancelBusy, errors, retry, retryReason }: {
  description?: string;
  speechCheck?: Check;
  previewCheck?: Check;
  progress?: Progress;
  speechProblems: { task: SpeechTask; segment: Segment }[];
  exportProblems: ExportTask[];
  exportTasks: ExportTask[];
  visualPreviews: ReviewedPreview[];
  segments: Segment[];
  cancel: (id: string) => void;
  cancelBusy: boolean;
  errors: string[];
  retry: (id: string, trigger: HTMLElement) => void;
  retryReason: (segment: Segment) => string;
}) {
  const task = progress?.task;
  const completed = exportTasks.filter(task => task.state === 'succeeded' && task.output).reverse();
  const completedPreviews = visualPreviews.filter(task => task.state === 'succeeded' && (task.output || task.outputStatus === 'cleaned')).reverse();
  if (!speechCheck && !previewCheck && !errors.length && !progress && !speechProblems.length && !exportProblems.length && !completed.length && !completedPreviews.length) return (
    <div className="flex flex-col items-center gap-2 rounded-lg bg-muted px-3 py-6 text-muted-foreground">
      <ListBulletIcon aria-hidden className="size-6" />
      <p className="text-base font-medium text-foreground">暂无任务记录</p>
      <p className="text-center text-xs">这里会显示制作进度、待处理的问题和已完成的成片与片段合成。</p>
    </div>
  );
  return <>
    {speechCheck && <p role="status">配音{speechCheck}</p>}
    {previewCheck && <p role="status">片段合成预览{previewCheck}</p>}
    {progress && <section aria-label="进行中" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">进行中</h3>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-row-selected px-3 py-2 tabular-nums">
        <span role="status" className="flex items-center gap-2 text-running"><ReloadIcon aria-hidden className="shrink-0 motion-safe:animate-spin" />{progress.label}</span>
        {task && <Button variant="outline" size="sm" disabled={cancelBusy} onClick={() => cancel(task.id)}>{task.preview ? '取消合成' : '取消导出'}</Button>}
      </div>
    </section>}
    {(errors.length > 0 || speechProblems.length > 0 || exportProblems.length > 0) && <section aria-label="待处理问题" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">待处理问题</h3>
      {errors.map(message => <p key={message} role="alert" className="m-0 text-destructive">{message}</p>)}
      {speechProblems.map(({ task, segment }) => {
        const reason = retryReason(segment);
        return <article key={task.id} className="flex flex-col items-start gap-1.5 rounded-md border border-solid border-destructive/20 bg-error-surface p-3 [&_h4]:text-destructive">
          <h4 className="m-0 text-sm font-medium">片段 {segment.order} · {task.state === 'unknown' ? '配音结果未知，可能已计费' : '配音失败'}</h4>
          <p className="m-0">{task.message}</p>
          <Button variant="outline" size="sm" disabled={!!reason} title={reason} aria-describedby={description} onClick={event => retry(segment.id, event.currentTarget)}>重试配音</Button>
        </article>;
      })}
      {exportProblems.slice().reverse().map(task => {
        const order = task.preview && segments.find(segment => segment.id === task.preview?.segmentId)?.order;
        const label = task.preview ? `片段 ${order} 合成` : '导出';
        return <article key={task.id} className="flex flex-col items-start gap-1.5 rounded-md border border-solid border-destructive/20 bg-error-surface p-3 [&_h4]:text-destructive">
          <h4 className="m-0 text-sm font-medium">{label}{task.state === 'failed' ? '失败' : '已中断'}</h4>
          <p className="m-0">{task.preview ? task.message.replaceAll('导出', '合成') : task.message}</p>
          {task.issues.length > 0 && <ul aria-label={task.preview ? '合成错误' : '导出错误'} className="m-0 list-disc pl-5 text-destructive">
            {task.issues.map((issue, index) => <li key={index}>{issue.order ? `片段 ${issue.order}` : issue.field === 'settings' ? '导出设置' : '项目'}：{issue.message}</li>)}
          </ul>}
        </article>;
      })}
    </section>}
    {completed.length > 0 && <section aria-label="已完成成片" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">已完成成片</h3>
      {completed.map(task => <details key={task.id} className="rounded-lg border border-input px-3 py-2 [&_p]:my-2">
        <summary className="cursor-pointer rounded py-1 font-medium text-ok hover:underline">导出成功 · {new Date(task.createdAt).toLocaleString('zh-CN')}</summary>
        {task.technicalChecks?.loudnessAfter && <p>成片响度 {formatLoudnessValue(task.technicalChecks.loudnessAfter.integratedLufs)} LUFS · 真峰值 {formatLoudnessValue(task.technicalChecks.loudnessAfter.truePeakDbtp)} dBTP</p>}
        {task.warnings.length > 0 && <ul aria-label="导出警告" className="my-2 list-disc pl-5 text-muted-foreground">{task.warnings.map((issue, index) => <li key={index}>{issue.order === undefined ? '全片' : `片段 ${issue.order}`}：{issue.message}</li>)}</ul>}
        {task.output && <p><a className="text-primary underline underline-offset-2" href={task.output.previewUrl ?? task.output.url} target="_blank" rel="noreferrer">打开成片</a> · <a className="text-primary underline underline-offset-2" href={task.output.url} download>下载 MP4 原片</a><small className="text-xs text-muted-foreground">（浏览器播放使用兼容预览）</small></p>}
      </details>)}
    </section>}
    {completedPreviews.length > 0 && <section aria-label="已完成片段合成" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">已完成片段合成</h3>
      {completedPreviews.map(task => {
        const order = segments.find(segment => segment.id === task.preview?.segmentId)?.order ?? task.segmentBoundaries?.[0]?.order;
        const ready = task.current && !!task.output;
        const Icon = ready ? CheckCircledIcon : ExclamationTriangleIcon;
        const note = task.outputMessage;
        return <article key={task.id} className="space-y-1 rounded-lg border border-input px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <h4 className={`flex items-center gap-1.5 text-sm font-medium ${ready ? 'text-ok' : 'text-warning'}`}>
              <Icon aria-hidden />{order === undefined ? '片段' : `片段 ${order} `}合成 · {task.check ?? (ready ? '已就绪' : '待更新')}
            </h4>
            <time className="text-xs tabular-nums text-muted-foreground" dateTime={task.createdAt}>{new Date(task.createdAt).toLocaleString('zh-CN')}</time>
          </div>
          {note && <p className="text-muted-foreground">{note}</p>}
          {task.warnings.length > 0 && <ul aria-label="合成警告" className="m-0 list-disc pl-5 text-muted-foreground">
            {task.warnings.map((warning, index) => <li key={index}>{warning.message}</li>)}
          </ul>}
        </article>;
      })}
    </section>}
  </>;
}
