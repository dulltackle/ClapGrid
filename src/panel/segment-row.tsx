import type { Check, ReviewedPreview } from './review-state.js';
import { DragHandleDots2Icon, ImageIcon, PlusIcon, Cross2Icon, MinusIcon, EnterFullScreenIcon, TriangleRightIcon, Pencil1Icon, ReloadIcon, CrossCircledIcon, ExclamationTriangleIcon, MinusCircledIcon } from '@radix-ui/react-icons';
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { ICellRendererParams, IHeaderParams } from 'ag-grid-community';
import { Button, Popover, PopoverTrigger, PopoverContent } from '@/components/ui/index.js';
import { exportFileCleanedMessage, segmentMaterials } from '../shared/contracts.js';
import type { ExportTask, Segment, ServiceStatus } from '../shared/contracts.js';
import type { SegmentActions } from './segment-actions.js';
import { panelServiceUrl } from './service-url.js';
import type { useSegmentDrag } from './segment-drag.js';
import { MaterialDerivationDetails } from './material-derivation.js';
import { SearchText } from './text-search.js';
import { isTaskInProgress, isTaskProblem, latestPreviewTask } from './export-tasks.js';

type VisualProps = {
  description?: string;
  connected: boolean;
  assets: ServiceStatus['snapshot']['assets']; preview: (assetId: string, trigger: HTMLButtonElement) => void;
  trayId: string | null; toggleTray: (id: string) => void;
  rename: (asset: ServiceStatus['snapshot']['assets'][number], trigger: HTMLElement) => void;
  associate: (id: string, trigger: HTMLElement) => void; unlink: (segment: Segment, index?: number) => void;
};

// AG Grid 异步刷新单元格参数，切行时编辑器必须随草稿同步移动才能接住首个按键。
export const SegmentEditorContext = createContext<{ segmentId: string; editor: ReactNode } | null>(null);

export function SegmentScriptCell({ data, query, activeId, speechLock, api, node, eGridCell }:
  Pick<ICellRendererParams<Segment>, 'data' | 'api' | 'node' | 'eGridCell'> & {
    query: string; activeId: string | null; speechLock: string;
  }) {
  const active = useContext(SegmentEditorContext);
  const editor = active && active.segmentId === data?.id ? active.editor : null;
  const editing = !!editor;
  const editorBody = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const body = editorBody.current;
    if (!editing || !body) return;
    // 自动行高会延后重排；编辑行在绘制前同步位置，避免输入框伸到下一行。
    const syncHeight = () => {
      const cell = getComputedStyle(eGridCell);
      const height = body.offsetHeight + parseFloat(cell.paddingTop) + parseFloat(cell.paddingBottom)
        + parseFloat(cell.borderTopWidth) + parseFloat(cell.borderBottomWidth);
      if (height === node.rowHeight) return;
      node.setRowHeight(height);
      api.onRowHeightChanged();
    };
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(body);
    return () => observer.disconnect();
  }, [editing, api, node, eGridCell]);
  if (!data) return null;
  // 阅读和编辑共用尺寸，切换状态时只改变边框颜色和内容。
  return <div ref={editorBody} data-inline-editor={editing ? '' : undefined}
    data-segment-script={editing ? undefined : ''} title={editing ? undefined : speechLock || '单击编辑口播文案'}
    aria-disabled={!editing && speechLock ? true : undefined} onMouseDown={editing ? undefined : event => event.preventDefault()}
    onFocus={editing ? event => {
      const input = event.target;
      if (!(input instanceof HTMLTextAreaElement) || node.rowIndex == null) return;
      const cell = api.getFocusedCell();
      if (cell?.rowIndex === node.rowIndex && cell.column.getColId() === 'text') return;
      // AG Grid 保留聚焦行，即使它滚出了虚拟行窗口。
      api.setFocusedCell(node.rowIndex, 'text');
      input.focus({ preventScroll: true });
    } : undefined}
    className={`w-full min-w-0 [--speech-height:48px] max-[320px]:[--speech-height:80px]
      min-[400px]:max-[481px]:group-has-[[data-segment-speech][data-extra-line]]/segment:[--speech-height:80px]
      max-[400px]:group-has-[[data-row-entry=speech-listen]]/segment:[--speech-height:80px]
      max-[320px]:group-has-[[data-row-entry=speech-listen]]/segment:[--speech-height:144px]
      ${data.pause ? 'min-h-[calc(var(--speech-height)+20px)] max-[320px]:min-h-[calc(var(--speech-height)+48px)]' : 'min-h-(--speech-height)'}
      rounded-md border border-solid px-[3px] py-[11px] text-base max-[721px]:px-px ${editing
      ? 'flex max-h-[calc(var(--inline-editor-height,100dvh)_-_var(--space-2))] flex-col border-input bg-background focus-within:border-focus focus-within:inset-ring focus-within:inset-ring-focus/15'
      : `border-transparent ${speechLock ? '' : 'cursor-text hover:bg-muted hover:inset-ring hover:inset-ring-input'}`}`}>
    {editor ?? <SearchText text={data.text} query={query} current={data.id === activeId} />}
  </div>;
}

export function SegmentMaterialsCell({ data, assets, preview, associate, rename, unlink, actionsFor, trayId, toggleTray, description, connected }: VisualProps & {
  data?: Segment; actionsFor: (segment: Segment) => SegmentActions;
}) {
  const trayTrigger = useRef<HTMLButtonElement>(null);
  if (!data) return null;
  const actions = actionsFor(data);
  const materials = segmentMaterials(data);
  const expanded = trayId === data.id;
  return <Popover open={expanded} onOpenChange={open => { if (open !== expanded) toggleTray(data.id); }}><div data-segment-support className="flex items-center gap-0.5 pt-2">
    <PopoverTrigger asChild><Button ref={trayTrigger} data-row-entry="materials" variant="ghost" size="sm" className="min-w-8 px-1 text-muted-foreground hover:text-primary max-[721px]:px-0.5 max-[481px]:w-8 aria-expanded:bg-row-selected aria-expanded:text-primary" disabled={!connected} aria-describedby={!connected ? description : undefined} title={connected ? '查看或添加本句画面素材' : '服务连接已断开'} aria-label={`片段 ${data.order} 画面素材（${materials.length}）`}>
      {materials.length ? <span className="flex items-center gap-1.5 max-[721px]:gap-0.5 max-[481px]:gap-px" aria-hidden>
        <span className="flex gap-0.5">{materials.slice(0, 3).map((assetId, index) => <span key={`${index}-${assetId}`} className="relative flex size-6 items-center justify-center overflow-hidden rounded-sm border border-solid border-input bg-muted max-[721px]:h-4 max-[721px]:w-3 max-[481px]:w-4 max-[481px]:not-first:hidden"><ImageIcon className="size-3 text-muted-foreground" /><img src={`${panelServiceUrl()}/api/media/${assetId}/thumbnail`} alt="" className="absolute inset-0 h-full w-full object-cover" onError={event => { event.currentTarget.hidden = true; }} /></span>)}</span>
        <span className="text-xs tabular-nums">{materials.length}</span>
      </span> : <span className="flex items-center gap-1 text-sm max-[481px]:text-xs max-[481px]:text-primary"><PlusIcon aria-hidden className="max-[481px]:hidden" />素材</span>}
    </Button></PopoverTrigger>
    <PopoverContent aria-label={`片段 ${data.order} 素材面板`} className="w-[min(452px,calc(100vw-24px))] overscroll-contain rounded-xl p-0"><section id={`materials-${data.id}`} aria-label={`片段 ${data.order} 的画面素材`} className="flex min-w-0 flex-col">
      <div className="sticky top-0 z-10 flex min-w-0 items-center gap-1 border-b border-input bg-background px-3 py-2 max-[361px]:px-2">
        <span className="mr-auto text-sm font-semibold">片段 {data.order} · 画面素材 <span className="ml-1 rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">{materials.length}</span></span>
        <Button variant="ghost" size="sm" className="bg-row-selected text-primary hover:bg-primary/15 hover:text-primary" aria-describedby={description} disabled={!actions.associate.enabled} title={actions.associate.reason} aria-label={`为片段 ${data.order} 添加画面素材`} onClick={event => associate(data.id, event.currentTarget)}><PlusIcon aria-hidden />添加</Button>
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label="关闭素材面板" title="关闭素材面板（Esc）" onClick={() => toggleTray(data.id)}><Cross2Icon aria-hidden className="size-5" /></Button>
      </div>
      <div className="grid min-w-0 scroll-mt-14 grid-cols-2 gap-3 p-3 max-[361px]:grid-cols-1 [&_button]:scroll-mt-14" tabIndex={0} aria-label="本句素材列表">
        {!materials.length && <span className="col-span-full flex flex-col items-center gap-2 py-4 text-center text-sm text-muted-foreground [@media(max-height:420px)]:py-1"><ImageIcon aria-hidden className="size-6 [@media(max-height:420px)]:hidden" /><strong className="font-medium text-foreground">本句暂无素材</strong>点击「添加」，选择项目素材或导入本地图片、视频。</span>}
        {materials.map((assetId, index) => {
          const asset = assets.find(asset => asset.id === assetId);
          const image = asset?.kind === 'image'; const name = asset?.name ?? '缺失素材';
          return <div key={`${index}-${assetId}`} className="min-w-0">
            <button className="relative block aspect-video w-full cursor-pointer overflow-hidden rounded-md border border-input bg-muted p-0 hover:border-primary" aria-label={`${image ? '查看' : '播放'}原件 ${name}`} onClick={event => preview(assetId, event.currentTarget)}>
              <img src={`${panelServiceUrl()}/api/media/${assetId}/thumbnail`} alt="" className="peer h-full w-full object-cover" onError={event => { event.currentTarget.hidden = true; }} />
              <span aria-hidden className="absolute inset-0 hidden items-center justify-center text-xs text-muted-foreground peer-[[hidden]]:flex">暂无缩略图</span>
              <span className="absolute right-1 bottom-1 flex items-center gap-1 rounded bg-ink/80 px-1.5 py-1 text-xs text-white"><EnterFullScreenIcon aria-hidden className="size-3" />原件</span>
            </button>
            <div className="mt-1 flex min-w-0 items-center gap-1">
              <button type="button" className="flex min-w-0 flex-1 min-h-8 cursor-pointer items-center gap-1 rounded border-0 bg-transparent p-0 text-left text-xs enabled:hover:bg-ui-accent disabled:cursor-default disabled:bg-disabled disabled:text-muted-foreground disabled:inset-ring disabled:inset-ring-input" aria-describedby={description} disabled={!asset || !actions.associate.enabled} aria-label={`重命名素材 ${name}`} title={actions.associate.reason || `重命名：${name}`} onClick={event => asset && rename(asset, event.currentTarget)}><span className="min-w-0 flex-1 truncate">{name}</span><Pencil1Icon aria-hidden className="size-3 shrink-0 text-muted-foreground" /></button>
              <Button variant="ghost" size="sm" className="size-8 shrink-0 p-0 text-muted-foreground hover:bg-error-surface hover:text-destructive" aria-describedby={description} disabled={!actions.associate.enabled} aria-label={`移出本句 ${name}`} title={actions.associate.reason || '移出本句'} onClick={() => { trayTrigger.current?.focus(); unlink(data, index); }}><MinusIcon aria-hidden /></Button>
            </div>
            <div className="text-xs text-muted-foreground">{image ? '图片' : '视频'}{asset?.width && asset.height ? ` · ${asset.width} × ${asset.height}` : ''}</div>
            {asset?.derivation && <MaterialDerivationDetails derivation={asset.derivation} assets={assets} onOpen={preview} />}
          </div>;
        })}
      </div>
    </section></PopoverContent>
  </div></Popover>;
}

const previewLabel = '片段合成预览';

export function SegmentPreviewHeader({ displayName, eGridHeader }: Pick<IHeaderParams, 'displayName' | 'eGridHeader'>) {
  useLayoutEffect(() => {
    eGridHeader.setAttribute('aria-label', previewLabel);
  }, [eGridHeader]);
  return <span className="flex size-full items-center justify-center" title={previewLabel}>{displayName}</span>;
}

function segmentPreviewState(segment: Segment, previews: ReviewedPreview[], previewCheck?: Check) {
  const latest = latestPreviewTask(previews, segment.id);
  if (latest && isTaskInProgress(latest)) return { label: '制作中', reason: latest.message, Icon: ReloadIcon, color: 'text-running' };
  if (latest && isTaskProblem(latest)) return { label: '失败', reason: latest.message, Icon: CrossCircledIcon, color: 'text-destructive' };
  const result = previews.filter(task => task.preview?.segmentId === segment.id && task.state === 'succeeded' && (task.output || task.outputStatus === 'cleaned')).at(-1);
  const check = result ? result.check : previewCheck;
  if (check) return { label: check, reason: '暂不可播放', Icon: ReloadIcon, color: check === '正在核对' ? 'text-running' : 'text-warning' };
  if (result?.current && result.output) return { label: '已就绪', Icon: TriangleRightIcon, color: 'text-ok', ready: result };
  if (result) return { label: '待更新', reason: result.outputMessage ?? (result.outputStatus === 'cleaned' ? exportFileCleanedMessage : '相关输入已变化'), Icon: ExclamationTriangleIcon, color: 'text-warning' };
  const reason = !segment.composition ? '等待 agent 编排'
    : segment.composition.inputVersion === segment.visualVersion ? '尚未生成合成预览' : '画面编排待更新';
  return { label: '未生成', reason, Icon: MinusCircledIcon, color: 'text-muted-foreground' };
}

export function SegmentPreviewCell({ data, previews, previewCheck, connected, play, showLabel }: {
  data?: Segment; previews: ReviewedPreview[]; previewCheck?: Check; connected: boolean; showLabel: boolean;
  play: (task: ExportTask, trigger: HTMLButtonElement) => void;
}) {
  if (!data) return null;
  const { label, reason, Icon, color, ready } = segmentPreviewState(data, previews, previewCheck);
  const description = [`片段 ${data.order} 的${previewLabel}`, label, reason, !connected && '服务连接已断开'].filter(Boolean).join('，');
  return <div className="flex justify-center pt-2">
    <Button variant="ghost" size="icon-sm" data-row-entry="composed-preview" className={`gap-1 text-xs disabled:pointer-events-auto disabled:opacity-100 disabled:hover:bg-transparent ${color} ${showLabel ? 'w-auto px-2' : ''} ${ready ? 'bg-ok-surface hover:bg-ok/15 hover:text-ok' : ''}`}
      title={description} aria-label={description} disabled={!connected || !ready}
      onClick={event => { if (connected && ready) play(ready, event.currentTarget); }}>
      <Icon aria-hidden />{showLabel && label}
    </Button>
  </div>;
}

/** 稳定的渲染组件让状态刷新保留序号入口的 DOM 与键盘焦点。 */
export function SegmentOrderCell({ data, actionsFor, drag, description }: {
  data?: Segment; actionsFor: (segment: Segment) => SegmentActions; description?: string;
  drag: Pick<ReturnType<typeof useSegmentDrag>, 'keyboard' | 'start'>;
}) {
  if (!data) return null;
  return <span className="flex justify-center pt-2"><button className="group/order relative flex h-8 w-full min-w-8 cursor-grab touch-none items-center justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground enabled:hover:bg-ui-accent enabled:hover:text-primary enabled:active:cursor-grabbing disabled:cursor-default disabled:bg-disabled disabled:inset-ring disabled:inset-ring-input" aria-describedby={description} aria-label={`拖动片段 ${data.order}`} disabled={!actionsFor(data).drag.enabled} title={actionsFor(data).drag.reason || '拖动序号调整片段顺序'} onKeyDown={event => drag.keyboard(event, data.id)} onPointerDownCapture={event => drag.start(event, data.id)} onClick={event => event.stopPropagation()}><span data-segment-order className="tabular-nums group-enabled/order:group-hover/order:invisible group-focus-visible/order:invisible group-aria-selected/segment:font-medium group-aria-selected/segment:text-primary">{data.order}</span><DragHandleDots2Icon aria-hidden className="absolute size-4 opacity-0 group-enabled/order:group-hover/order:opacity-100 group-focus-visible/order:opacity-100" /></button></span>;
}
