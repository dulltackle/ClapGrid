import { Button } from '@/components/ui/index.js';
import { DetailPanel } from './detail-panel.js';
import type { Check, ReviewedSpeech } from './review-state.js';

type Closing = { onClose: () => void; restoreFocus: () => void };

export function AudioHistoryPanel({ segmentId, order, speech, check, onClose, restoreFocus, retry, retryReason }: Closing & {
  segmentId: string; order?: number; speech: ReviewedSpeech | undefined; check?: Check; retry: (trigger: HTMLElement) => void; retryReason?: string;
}) {
  const tasks = speech?.tasks.filter(task => task.segmentId === segmentId).reverse() ?? [];
  const audio = speech?.audio.filter(audio => audio.segmentId === segmentId).reverse() ?? [];
  const canRetry = tasks[0]?.state === 'failed' || tasks[0]?.state === 'unknown';
  return <DetailPanel label="保留音频" title="配音详情与保留音频" description={`${order ? `片段 ${order} · ` : ''}任务和音频均按时间从新到旧排列。`} onClose={onClose} restoreFocus={restoreFocus} restoreWithinLayer
    footer={canRetry && <>
      {retryReason && <span id="retry-reason" className="mr-auto min-w-0 flex-1 max-h-[20dvh] overflow-y-auto text-xs text-muted-foreground">{retryReason}</span>}
      <Button disabled={!!retryReason} title={retryReason} aria-describedby={retryReason ? 'retry-reason' : undefined} onClick={event => retry(event.currentTarget)}>重试配音</Button>
    </>}>
    <div className="space-y-4">
      {check && <p role="status">配音{check}</p>}
      {!!tasks.length && <section aria-label="配音任务记录" className="space-y-1">
        <h3 className="mt-0 mb-2 text-sm font-semibold">配音任务记录</h3>
        {tasks.map(task => {
          const label = { accepted: '已受理', running: '生成中', succeeded: '生成成功', failed: '生成失败', unknown: '结果未知，可能已计费' }[task.state];
          return <div key={task.id} className={`rounded-md px-3 py-2 ${task.state === 'failed' ? 'bg-error-surface text-destructive'
            : task.state === 'unknown' ? 'bg-warning-surface text-warning' : task.state === 'succeeded' ? 'bg-ok-surface text-ok' : 'bg-muted text-running'}`}>
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <span className="font-medium">{label}</span>
              <time className="text-xs tabular-nums text-muted-foreground" dateTime={task.createdAt}>{new Date(task.createdAt).toLocaleString('zh-CN')}</time>
            </div>
            {task.message && task.message !== label && <p className="mt-1 mb-0 text-foreground">{task.message}</p>}
          </div>;
        })}
      </section>}
      {!audio.length ? !check && <p className="m-0 rounded-md bg-muted py-6 text-center text-muted-foreground">暂无保留音频</p> : <section>
        <h3 className="mt-0 mb-2 text-sm font-semibold">保留音频</h3>
        <ul className="m-0 list-none space-y-3 p-0">{audio.map(audio => <li className="flex flex-col gap-2 rounded-lg border border-solid border-input p-3" key={audio.taskId}>
          <p className="m-0 flex flex-wrap items-center justify-between gap-x-2">
            <span className={audio.valid ? 'font-medium text-ok' : 'font-medium text-warning'}>{audio.check ?? (audio.valid ? '有效配音' : '配音待更新')}</span>
            <time className="text-xs tabular-nums text-muted-foreground" dateTime={audio.createdAt}>{new Date(audio.createdAt).toLocaleString('zh-CN')}</time>
          </p>
          <p className="m-0 max-h-[24dvh] overflow-auto whitespace-pre-wrap text-base">{audio.input.text}</p>
          <audio className="block w-full" controls preload="none" src={audio.url} aria-label={`试听 ${audio.input.text}`} />
        </li>)}</ul>
      </section>}
    </div>
  </DetailPanel>;
}
