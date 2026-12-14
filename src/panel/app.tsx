import { SegmentEditorContext, SegmentScriptCell, SegmentMaterialsCell, SegmentOrderCell, SegmentPreviewCell, SegmentPreviewHeader } from './segment-row.js';
import { SegmentSpeechCell } from './segment-speech.js';
import { PastePanel } from './paste-panel.js';
import { Button, Input, NativeSelect, ContextMenu, ContextMenuTrigger, ContextMenuItem, AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel } from '@/components/ui/index.js';
import {
  ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, ClipboardIcon, Cross2Icon, CrossCircledIcon,
  DotsHorizontalIcon, FileTextIcon, GearIcon, ListBulletIcon, MagnifyingGlassIcon, PlusIcon,
  SpeakerLoudIcon, TrashIcon, UploadIcon, VideoIcon,
} from '@radix-ui/react-icons';
import { buildIdentity } from '../build-identity.js';
import { panelServiceUrl } from './service-url.js';
import { useTableVisibility } from './table-visibility.js';
import { RowMenu } from './row-menu.js';
import { DeleteConfirm } from './delete-confirm.js';
import { AudioHistoryPanel } from './audio-panels.js';
import { DetailPanel } from './detail-panel.js';
import { ProjectStylePanel } from './project-style-panel.js';
import { VoicePanel } from './voice-panel.js';
import { segmentFocusCoordinator, type FocusReturn } from './dialog-focus.js';
import { TaskDetails, taskProgress, isTaskProblem, latestPreviewTask, useExportTasks } from './export-tasks.js';
import { ExportSettingsPanel } from './export-settings.js';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import {
  CellStyleModule, ClientSideRowModelApiModule, ColumnApiModule, LocaleModule, RowApiModule,
  RowAutoHeightModule, RowSelectionModule, RowStyleModule, ScrollApiModule,
  themeQuartz, type ColDef, type GridApi,
} from 'ag-grid-community';
import { AgGridProvider, AgGridReact } from 'ag-grid-react';
import { panelClient, queryStatus, beginEdit, connectTable, modifyUserBatch, type TableSession } from '../shared/client.js';
import { MaterialDerivationDetails } from './material-derivation.js';
import { pauseSecondsSchema, segmentMaterials } from '../shared/contracts.js';
import type { Segment, SpeechStatus, SpeechTask, Voice, Batch, ExportTask, VideoAsset } from '../shared/contracts.js';
import { useReviewState } from './review-state.js';
import { projectEditing } from './project-editing.js';
import { useSegmentInteraction, segmentTargets } from './segment-interaction.js';
import { segmentActions, segmentRowMenu } from './segment-actions.js';
import { segmentSpeech } from './speech-state.js';
import { segmentNavigation } from './segment-navigation.js';
import { textMatches } from './text-search.js';
import { TextEditor } from './text-editor.js';
import './style.css';
import { useSegmentDrag } from './segment-drag.js';
import { panelCompatibility, panelNeedsRefresh, panelRestoreKey, readPanelRestore, restoredSelection, useMediaBusy, usePanelActivity, writePanelRestore } from './panel-update.js';

// 文案编辑、查找高亮和拖动排序由面板处理，不需要表格的编辑器、筛选器和行拖动模块。
const gridModules = [
  ClientSideRowModelApiModule, ColumnApiModule, RowApiModule, ScrollApiModule,
  RowSelectionModule, RowAutoHeightModule, CellStyleModule, RowStyleModule, LocaleModule,
];

// 页面与表格共享语义变量；固定亮色，不跟随宿主主题。
const segmentRowHeight = 50;
function verticalScrollbarTakesSpace() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;width:100px;height:100px;overflow-y:scroll;visibility:hidden;';
  document.body.append(probe);
  const takesSpace = probe.offsetWidth > probe.clientWidth;
  probe.remove();
  return takesSpace;
}

const rowSelectionLabels = {
  ariaHeaderSelection: '勾选',
  ariaRowSelectAll: '按空格切换全选',
  ariaRowToggleSelection: '在勾选框上按空格切换勾选',
  ariaRowSelect: '在勾选框上按空格勾选本行',
  ariaRowDeselect: '在勾选框上按空格取消勾选本行',
};
const listenToPanelWidth = (change: () => void) => {
  window.addEventListener('resize', change);
  return () => window.removeEventListener('resize', change);
};
const panelLayout = () => {
  if (window.innerWidth < 320) return 'stacked';
  if (window.innerWidth < 400) return 'mini';
  if (window.innerWidth <= 480) return 'narrow';
  if (window.innerWidth <= 720) return 'compact';
  return window.innerWidth < 900 ? 'medium' : 'wide';
};
const theme = themeQuartz.withParams({
  browserColorScheme: 'light',
  accentColor: 'var(--color-accent)',
  backgroundColor: 'var(--color-surface)',
  foregroundColor: 'var(--color-ink)',
  borderColor: 'var(--color-border)',
  headerBackgroundColor: 'var(--color-grid-header)',
  headerTextColor: 'var(--color-ink-secondary)',
  headerFontWeight: 600,
  selectedRowBackgroundColor: 'var(--color-row-selected)',
  checkboxBorderRadius: 2,
  checkboxUncheckedBorderColor: 'var(--color-ink-secondary)',
  checkboxCheckedBackgroundColor: 'var(--color-focus)',
  checkboxIndeterminateBackgroundColor: 'var(--color-focus)',
  rangeSelectionBorderColor: 'var(--color-focus)',
  focusShadow: { spread: 2, color: 'var(--color-focus)' },
  fontFamily: 'var(--font-ui)',
  fontSize: 'var(--text-sm)',
  spacing: 'var(--space-1)',
  borderRadius: 'var(--radius-control)',
  wrapperBorderRadius: 'var(--radius-panel)',
  headerHeight: 38,
  rowHeight: segmentRowHeight,
  pinnedColumnBorder: false,
  columnBorder: false,
});

// 行内控件拥有鼠标事件；勾选只由明确的选择入口改变。
const cellControlMouse = ({ event }: { event: Event }) =>
  event.target instanceof Element && !!event.target.closest('button, input, textarea, select, a, [contenteditable="true"], [data-segment-script]');

// AG Grid 默认处理 Tab/Enter；单元格内的原生按钮需要自己的键盘路径。
const cellControlKeyboard: NonNullable<ColDef<Segment>['suppressKeyboardEvent']> = ({ event }) => {
  const target = event.target as HTMLElement;
  if (target.closest('button, input[type=range]') && ['Enter', ' '].includes(event.key)) return true;
  if (event.key === ' ' && !target.closest('input[type="checkbox"]')) return true;
  if (event.key !== 'Tab') return false;
  const cell = target.closest('[role="gridcell"]');
  const buttons = [...(cell?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? [])];
  const current = buttons.indexOf(target as HTMLButtonElement);
  const next = current + (event.shiftKey ? -1 : 1);
  if (next < 0 || next >= buttons.length) return false;
  event.preventDefault(); buttons[next]!.focus(); return true;
};

/** AG Grid 管理行间导航；行内按阅读顺序遍历。 */
function rowControlTab(event: import('react').KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab' || event.nativeEvent.isComposing) return;
  const target = event.target as HTMLElement;
  if (target.matches('[data-inline-editor] textarea')) return;
  const row = target.closest<HTMLElement>('.ag-row[row-id]');
  if (!row) return;
  const controls = (root: Element) => [...root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea')]
    .filter(element => element.getClientRects().length && !element.closest('[hidden], [inert]'));
  const stops = [...row.querySelectorAll<HTMLElement>('[role="gridcell"]')].flatMap(cell => [cell, ...controls(cell)]);
  const index = stops.indexOf(target);
  if (index < 0) return;
  const next = stops[index + (event.shiftKey ? -1 : 1)];
  if (!next) return;
  event.preventDefault(); event.stopPropagation(); next.focus();
}

function EmptyProject({ error, reason, onPaste }: {
  error: string; reason: string; onPaste: (button: HTMLButtonElement) => void;
}) {
  return <div className="absolute inset-x-1 bottom-1 top-10 flex flex-col items-center overflow-auto p-3 text-center">
    <div className="my-auto flex flex-col items-center gap-2">
      {error ? <p role="alert" className="text-destructive">暂时无法读取口播片段</p> : <>
        <span className="mb-1 flex size-12 items-center justify-center rounded-xl bg-row-selected text-primary [@media(max-height:420px)]:hidden"><FileTextIcon aria-hidden className="size-6" /></span>
        <p data-empty-project className="text-lg font-semibold">暂无口播片段</p>
        <p className="text-sm text-muted-foreground">{reason || '可逐句新增，也可粘贴整篇文案，每个非空行创建一个片段。'}</p>
        <Button variant="secondary" className="mt-2 bg-row-selected text-primary hover:bg-primary/15" disabled={!!reason} onClick={event => onPaste(event.currentTarget)}><ClipboardIcon aria-hidden />粘贴多行文案</Button>
      </>}
    </div>
  </div>;
}

export function App() {
  const [reserveScrollbarSpace] = useState(verticalScrollbarTakesSpace);
  const layout = useSyncExternalStore(listenToPanelWidth, panelLayout);
  const compact = layout !== 'wide' && layout !== 'medium';
  const narrow = layout === 'narrow' || layout === 'mini' || layout === 'stacked';
  const speechWidth = { stacked: 36, mini: 72, narrow: 110, compact: 132, medium: 156, wide: 200 }[layout];
  const table = useRef<TableSession | null>(null);
  const [editing] = useState(() => projectEditing(draftId => {
    const tableId = table.current?.handoff ? table.current.tableId : undefined;
    const url = panelServiceUrl();
    return beginEdit(url, draftId && tableId ? { tableId, draftId } : undefined);
  }));
  const editState = useSyncExternalStore(editing.subscribe, editing.getState);
  const [detail, setDetail] = useState<'more' | 'voice' | 'paste' | 'tasks' | 'style' | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const exports = useExportTasks(() => { void editing.refresh(() => queryStatus(panelServiceUrl()), setStatus, () => {}); });
  const [exportSettingsOpen, setExportSettingsOpen] = useState(false);
  const [serviceConnectionError, setServiceConnectionError] = useState<Error>();
  const { status, setStatus, speech, visualPreviews, recordingCheck, speechCheck, previewCheck, speechFailed, previewFailed, acceptVoice, acceptSubmission, verifyRetry } = useReviewState(!!serviceConnectionError);
  const speechLocked = !speechFailed && speech?.locked;
  const projectStyle = status?.snapshot.projectStyle;
  const hasProjectStyle = !!projectStyle;
  useEffect(() => {
    if (!hasProjectStyle) setDetail(current => current === 'style' ? null : current);
  }, [hasProjectStyle]);
  const [reorderPreview, setReorderPreview] = useState<Segment[] | null>(null);
  const [inlineAudio, setInlineAudio] = useState<SpeechStatus['audio'][number] | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const mediaBusy = useMediaBusy();
  const audioPlayer = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const coordinate = (event: Event) => {
      if (!(event.target instanceof HTMLMediaElement)) return;
      document.querySelectorAll<HTMLMediaElement>('audio, video').forEach(media => { if (media !== event.target && !media.paused) media.pause(); });
      if (event.target !== audioPlayer.current) { setPlaying(null); setInlineAudio(null); }
    };
    document.addEventListener('play', coordinate, true);
    return () => document.removeEventListener('play', coordinate, true);
  }, []);
  const [speechRetry, setSpeechRetry] = useState<SpeechTask | null>(null);
  const [audioHistory, setAudioHistory] = useState<string | null>(null);
  const [pauseEditor, setPauseEditor] = useState<{ expected: Segment; value: string; error?: string } | null>(null);
  const [error, setError] = useState('');
  const [deletedDraftOpen, setDeletedDraftOpen] = useState(false);
  const [draftVisible, setDraftVisible] = useState(false);
  const [videoEditor, setVideoEditor] = useState<{ segment: Segment; assetId: string; sourcePath: string } | null>(null);
  const [assetRename, setAssetRename] = useState<{ asset: VideoAsset; name: string } | null>(null);
  const [renameError, setRenameError] = useState('');
  const [trayId, setTrayId] = useState<string | null>(null);
  const [composedPreview, setComposedPreview] = useState<ExportTask | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const previewAsset = status?.snapshot.assets.find(asset => asset.id === preview);
  const previewClose = useRef<HTMLButtonElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [currentMatch, setCurrentMatch] = useState<string | null>(null);
  const searchNavigation = useRef(0);
  const [displayOrder, setDisplayOrder] = useState<string[]>([]);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchAnchor = useRef(0);
  const [paste, setPaste] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [panelRestore, setPanelRestore] = useState(() => {
    try { return readPanelRestore(sessionStorage, panelRestoreKey(panelServiceUrl())); } catch { return null; }
  });
  const [panelUpdateError, setPanelUpdateError] = useState('');
  const restoringPanelSelection = useRef(false);
  const panelRestoreCancelled = useRef(false);
  const [panelReadyVersion, setPanelReadyVersion] = useState(0);
  const [rowMenu, setRowMenu] = useState<{ anchor: Segment; targets: Segment[]; expectedIds: string[]; origin: FocusReturn } | null>(null);
  const [rowMenuOpen, setRowMenuOpen] = useState(false);
  const rowMenuRequested = useRef(false);
  const menuRestore = useRef(true);
  const [deleteTargets, setDeleteTargets] = useState<{ targets: Segment[]; origin: FocusReturn } | null>(null);
  const [selectionState, setSelectionState] = useState('正在连接勾选…');
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [dataVersion, setDataVersion] = useState(0);
  const retrySelection = useRef(true);
  const selectionVersion = useRef(0);
  const [operationErrors, setOperationErrors] = useState<Partial<Record<'project' | 'speech' | 'voice' | 'video' | 'audio' | 'preview' | 'settings', string>>>({});
  const reportOperation = (kind: keyof typeof operationErrors, message = '') => setOperationErrors(previous => ({ ...previous, [kind]: message }));
  const grid = useRef<GridApi<Segment> | null>(null);
  const tableFallback = useRef<HTMLButtonElement>(null);
  const gridElement = useRef<HTMLDivElement>(null);
  const statusFooter = useRef<HTMLElement>(null);
  const [footerHeight, setFooterHeight] = useState(0);
  useEffect(() => {
    const footer = statusFooter.current;
    if (!footer) return;
    const observer = new ResizeObserver(() => setFooterHeight(footer.offsetHeight + 8));
    observer.observe(footer); return () => observer.disconnect();
  }, []);
  const matchingIds = new Set(status?.snapshot.segments.filter(segment => textMatches(segment.text, query).length > 0).map(segment => segment.id));
  const matchedIds = displayOrder.filter(id => matchingIds.has(id));
  const activeMatch = searchOpen && currentMatch && matchedIds.includes(currentMatch) ? currentMatch : null;
  useEffect(() => {
    if (trayId && !status?.snapshot.segments.some(segment => segment.id === trayId)) setTrayId(null);
  }, [status, trayId]);
  const closeSearch = () => {
    focusReturns.cancelPending();
    const requested = focusReturns.intent();
    ++searchNavigation.current; setSearchOpen(false); setCurrentMatch(null);
    requestAnimationFrame(() => { if (requested.valid()) tableFallback.current?.focus(); });
  };
  const locate = (needle: string, direction: -1 | 1, restart = false) => {
    const api = grid.current;
    if (!api) return;
    const rows: { id: string; index: number }[] = [];
    api.forEachNodeAfterFilterAndSort(node => {
      if (node.data && node.rowIndex != null && textMatches(node.data.text, needle).length) rows.push({ id: node.data.id, index: node.rowIndex });
    });
    const current = rows.findIndex(row => row.id === currentMatch);
    const anchor = currentMatch ? api.getRowNode(currentMatch)?.rowIndex ?? searchAnchor.current : searchAnchor.current;
    const target = restart ? rows[0] : current >= 0 ? rows[(current + direction + rows.length) % rows.length]
      : direction === 1 ? rows.find(row => row.index >= anchor) ?? rows[0] : [...rows].reverse().find(row => row.index < anchor) ?? rows.at(-1);
    const visit = ++searchNavigation.current;
    setCurrentMatch(target?.id ?? null);
    if (target) {
      searchAnchor.current = target.index;
      requestAnimationFrame(() => {
        if (visit !== searchNavigation.current || api.isDestroyed()) return;
        const node = api.getRowNode(target.id);
        if (node?.rowIndex == null) return;
        api.ensureIndexVisible(node.rowIndex, 'top');
        // 新进入虚拟窗口的行先使用估算高度，等全文测量完成再定位标记。
        const reveal = (remaining: number) => {
          if (visit !== searchNavigation.current || api.isDestroyed()) return;
          const viewport = gridElement.current?.querySelector<HTMLElement>('.ag-grid-viewport');
          const mark = viewport?.querySelector(`[row-id="${CSS.escape(target.id)}"] .text-search-current mark`);
          const cell = mark?.closest('[role="gridcell"]');
          if (viewport && mark && cell && mark.getBoundingClientRect().bottom <= cell.getBoundingClientRect().bottom) {
            const bounds = viewport.getBoundingClientRect(), match = mark.getBoundingClientRect();
            if (match.bottom > bounds.bottom) viewport.scrollTop += match.bottom - bounds.bottom + 8;
            else if (match.top < bounds.top) viewport.scrollTop += match.top - bounds.top - 8;
          } else if (remaining) requestAnimationFrame(() => reveal(remaining - 1));
        };
        requestAnimationFrame(() => reveal(10));
      });
    }
  };
  useEffect(() => { if (searchOpen) searchInput.current?.select(); }, [searchOpen]);
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key.toLowerCase() !== 'f'
        || event.ctrlKey === event.metaKey || event.shiftKey || event.altKey) return;
      const trigger = tableFallback.current;
      if (!trigger || trigger.closest('[aria-hidden="true"], [inert]') ||
        (event.target !== document.body && !trigger.closest('main')?.contains(event.target as Node))) return;
      event.preventDefault();
      if (!event.repeat) trigger.click();
    };
    document.addEventListener('keydown', find);
    return () => document.removeEventListener('keydown', find);
  }, []);
  useEffect(() => {
    // 失效命中只清除当前标记；定位只由用户输入或跳转触发。
    if (currentMatch && !matchedIds.includes(currentMatch)) setCurrentMatch(null);
  }, [currentMatch, matchedIds.join('\0')]);
  const returnFocus = useRef({ draft: () => {}, settings: () => {}, history: () => {}, audio: () => {}, video: () => {}, preview: () => {}, detail: () => {}, retry: () => {}, pause: () => {} });
  const [focusReturns] = useState(() => segmentFocusCoordinator(() => grid.current, {
    search: () => searchInput.current, table: () => tableFallback.current, more: () => moreButton.current,
  }));
  useEffect(() => focusReturns.listen(), [focusReturns]);
  const rememberOrigin = (trigger: HTMLElement, detail: keyof typeof returnFocus.current) => {
    returnFocus.current[detail] = focusReturns.capture(trigger, { replacementColumn: 'text' });
  };
  const openDetail = (next: typeof detail, trigger: HTMLElement) => { rememberOrigin(trigger, 'detail'); setDetail(next); };
  const closeDetail = () => focusReturns.close(returnFocus.current.detail, () => setDetail(null));
  const failed = (cause: Error) => reportOperation('project', cause.message);
  const disconnected = () => {
    focusReturns.close(returnFocus.current.video, () => { setVideoEditor(null); });
    reportOperation('video', '编辑连接已断开，请重新打开视频关联后重试。');
  };
  const audioError = () => { setInlineAudio(null); setPlaying(null); reportOperation('audio', '音频无法播放，请检查项目文件后重试。'); };
  useEffect(() => {
    if (inlineAudio && speech && !speech.audio.some(audio => audio.taskId === inlineAudio.taskId && audio.segmentId === inlineAudio.segmentId)) {
      audioPlayer.current?.pause(); setInlineAudio(null); setPlaying(null);
    }
  }, [inlineAudio, speech]);
  const toggleAudio = (audio: SpeechStatus['audio'][number]) => {
    reportOperation('audio');
    if (inlineAudio?.taskId === audio.taskId && audioPlayer.current) {
      if (audioPlayer.current.paused) void audioPlayer.current.play().catch(audioError);
      else audioPlayer.current.pause();
    } else setInlineAudio(audio);
  };
  const requestSpeech = (segmentId: string, trigger: HTMLElement) => {
    const task = segmentSpeech(segmentId, speech).latest;
    if (task?.state === 'unknown') {
      rememberOrigin(trigger, 'retry'); setSpeechRetry(task);
    } else void generateSpeech(segmentId);
  };
  const closeSpeechRetry = () => focusReturns.close(returnFocus.current.retry, () => setSpeechRetry(null));
  const generateSpeech = (segmentId: string, retry?: SpeechTask) => {
    return navigationView.current!.perform(() => editing.run(async action => {
      if (!status) return;
      reportOperation('speech');
      if (retry) {
        const latest = await verifyRetry();
        if (segmentSpeech(segmentId, latest).latest?.id !== retry.id) throw new Error('配音任务已变化，请核对最新结果。');
      }
      // 普通重发复用未确认的请求。确认重试使用原任务身份作为新请求标识，同一确认可安全重发。
      const storageKey = `clapgrid-speech:${status.snapshot.project.id}:${segmentId}`;
      const requestId = retry?.id ?? localStorage.getItem(storageKey) ?? crypto.randomUUID();
      localStorage.setItem(storageKey, requestId);
      await panelClient(panelServiceUrl()).submitSpeech({ requestId, segmentId });
      if (localStorage.getItem(storageKey) === requestId) localStorage.removeItem(storageKey);
      action.apply(() => { reportOperation('speech'); acceptSubmission(segmentId); });
    }, cause => reportOperation('speech', cause.message)));
  };
  const changeVoice = (voice: Voice) => navigationView.current!.perform(() => editing.run(async action => {
    reportOperation('voice');
    await panelClient(panelServiceUrl()).setVoice(voice);
    action.apply(() => acceptVoice(voice));
  }, cause => reportOperation('voice', cause.message)));
  const navigationView = useRef<ReturnType<typeof useSegmentInteraction> | null>(null);
  const [navigation] = useState(() => segmentNavigation({
    grid: () => grid.current, editing, focus: focusReturns,
    clearSearch: () => flushSync(() => { setQuery(''); setCurrentMatch(null); setSearchOpen(false); }),
    inline: (id, intent) => navigationView.current!.begin(id, intent, { waitForGrant: true }), failed,
  }));
  useEffect(() => () => navigation.dispose(), [navigation]);
  const bindingUnavailable = window.location.pathname.startsWith('/binding/')
    && (!!serviceConnectionError || !table.current || dataVersion !== connectionVersion);
  const segmentDetail = useSegmentInteraction({ editing, status, accept: setStatus, failed, navigation, focus: focusReturns, grid: () => grid.current,
    canEdit: () => !panelRestore && !!status && !serviceConnectionError && !status.taskLocked && !speechLocked && !exports.exports?.locked
      && !bindingUnavailable,
    connectionError: serviceConnectionError, bindingUnavailable,
  });
  navigationView.current = segmentDetail;
  const showDraftRecovery = segmentDetail.deleted || !!segmentDetail.draftError || (segmentDetail.dirty && !draftVisible);
  const footerDraftStatus = segmentDetail.saving || (showDraftRecovery && !segmentDetail.acquiring) ? segmentDetail.draftStatus : '';
  const addSegment = () => segmentDetail.perform(async () => {
    const ticket = navigation.request();
    await editing.save('segments', { acquire: true }, async (token, action) => {
      reportOperation('project');
      const result = await modifyUserBatch(panelServiceUrl(), { changes: [{ kind: 'add', text: '' }] }, token, action.signal);
      const added = result.results[0];
      action.apply(() => { void ticket.arrive(() => { setStatus(result.status); },
        added?.outcome === 'applied' && added.id ? { id: added.id, mode: 'inline', clearSearch: true } : undefined); });
      if (added?.outcome !== 'applied' || !added.id) throw new Error(added?.message ?? '未能确认新增片段，请重新读取项目。');
    }, cause => { ticket.fail(); failed(new Error(`新增失败：${cause.message}`)); });
  });
  const organize = (batch: Batch) => editing.save('segments', { acquire: true }, async (token, action) => {
    reportOperation('project');
    const result = await modifyUserBatch(panelServiceUrl(), batch, token);
    action.apply(() => { setStatus(result.status); setError(''); });
    const unsuccessful = result.results.filter(item => item.outcome !== 'applied');
    if (unsuccessful.length) throw new Error(unsuccessful.map(item => item.message).join('；'));
    action.apply(() => {
      if (batch.changes.some(change => change.kind === 'paste')) setPaste('');
    });
  }, failed);
  const openVideoEditor = (id: string) => segmentDetail.perform(async () => {
    const origin = returnFocus.current.video;
    const requested = focusReturns.intent(origin);
    return editing.begin('segments', next => {
      if (!requested.valid()) {
        focusReturns.acceptGridUpdate(() => setStatus(next));
        void editing.cancel('segments'); return;
      }
      setStatus(next); reportOperation('video');
      const segment = next.snapshot.segments.find(item => item.id === id);
      if (!segment) throw new Error('口播片段已删除');
      setVideoEditor({ segment, assetId: '', sourcePath: '' });
    }, disconnected, cause => {
      reportOperation('video', cause.message);
      if (requested.valid()) focusReturns.close(origin, origin);
    });
  });
  const cancelVideo = () => {
    focusReturns.close(returnFocus.current.video, () => { setVideoEditor(null); });
    void editing.cancel('segments');
  };
  const saveVideo = () => editing.save('segments', {}, async (token, action) => {
    const origin = returnFocus.current.video;
    reportOperation('video');
    try {
      if (!videoEditor) return;
      let expected = videoEditor.segment;
      let assetId = videoEditor.assetId;
      if (videoEditor.sourcePath.trim()) {
        const imported = await panelClient(panelServiceUrl()).importMaterial(videoEditor.sourcePath.trim(), token, action.signal);
        action.apply(() => setStatus(imported.status));
        expected = imported.status.snapshot.segments.find(segment => segment.id === expected.id)!;
        assetId = imported.asset.id;
      }
      if (!assetId) throw new Error('请选择项目素材或填写本地素材路径');
      const assetIds = [...new Set([...segmentMaterials(expected), assetId])];
      const result = await modifyUserBatch(panelServiceUrl(), { changes: [{ kind: 'materials', expected, assetIds }] }, token, action.signal);
      action.apply(() => setStatus(result.status));
      if (result.summary.applied !== 1) throw new Error(result.results[0]?.message ?? '关联未保存');
    } finally { action.apply(() => focusReturns.close(origin, () => { setVideoEditor(null); })); }
  }, cause => reportOperation('video', cause.message));
  const openAssetRename = (asset: VideoAsset, trigger: HTMLElement) => {
    rememberOrigin(trigger, 'video');
    void segmentDetail.perform(() => editing.begin('segments', next => {
      const current = next.snapshot.assets.find(item => item.id === asset.id);
      if (!current) throw new Error('素材已不存在');
      setStatus(next); setRenameError(''); setAssetRename({ asset: current, name: current.name });
    }, () => setRenameError('编辑连接已断开，请取消后重新打开重命名'), failed));
  };
  const cancelAssetRename = () => {
    if (editing.getState().busy) return;
    focusReturns.close(returnFocus.current.video, () => setAssetRename(null));
    void editing.cancel('segments');
  };
  const canRename = assetRename && assetRename.name.trim() !== '' && assetRename.name.trim() !== assetRename.asset.name;
  const saveAssetRename = () => {
    if (!canRename) return;
    const draft = assetRename;
    setRenameError('');
    void editing.save('segments', { acquire: true }, async (token, action) => {
      const result = await panelClient(panelServiceUrl()).renameMaterial({ assetId: draft.asset.id, expectedName: draft.asset.name, name: draft.name }, token, action.signal);
      action.apply(() => { setStatus(result.status); focusReturns.close(returnFocus.current.video, () => setAssetRename(null)); });
    }, cause => setRenameError(cause.message));
  };
  const synchronizeSelection = (ids: string[]) => {
    if (restoringPanelSelection.current) return;
    setSelectedIds(ids);
    const connection = table.current;
    if (!connection) return;
    setSelectionState('正在同步勾选…');
    const version = ++selectionVersion.current;
    void connection.select(ids).then(() => {
      if (table.current === connection && version === selectionVersion.current) setSelectionState('勾选已同步');
    }).catch(() => {
      if (table.current !== connection) return;
      table.current = null; void connection.close();
      grid.current?.deselectAll(); setSelectedIds([]);
      setSelectionState('勾选连接已断开，请重新连接');
    });
  };
  useEffect(() => {
    if (!selectionState.includes('断开') || !retrySelection.current || serviceConnectionError) return;
    const timer = window.setTimeout(() => {
      retrySelection.current = false;
      setConnectionVersion(version => version + 1);
    }, 1000);
    return () => clearTimeout(timer);
  }, [selectionState, serviceConnectionError]);
  useEffect(() => {
    let active = true;
    let connection: TableSession | undefined;
    setSelectionState('正在连接勾选…');
    void connectTable(panelServiceUrl(), (message, signal) => navigationView.current!.handoff(message, signal)).then(next => {
      if (!active) { void next.close(); return; }
      connection = next; table.current = next;
      retrySelection.current = true;
      if (panelRestoreCancelled.current) synchronizeSelection(grid.current?.getSelectedRows().map(segment => segment.id) ?? []);
      else { grid.current?.deselectAll(); setSelectedIds([]); setSelectionState('勾选已同步'); }
      setPanelReadyVersion(version => version + 1);
      void next.closed.then(() => {
        if (!active || table.current !== next) return;
        setPanelRestore(null);
        table.current = null; grid.current?.deselectAll(); setSelectedIds([]);
        setSelectionState('勾选连接已断开，请重新连接');
      });
    }).catch(() => {
      if (!active) return;
      setPanelRestore(null);
      grid.current?.deselectAll(); setSelectedIds([]);
      setSelectionState('勾选连接已断开，请重新连接');
    });
    const leave = () => {
      active = false;
      if (connection) { table.current = null; void connection.close(); }
    };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); leave(); };
  }, [connectionVersion]);
  useEffect(() => {
    if (panelRestoreCancelled.current || !panelRestore || !status || !table.current || !grid.current || error) return;
    const ids = restoredSelection(panelRestore, status.snapshot.project.id, status.instanceId, buildIdentity, status.snapshot.segments.map(segment => segment.id));
    if (ids?.some(id => !grid.current!.getRowNode(id))) return;
    setPanelRestore(null);
    if (ids === null) { setPanelUpdateError('面板更新后的项目或版本已改变，请重新核对并勾选片段。'); return; }
    restoringPanelSelection.current = true;
    try {
      grid.current.deselectAll();
      const nodes = ids.map(id => grid.current!.getRowNode(id)).filter(node => !!node);
      grid.current.setNodesSelected({ nodes, newValue: true });
    } finally { restoringPanelSelection.current = false; }
    synchronizeSelection(ids);
  }, [panelRestore, status, connectionVersion, error, panelReadyVersion, displayOrder.join('\0')]);
  useEffect(() => {
    editing.activate();
    let hidden = false;
    const leave = () => { hidden = true; editing.deactivate(); };
    const resume = () => {
      if (!hidden) return;
      hidden = false;
      editing.activate();
      setConnectionVersion(version => version + 1);
    };
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', resume);
    return () => { window.removeEventListener('pagehide', leave); window.removeEventListener('pageshow', resume); editing.deactivate(); };
  }, [editing]);
  useEffect(() => {
    if (editState.busy) return;
    const confirmData = () => { setDataVersion(connectionVersion); setError(''); setServiceConnectionError(undefined); };
    const reportFailure = (cause: Error) => {
      setTrayId(null);
      setServiceConnectionError(cause); setError(`服务连接失败：${cause.message}。请关闭重开 ClapGrid 并核对当前工作空间。`);
    };
    if (editState.editing) {
      if (dataVersion === connectionVersion) return;
      // 修改权仍在时只核对重连后的身份，不用轮询快照覆盖编辑现场。
      let active = true;
      let timer: number | undefined;
      const verify = () => void queryStatus(panelServiceUrl()).then(next => {
        if (!active) return;
        if (next.instanceId !== status?.instanceId || next.snapshot.project.id !== status.snapshot.project.id) {
          reportFailure(new Error('服务身份已改变，请复制草稿后重新打开。'));
          return;
        }
        confirmData();
      }, cause => {
        if (!active) return;
        reportFailure(cause);
        timer = window.setTimeout(verify, 1000);
      });
      verify();
      return () => { active = false; clearTimeout(timer); };
    }
    const refresh = () => editing.refresh(
      () => queryStatus(panelServiceUrl()),
      next => { setStatus(next); confirmData(); },
      reportFailure,
    );
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1000);
    return () => clearInterval(timer);
  }, [editState.busy, editState.editing, editing, connectionVersion]);
  const composing = !!segmentDetail.draft?.composing;
  const disabled = !status || !!serviceConnectionError || speechLocked || status.taskLocked || editState.busy || composing || segmentDetail.acquiring || segmentDetail.finishing || (editState.editing && !segmentDetail.draft) || (!!status.modification && !(editState.owner === 'segments' && editState.editing && segmentDetail.draft)) || !!panelRestore;
  const segmentEditingBusy = composing || segmentDetail.acquiring || segmentDetail.finishing || (editState.owner === 'segments' && editState.busy);
  const panelBusy = disabled || segmentDetail.dirty || segmentDetail.saving || editState.editing || mediaBusy || !!playing || !!detail || exportSettingsOpen || !!audioHistory || !!speechRetry || !!pauseEditor
    || !!videoEditor || !!assetRename || !!trayId || !!preview || !!composedPreview || rowMenuOpen || !!deleteTargets || !!reorderPreview || !!panelRestore
    || selectionState !== '勾选已同步';
  const latestPanel = useRef({ busy: panelBusy, selectedIds });
  latestPanel.current = { busy: panelBusy, selectedIds };
  usePanelActivity(table, status?.activePanelIdentity?.state === 'known' && status.activePanelIdentity.schemaVersion === 2, panelBusy);
  const refreshPanel = async () => {
    const connection = table.current;
    if (!connection || latestPanel.current.busy) return;
    try {
      const next = await queryStatus(panelServiceUrl());
      const target = next.activePanelIdentity;
      if (latestPanel.current.busy || table.current !== connection || next.instanceId !== status?.instanceId || next.taskLocked || next.modification
        || !panelNeedsRefresh(buildIdentity, target) || target?.state !== 'known' || !target.panelFingerprint) return;
      if (!writePanelRestore(sessionStorage, panelRestoreKey(panelServiceUrl()), { projectId: next.snapshot.project.id, instanceId: next.instanceId,
        panelFingerprint: target.panelFingerprint, selectedIds: latestPanel.current.selectedIds, createdAt: Date.now() })) throw new Error('无法保存本次勾选，已保留当前面板。');
      window.location.reload();
    } catch (cause) { setPanelUpdateError(cause instanceof Error ? cause.message : '刷新未确认，请稍后重试。'); }
  };
  const drag = useSegmentDrag({ segments: status?.snapshot.segments ?? [], disabled, grid, element: gridElement,
    submit: (expectedIds, ids) => {
      if (!status || editing.getState().busy) return;
      // 松手立即反馈位置；预览不覆盖服务快照，失败或取消后恢复已确认顺序。
      const segments = new Map(status.snapshot.segments.map(segment => [segment.id, segment]));
      setReorderPreview(ids.map((id, index) => ({ ...segments.get(id)!, order: index + 1 })));
      reportOperation('project');
      void segmentDetail.perform(() => organize({ changes: [{ kind: 'reorder', expectedIds, ids }] })).finally(() => setReorderPreview(null));
    },
    reject: message => failed(new Error(message)),
  });
  const requestDelete = () => {
    const targets = rowMenu?.targets ?? [];
    if (!targets.length || disabled || !rowMenu) return;
    menuRestore.current = false; setDeleteTargets({ targets: structuredClone(targets), origin: rowMenu.origin }); setRowMenuOpen(false);
  };
  const insertRelative = async (placement: 'before' | 'after') => {
    if (!rowMenu || rowMenu.targets.length !== 1 || disabled || editing.getState().busy) return;
    const menu = rowMenu;
    const relative = { anchor: menu.anchor, expectedIds: menu.expectedIds, placement };
    menuRestore.current = false; setRowMenuOpen(false);
    await segmentDetail.perform(async savedTarget => {
      const ticket = navigation.request(menu.origin);
      await editing.save('segments', { acquire: true }, async (token, action) => {
        reportOperation('project');
        const compatible = savedTarget(relative.anchor);
        const result = await modifyUserBatch(panelServiceUrl(), { changes: [{ kind: 'add', text: '', relative: { ...relative, anchor: compatible } }] }, token, action.signal);
        const item = result.results[0];
        action.apply(() => { void ticket.arrive(() => setStatus(result.status),
          item?.outcome === 'applied' && item.id ? { id: item.id, mode: 'inline' } : undefined); });
        if (item?.outcome !== 'applied' || !item.id) throw new Error(item?.message ?? '未能确认新增口播片段');
        }, cause => { ticket.fail(); failed(cause); });
    });
  };

  const segments = status?.snapshot.segments ?? [];
  const rowData = reorderPreview ?? segments;
  const composingSegment = composing ? segmentDetail.draft?.segment : undefined;
  const composingIndex = (composingSegment?.order ?? 1) - 1;
  const visibleSegments = composingSegment && !rowData.some(segment => segment.id === composingSegment.id)
    ? [...rowData.slice(0, composingIndex), composingSegment, ...rowData.slice(composingIndex)] : rowData;
  const speechProblems = segments.flatMap(segment => {
    const task = segmentSpeech(segment.id, speech).latest;
    return task?.state === 'failed' || task?.state === 'unknown' ? [{ task, segment }] : [];
  });
  const exportTasks = exports.exports?.tasks ?? [];
  const previewSegment = composedPreview && segments.find(segment => segment.id === composedPreview.preview?.segmentId);
  const composedPreviewStatus = visualPreviews.find(task => task.id === composedPreview?.id);
  const composedVideo = useRef<HTMLVideoElement>(null);
  const stalePreview = !!composedPreview && !composedPreviewStatus?.current && !composedPreviewStatus?.check;
  useEffect(() => {
    if (stalePreview) composedVideo.current?.pause();
  }, [stalePreview]);
  const latestPreviews = segments.map(segment => latestPreviewTask(visualPreviews, segment.id)).filter(task => task !== undefined);
  const exportProblems = [...exportTasks.slice(-1), ...latestPreviews].filter(isTaskProblem);
  const progress = taskProgress(speechFailed ? undefined : speech, exportTasks, visualPreviews);
  const activeSpeech = speech?.tasks.find(task => task.state === 'running') ?? speech?.tasks.find(task => task.state === 'accepted');
  const speechOrder = segments.find(segment => segment.id === activeSpeech?.segmentId)?.order;
  const speechLock = speechLocked ? `${speechOrder == null ? '' : `片段 ${speechOrder} `}配音中，暂不能修改文案；可以继续阅读和试听` : '';
  const lock = speechLock || (exports.exports?.locked ? '导出进行中，项目已锁定' : status?.taskLocked ? '制作任务进行中，项目已锁定' : status?.modification?.owner === 'codex' ? 'Codex 正在修改' : status?.modification?.owner === 'user' ? '用户正在编辑' : '');
  const historySegment = segments.find(segment => segment.id === audioHistory);
  const orderWidth = Math.max(compact ? 36 : 40, 20 + String(status?.snapshot.segments.length ?? 0).length * 8);
  const actionReason = disabled ? (segmentDetail.acquiring ? '正在取得修改权' : composing ? '正在输入法选词' : lock || (serviceConnectionError ? '服务连接已断开' : !status ? '正在连接项目' : '请先结束编辑或等待项目解除占用')) : '';
  const scriptLock = segmentDetail.canStart() ? '' : actionReason || lock || '暂不能编辑文案';
  const actionsFor = (segment: Segment) => segmentActions({ segment, segments: status?.snapshot.segments ?? [], checkedIds: selectedIds, speech, speechFailed, check: recordingCheck(segment.id), reason: actionReason, draftText: segmentDetail.draft?.id === segment.id ? segmentDetail.draft.text : undefined });
  const pauseInput = useRef<HTMLInputElement>(null);
  const closePause = () => focusReturns.close(returnFocus.current.pause, () => setPauseEditor(null));
  const savePause = () => {
    if (!pauseEditor || disabled) return;
    const draft = pauseEditor;
    const value = draft.value.trim();
    const seconds = pauseSecondsSchema.safeParse(/^[+-]?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value) ? Number(value) : NaN);
    if (!seconds.success) {
      setPauseEditor({ ...draft, error: seconds.error.issues[0]?.message });
      pauseInput.current?.select();
      return;
    }
    void segmentDetail.perform(savedTarget => editing.save('segments', { acquire: true }, async (token, action) => {
      const result = await modifyUserBatch(panelServiceUrl(), { changes: [{ kind: 'pause', expected: savedTarget(draft.expected), seconds: seconds.data }] }, token, action.signal);
      action.apply(() => setStatus(result.status));
      if (result.summary.applied !== 1) throw new Error(result.results[0]?.message ?? '停顿未保存');
      action.apply(closePause);
    }, cause => setPauseEditor(previous => previous && { ...previous, error: cause.message })));
  };
  const checkedAction = status?.snapshot.segments[0] ? actionsFor(status.snapshot.segments[0]).deleteChecked : undefined;
  const stopAudio = () => { audioPlayer.current?.pause(); setPlaying(null); setInlineAudio(null); };
  const visualControls = {
    assets: status?.snapshot.assets ?? [],
    connected: !serviceConnectionError,
    trayId, toggleTray: (id: string) => setTrayId(current => current === id ? null : id),
    preview: (assetId: string, trigger: HTMLButtonElement) => { rememberOrigin(trigger, 'preview'); reportOperation('preview'); setPreview(assetId); },
    rename: openAssetRename,
    associate: (id: string, trigger: HTMLElement) => { rememberOrigin(trigger, 'video'); void openVideoEditor(id); },
    unlink: (segment: Segment, index = 0) => { void segmentDetail.perform(savedTarget => { const expected = savedTarget(segment); const assetIds = segmentMaterials(expected).filter((_, i) => i !== index); return organize({ changes: [{ kind: 'materials', expected, assetIds }] }); }); },
  };
  const availableAssets = videoEditor ? status?.snapshot.assets.filter(asset => !segmentMaterials(videoEditor.segment).includes(asset.id)) : undefined;
  const openRowMenu = (segment: Segment) => {
    const targets = segmentTargets(segments, grid.current?.getSelectedRows().map(item => item.id) ?? [], segment.id);
    menuRestore.current = true;
    rowMenu?.origin.cancel();
    const origin = focusReturns.captureSegment({ id: segment.id, column: 'text' }, { fallback: 'menu' });
    setRowMenu({ anchor: structuredClone(segment), targets: structuredClone(targets), expectedIds: segments.map(item => item.id), origin });
  };
  const draft = segmentDetail.draft;
  const inlineEditor = draft && {
    segmentId: draft.id,
    editor: <TextEditor key={draft.id} value={draft.text}
      readOnly={segmentDetail.saving || (draft.phase === 'blocked' && !draft.composing)}
      activate={() => segmentDetail.activate(draft.target)}
      change={value => navigationView.current?.change(value)} commit={mode => navigationView.current?.save(mode)}
      composition={(active, text) => { const view = navigationView.current; if (view?.draft?.target === draft.target) view.composition(active, text); }}
      discard={() => navigationView.current?.discard()} onVisibilityChange={setDraftVisible} />,
  };
  const columns: ColDef<Segment>[] = [
    { headerName: '序号', field: 'order', width: orderWidth, cellClass: 'px-0!', headerClass: 'px-0! [&_.ag-header-cell-label]:justify-center!', cellRenderer: SegmentOrderCell,
      cellRendererParams: { suppressMouseEventHandling: cellControlMouse, actionsFor, drag, segmentEditingBusy: segmentEditingBusy || !!speechLock } },
    { headerName: '文案', field: 'text', flex: 1, minWidth: compact ? 54 : 116, autoHeight: true, cellClass: compact ? 'px-px!' : 'px-1!', headerClass: compact ? 'px-1!' : 'px-2!',
      cellRenderer: SegmentScriptCell,
      cellRendererParams: { query: searchOpen ? query : '', activeId: activeMatch, speechLock: scriptLock,
        suppressMouseEventHandling: cellControlMouse },
      suppressKeyboardEvent: params => {
        if ((params.event.target as HTMLElement).closest('textarea, input')) return true;
        if ((params.event.target as HTMLElement).closest('button')) return cellControlKeyboard(params);
        return ['Enter', 'F2', 'Backspace', 'Delete'].includes(params.event.key) || params.event.key.length === 1;
      } },
    { headerName: '配音', colId: 'speech', width: speechWidth, cellClass: compact ? 'px-px!' : 'px-1!', headerClass: compact ? 'px-1!' : 'px-2!', cellRenderer: SegmentSpeechCell,
      cellRendererParams: { actionsFor, segmentEditingBusy, playing, listening: inlineAudio, player: audioPlayer, stop: stopAudio,
        generate: requestSpeech, listen: toggleAudio, suppressMouseEventHandling: cellControlMouse,
        editPause: (expected: Segment, trigger: HTMLElement) => { rememberOrigin(trigger, 'pause'); setPauseEditor({ expected, value: String(expected.pause) }); },
        history: (id: string, trigger: HTMLElement) => { rememberOrigin(trigger, 'history'); setAudioHistory(id); } } },
    { headerName: narrow ? '素材' : '画面素材', colId: 'materials', width: narrow ? 46 : compact ? 66 : layout === 'medium' ? 112 : 128, cellClass: compact ? 'px-px!' : 'px-1!', headerClass: compact ? 'px-1!' : 'px-2!', cellRenderer: SegmentMaterialsCell,
      cellRendererParams: { ...visualControls, actionsFor, segmentEditingBusy, suppressMouseEventHandling: cellControlMouse } },
    { headerName: '预览', colId: 'preview', width: layout === 'wide' ? 88 : narrow ? 36 : 40, pinned: 'right', lockPinned: true, cellClass: 'px-0!', headerClass: 'px-1!', headerComponent: SegmentPreviewHeader, cellRenderer: SegmentPreviewCell,
      cellRendererParams: { showLabel: layout === 'wide', previews: visualPreviews, previewCheck, connected: !serviceConnectionError, suppressMouseEventHandling: cellControlMouse,
        play: (task: ExportTask, trigger: HTMLButtonElement) => { rememberOrigin(trigger, 'preview'); reportOperation('preview'); setComposedPreview(task); } } },
  ];
  const matchCount = activeMatch ? `${matchedIds.indexOf(activeMatch) + 1} / ${matchedIds.length}` : '';
  const searchStatus = !query ? '输入文案查找' : !matchedIds.length ? '无匹配片段' : activeMatch ? `第 ${matchCount} 个匹配片段` : `${matchedIds.length} 个匹配片段，点击下一个定位`;
  const projectPath = status?.snapshot.project.directory.split(/[/\\]/).filter(Boolean) ?? [];
  // 工作空间绑定的服务将项目固定在工作空间下的 clapgrid/。
  const projectName = projectPath.at(window.location.pathname.startsWith('/binding/') ? -2 : -1) ?? '口播片段';
  const projectLabel = projectStyle ? `${projectName} · ${projectStyle.id}` : projectName;
  const projectTitle = projectStyle?.summary ? `${projectLabel}\n${projectStyle.summary}` : projectLabel;
  const missingStyle = '未设置项目风格，暂不能导出';
  const versionIssue = panelCompatibility(buildIdentity, status?.buildIdentity, status?.activePanelIdentity);
  const versionMismatch = versionIssue === '版本不一致，请更新插件并重新打开';
  const rendered = useTableVisibility(gridElement, !segments.length);
  useEffect(() => {
    const viewport = gridElement.current?.querySelector<HTMLElement>('.ag-grid-viewport');
    if (!viewport) return;
    const scrollbar = gridElement.current?.querySelector<HTMLElement>('.ag-body-vertical-scroll-viewport');
    // 宿主隐藏面板时可能短暂放大视口。只还原浏览器压到表尾的滚动量，用户滚动后不再还原。
    let top = viewport.scrollTop;
    let clamped: number | undefined;
    const remember = () => {
      if (viewport.scrollTop === clamped) return;
      top = viewport.scrollTop;
      clamped = undefined;
    };
    const resize = () => {
      const limit = viewport.scrollHeight - viewport.clientHeight;
      if (viewport.scrollTop === clamped) viewport.scrollTop = top;
      // 同一帧内连续缩放时，AG Grid 的独立滚动条可能稍后把旧上限写回已恢复的表尾。
      if (scrollbar && top === limit && viewport.scrollTop === top && scrollbar.scrollTop < top) {
        scrollbar.scrollTop = top;
      }
      clamped = limit < top && viewport.scrollTop === limit ? limit : undefined;
    };
    viewport.addEventListener('scroll', remember);
    window.addEventListener('resize', resize);
    return () => {
      viewport.removeEventListener('scroll', remember);
      window.removeEventListener('resize', resize);
    };
  }, [segments.length]);
  const tableState = serviceConnectionError || error || versionMismatch ? 'error' : !status ? 'loading' : selectionState.includes('断开') ? 'disconnected'
    : selectionState !== '勾选已同步' || panelRestore || dataVersion !== connectionVersion ? 'connecting' : rendered;
  const hasDraft = !!(segmentDetail.draft || paste || assetRename || pauseEditor || videoEditor || exportSettingsOpen || editState.busy);
  return <main data-clapgrid-table={tableState}
    data-project-id={status?.snapshot.project.id} data-instance-id={status?.instanceId} data-draft={hasDraft}
    style={{ '--project-status-height': `${footerHeight}px` } as import('react').CSSProperties} className="relative mx-auto flex h-dvh min-w-0 max-w-[1600px] flex-col gap-1 px-4 py-3 pb-2 max-[600px]:p-2 max-[450px]:px-1">
    <header className="relative mb-1 flex min-h-8 flex-none flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <div className="flex min-w-0 flex-1 items-center gap-2 max-[600px]:basis-full">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs max-[721px]:hidden"><VideoIcon aria-hidden className="size-5" /></span>
        <h1 className="m-0 flex min-w-0 max-w-full items-center text-lg leading-tight font-semibold" title={projectTitle}>
          <span className="min-w-0 truncate">{projectName}</span>
          {projectStyle && <>
            <span aria-hidden className="shrink-0 whitespace-pre">{' · '}</span>
            <Button variant="link" size="sm" className="min-w-0 max-w-[80%] px-1 text-sm hover:bg-row-selected aria-expanded:bg-row-selected"
              aria-haspopup="dialog" aria-expanded={detail === 'style'} onClick={event => openDetail('style', event.currentTarget)}>
              <span className="truncate">{projectStyle.id}</span><ChevronDownIcon aria-hidden className="size-3" />
            </Button>
          </>}
        </h1>
        {status && !projectStyle && <span id="project-style" title="请在聊天中让 Codex 设置项目风格，再导出全片" className="shrink-0 rounded-md bg-warning-surface px-2 py-1 text-xs text-warning inset-ring inset-ring-warning/15">{missingStyle}</span>}
      </div>
      {searchOpen && <section id="segment-search" className="absolute right-0 top-full z-30 mt-2 flex h-10 w-[424px] max-w-[calc(100%-38px)] max-[400px]:max-w-full items-center gap-1 rounded-lg border border-solid border-input bg-background px-1 shadow-lg max-[361px]:gap-0" role="dialog" aria-modal="false" aria-label="查找口播片段"
        onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); closeSearch(); } }}>
        <Input className="h-8 flex-1 border-transparent bg-muted px-2 shadow-none focus-visible:border-transparent" ref={searchInput} aria-label="查找文案" placeholder="查找文案" value={query}
          onChange={event => { setQuery(event.target.value); locate(event.target.value, 1, true); }}
          onKeyDown={event => { if (!event.nativeEvent.isComposing && event.key === 'Enter') { event.preventDefault(); locate(query, event.shiftKey ? -1 : 1); } }} />
        {query && <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="清空查找" title="清空查找"
          onClick={() => { setQuery(''); locate('', 1, true); searchInput.current?.focus(); }}><CrossCircledIcon aria-hidden /></Button>}
        <span className={`px-1 text-xs whitespace-nowrap tabular-nums ${query && !matchedIds.length ? 'text-warning' : 'text-primary'}`} role="status" aria-label={searchStatus} title={searchStatus}>
          {query && (matchCount || (matchedIds.length ? `${matchedIds.length} 个匹配` : searchStatus))}
        </span>
        <div className="flex flex-none items-center border-l border-input pl-1">
          <Button variant="ghost" size="icon-sm" aria-label="上一个" title="上一个（Shift+Enter）" disabled={!matchedIds.length} onClick={() => locate(query, -1)}><ChevronUpIcon aria-hidden /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="下一个" title="下一个（Enter）" disabled={!matchedIds.length} onClick={() => locate(query, 1)}><ChevronDownIcon aria-hidden /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="关闭查找" title="关闭查找（Esc）" onClick={closeSearch}><Cross2Icon aria-hidden /></Button>
        </div>
      </section>}
      <div className="flex flex-none items-center gap-2 max-[721px]:gap-1 max-[600px]:w-full">
        <Button size="sm" aria-label="新增口播片段" className={`max-[800px]:has-[>svg]:px-2 disabled:pointer-events-auto ${segmentEditingBusy ? 'disabled:opacity-100' : ''}`} disabled={disabled} title={actionReason} onClick={() => { void addSegment(); }}><PlusIcon aria-hidden /><span>新增<span className="max-[321px]:hidden">口播片段</span></span></Button>
        <Button variant="ghost" size="sm" className="aria-expanded:bg-row-selected aria-expanded:text-primary max-[800px]:has-[>svg]:px-2" ref={tableFallback}
          title="查找文案（Ctrl+F / ⌘F）" aria-keyshortcuts="Control+f Meta+f" aria-expanded={searchOpen} aria-controls="segment-search"
          onClick={() => { if (searchOpen) searchInput.current?.select(); else { setSearchOpen(true); locate(query, 1, true); } }}><MagnifyingGlassIcon aria-hidden className="min-[600px]:max-[721px]:hidden max-[361px]:hidden" />查找</Button>
        <Button variant="outline" size="sm" title={status && !projectStyle ? missingStyle : '导出全片，查找与勾选不改变范围'} className="disabled:pointer-events-auto max-[800px]:has-[>svg]:px-2 max-[600px]:ml-auto" disabled={!status?.snapshot.projectStyle || !!error || exports.busy || !exports.exports || exports.exports.locked} aria-describedby={status && !projectStyle ? 'export-scope project-style' : 'export-scope'} onClick={() => { void exports.run(); }}><UploadIcon aria-hidden className="min-[600px]:max-[721px]:hidden max-[361px]:hidden" />导出全片</Button>
        <Button variant="ghost" size="icon-sm" ref={moreButton} aria-label="更多" title="更多操作" aria-haspopup="dialog" aria-expanded={detail === 'more'} onClick={event => openDetail('more', event.currentTarget)}><DotsHorizontalIcon aria-hidden /></Button>
      </div>
      {speechLock && <p role="status" className="m-0 basis-full rounded-md bg-muted px-2 py-1 text-sm text-foreground">{speechLock}</p>}
    </header>
    <p id="export-scope" className="sr-only">全片导出：查找与勾选不改变范围</p>
    {detail === 'style' && projectStyle && <ProjectStylePanel key={projectStyle.styleId} style={projectStyle} onClose={closeDetail} restoreFocus={returnFocus.current.detail} />}
    {detail === 'more' && <DetailPanel title="更多操作" className="w-[360px] gap-2 p-4" onClose={closeDetail} restoreFocus={returnFocus.current.detail}>
      <div className="flex flex-col gap-1 border-t border-input pt-2 [&_button]:h-10 [&_button]:justify-start [&_button]:gap-3 [&_button]:px-2 [&_button>svg:first-child]:text-primary [&_button>svg:last-child]:text-muted-foreground">
        <Button variant="ghost" className="disabled:pointer-events-auto" disabled={disabled} title={actionReason} onClick={() => setDetail('paste')}><ClipboardIcon aria-hidden />粘贴多行文案<ChevronRightIcon className="ml-auto" aria-hidden /></Button>
        <Button variant="ghost" disabled={!speech || speechFailed} onClick={() => setDetail('voice')}><SpeakerLoudIcon aria-hidden />声音设置<ChevronRightIcon className="ml-auto" aria-hidden /></Button>
        <Button variant="ghost" disabled={!status || !!serviceConnectionError} onClick={() => { rememberOrigin(moreButton.current!, 'settings'); closeDetail(); setExportSettingsOpen(true); }}><GearIcon aria-hidden />导出设置<ChevronRightIcon className="ml-auto" aria-hidden /></Button>
        <Button variant="ghost" onClick={() => setDetail('tasks')}><ListBulletIcon aria-hidden />任务记录<ChevronRightIcon className="ml-auto" aria-hidden /></Button>
      </div>
    </DetailPanel>}
    {detail === 'voice' && speech && <VoicePanel speech={speech} disabled={disabled || speechFailed} reason={speechFailed ? '配音核对失败，正在自动重试。' : actionReason} busy={editState.busy}
      error={operationErrors.voice} onChange={voice => { void changeVoice(voice); }}
      onClose={closeDetail} restoreFocus={returnFocus.current.detail} />}
    {detail === 'tasks' && <DetailPanel title="任务记录" closeLabel="关闭任务记录" className="w-[600px]" onClose={closeDetail} restoreFocus={returnFocus.current.detail}>
      <div className="space-y-4">
        <TaskDetails speechCheck={speechCheck} previewCheck={previewCheck} progress={progress} speechProblems={speechProblems} exportProblems={exportProblems} exportTasks={exportTasks} visualPreviews={visualPreviews}
          segments={segments} cancel={id => { void exports.run(id); }} cancelBusy={exports.busy}
          errors={[operationErrors.speech, exports.operationError, exports.connectionError].filter((message): message is string => !!message)}
          retry={requestSpeech} retryReason={segment => actionsFor(segment).generate.reason} />
      </div>
    </DetailPanel>}
    {detail === 'paste' && <PastePanel value={paste} busy={editState.busy} reason={actionReason}
      error={operationErrors.project ?? ''} onChange={setPaste}
      onSubmit={() => { void segmentDetail.perform(() => organize({ changes: [{ kind: 'paste', text: paste }] })); }}
      onClose={closeDetail} restoreFocus={returnFocus.current.detail} />}
    {exportSettingsOpen && status && !serviceConnectionError && <ExportSettingsPanel restoreFocus={returnFocus.current.settings} editing={editing} status={status} onStatus={setStatus} onError={message => reportOperation('settings', message)} onClose={() => focusReturns.close(returnFocus.current.settings, () => setExportSettingsOpen(false))} />}
    {inlineAudio && <audio ref={audioPlayer} key={inlineAudio.url} src={inlineAudio.url} autoPlay onPlay={() => setPlaying(inlineAudio.taskId)} onPause={() => setPlaying(null)} onEnded={() => { setPlaying(null); setInlineAudio(null); }} onError={audioError} />}
    <AlertDialog open={!!speechRetry} onOpenChange={open => { if (!open) closeSpeechRetry(); }}>
      <AlertDialogContent onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current.retry(); }}>
        <AlertDialogTitle>重试配音？</AlertDialogTitle>
        <AlertDialogDescription className="rounded-md bg-warning-surface p-3 text-warning">上次配音结果未知，可能已计费。请核对任务记录后决定是否重新提交。</AlertDialogDescription>
        <div className="flex justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel><Button disabled={disabled} onClick={() => { closeSpeechRetry(); if (speechRetry) void generateSpeech(speechRetry.segmentId, speechRetry); }}>确认重试</Button></div>
      </AlertDialogContent>
    </AlertDialog>
    {audioHistory && <AudioHistoryPanel check={speechCheck} segmentId={audioHistory} order={historySegment?.order} speech={speech} retry={trigger => requestSpeech(audioHistory, trigger)} retryReason={historySegment ? actionsFor(historySegment).generate.reason : '片段已删除'} onClose={() => focusReturns.close(returnFocus.current.history, () => setAudioHistory(null))} restoreFocus={returnFocus.current.history} />}
    {pauseEditor && <DetailPanel title="开口前停顿" className="w-[400px]" description={pauseEditor.error ? undefined : `片段 ${pauseEditor.expected.order} · 0～5 秒，最多两位小数`} closeDisabled={segmentEditingBusy} onClose={closePause} restoreFocus={returnFocus.current.pause}
      footer={<>
        <Button variant="outline" disabled={segmentEditingBusy} onClick={closePause}>取消</Button>
        <Button type="submit" form="pause-form" disabled={disabled}>保存</Button>
      </>}>
      {pauseEditor.error && <p id="pause-error" role="alert" className="m-0 text-sm leading-5 text-destructive">{pauseEditor.error}</p>}
      <form id="pause-form" onSubmit={event => { event.preventDefault(); savePause(); }}>
        <label className="flex flex-col gap-1">停顿秒数<Input ref={pauseInput} autoFocus onFocus={event => event.currentTarget.select()} inputMode="decimal" value={pauseEditor.value} disabled={disabled} aria-invalid={!!pauseEditor.error} aria-describedby={pauseEditor.error ? 'pause-error' : undefined} onChange={event => setPauseEditor({ ...pauseEditor, value: event.target.value, error: undefined })} /></label>
      </form>
    </DetailPanel>}
    {assetRename && <DetailPanel title="重命名素材" className="w-[440px]" restoreWithinLayer closeDisabled={editState.busy} onClose={cancelAssetRename} restoreFocus={returnFocus.current.video}
      footer={<>
        <Button variant="outline" disabled={editState.busy} onClick={cancelAssetRename}>取消</Button>
        <Button disabled={editState.busy || !canRename} onClick={saveAssetRename}>{editState.busy ? '正在保存…' : '保存名称'}</Button>
      </>}>
      <label className="flex min-w-0 flex-col gap-1">素材名称<Input autoFocus aria-label="素材名称" maxLength={255} aria-invalid={!!renameError} aria-describedby={renameError ? 'rename-error' : undefined} value={assetRename.name} disabled={editState.busy}
        onFocus={event => {
          const input = event.currentTarget;
          const dot = input.value.lastIndexOf('.');
          input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
        }}
        onChange={event => setAssetRename({ ...assetRename, name: event.target.value })}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); saveAssetRename(); } }} /></label>
      {renameError && <p id="rename-error" role="alert" className="m-0 text-xs text-destructive">{renameError}</p>}
      <p className="m-0 text-xs text-muted-foreground">所有引用此素材的片段都会同步更新名称。</p>
    </DetailPanel>}
    {videoEditor && <DetailPanel title="添加画面素材" description={`片段 ${videoEditor.segment.order} · ${availableAssets?.length ? '选择项目素材或填写本地文件路径。' : '填写本地文件路径。'}`} restoreWithinLayer className="w-[520px]" onClose={cancelVideo} restoreFocus={returnFocus.current.video}
      footer={<>
        <Button variant="outline" onClick={cancelVideo}>取消</Button>
        <Button type="submit" form="material-form" disabled={editState.busy || (!videoEditor.sourcePath.trim() && !videoEditor.assetId)}>{editState.busy ? '正在处理…' : '加入本句'}</Button>
      </>}>
      <form id="material-form" className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); void saveVideo(); }}>
        {!!availableAssets?.length && <label className="flex min-w-0 flex-col gap-1">从项目素材选取
          <NativeSelect aria-label="项目素材" value={videoEditor.assetId} disabled={editState.busy}
            onChange={event => setVideoEditor({ ...videoEditor, assetId: event.target.value, sourcePath: '' })}>
            <option value="">请选择素材</option>
            {availableAssets.map(asset => <option key={asset.id} value={asset.id}>{asset.kind === 'image' ? '图片' : '视频'} · {asset.name}</option>)}
          </NativeSelect>
        </label>}
        <label className="flex min-w-0 flex-col gap-1">从本地添加图片或视频
          <Input aria-label="本地素材绝对路径" value={videoEditor.sourcePath} disabled={editState.busy}
            onChange={event => setVideoEditor({ ...videoEditor, sourcePath: event.target.value, assetId: '' })} placeholder="粘贴 PNG、JPEG 或视频的完整路径" />
        </label>
        <p className="text-xs text-muted-foreground">只复制指定文件，保留原件。素材的出现时间和位置由 Codex 编排。</p>
      </form>
    </DetailPanel>}
    {preview && <DetailPanel title={previewAsset?.kind === 'image' ? '图片原件' : '视频原件'} label={previewAsset?.kind === 'image' ? '图片原件' : '视频原件'} restoreWithinLayer closeLabel="关闭预览" closeRef={previewClose} description={previewAsset?.name} className="w-[840px] max-h-[90dvh]" onClose={() => focusReturns.close(returnFocus.current.preview, () => setPreview(null))} restoreFocus={returnFocus.current.preview}>
      {previewAsset?.kind === 'image'
        ? <img className="block max-h-[60dvh] w-full rounded-lg bg-muted object-contain" onError={() => reportOperation('preview', '图片原件不可读取，请检查项目素材文件')} alt={previewAsset?.name ?? '图片原件'} src={`${panelServiceUrl()}/api/media/${preview}/original`} />
        : <video className="block max-h-[60dvh] w-full shrink-0 rounded-lg bg-ink" key={preview} controls muted autoPlay src={`${panelServiceUrl()}/api/media/${preview}/preview`} onError={() => reportOperation('preview', '原件预览不可用，请检查项目素材文件')} />}
      {previewAsset?.derivation && <MaterialDerivationDetails key={preview} derivation={previewAsset.derivation} assets={status!.snapshot.assets} onOpen={assetId => {
        reportOperation('preview'); setPreview(assetId);
        previewClose.current?.focus();
      }} />}
      {operationErrors.preview && <p role="alert" className="rounded-md bg-error-surface p-2 text-destructive">{operationErrors.preview}</p>}
    </DetailPanel>}
    {composedPreview && <DetailPanel title="片段合成预览" closeLabel="关闭预览" description={previewSegment ? `片段 ${previewSegment.order}` : undefined} className="w-[840px]" restoreWithinLayer onClose={() => focusReturns.close(returnFocus.current.preview, () => setComposedPreview(null))} restoreFocus={returnFocus.current.preview}>
      {composedPreviewStatus?.outputStatus === 'cleaned' ? <p role="status">{composedPreviewStatus.outputMessage}</p> : <>
        {segmentDetail.dirty && segmentDetail.draft?.id === composedPreview.preview?.segmentId && <p role="status">当前预览对应已保存的文案，未包含草稿</p>}
        {composedPreviewStatus?.check && <p role="status">片段合成预览{composedPreviewStatus.check}</p>}
        {stalePreview && <p role="status" className="rounded-md bg-warning-surface p-2 text-warning">相关输入已变化，此预览待更新，请让 Codex 重新制作。</p>}
        <video className="block max-h-[60dvh] w-full shrink-0 rounded-lg bg-ink" ref={composedVideo} controls autoPlay src={composedPreview.output?.previewUrl ?? composedPreview.output?.url} onError={() => reportOperation('preview', '片段合成预览不可播放，请检查任务结果')} />
      </>}
      {operationErrors.preview && <p role="alert" className="rounded-md bg-error-surface p-2 text-destructive">{operationErrors.preview}</p>}
    </DetailPanel>}
    {deleteTargets && <DeleteConfirm targets={deleteTargets.targets} draft={segmentDetail.draft} disabled={disabled} lock={actionReason}
      onClose={() => focusReturns.close(deleteTargets.origin, () => setDeleteTargets(null))} restoreFocus={deleteTargets.origin}
      onConfirm={() => {
        if (disabled || editing.getState().busy) return;
        const request = deleteTargets;
        // 结果先落到表格，再关闭并按稳定身份恢复；避免返回即将删除的旧 DOM。
        void segmentDetail.perform(savedTarget => organize({ changes: request.targets.map(expected => ({ kind: 'delete', expected: savedTarget(expected) })) })).finally(() => {
          focusReturns.close(request.origin, () => setDeleteTargets(current => current === request ? null : current));
        });
      }} />}
    <ContextMenu modal={false} open={rowMenuOpen} onOpenChange={open => {
      if (open) {
        // Radix 还会尝试用长按打开；只有行内允许的 contextmenu 事件有本次范围快照。
        if (rowMenuRequested.current) { rowMenuRequested.current = false; setRowMenuOpen(true); }
      } else if (menuRestore.current && rowMenu) focusReturns.close(rowMenu.origin, () => setRowMenuOpen(false));
      else setRowMenuOpen(false);
    }}>
    <ContextMenuTrigger asChild>
    <div className="segment-grid relative min-h-0 w-full min-w-0 flex-1 rounded-(--radius-panel) bg-background shadow-xs" ref={gridElement} onKeyDownCapture={event => {
      const target = event.target as HTMLElement;
      const id = target.matches('[role="gridcell"]') ? target.closest('[row-id]')?.getAttribute('row-id') : null;
      const segment = id && grid.current?.getRowNode(id)?.data;
      const draft = navigationView.current?.draft;
      if (segment && !event.nativeEvent.isComposing) {
        const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
        if ((key === 'ContextMenu' || (key === 'F10' && shiftKey)) && !target.querySelector('[data-inline-editor]')) {
          event.preventDefault(); event.stopPropagation();
          const bounds = target.getBoundingClientRect();
          target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: bounds.left + 8, clientY: bounds.top + 12 }));
          return;
        }
        if (!shiftKey && !altKey && !ctrlKey && !metaKey && (key === 'Enter' || key === 'F2' || (key === ' ' && !draft))) {
          event.preventDefault(); event.stopPropagation();
          if (!event.repeat) {
            if (key === ' ') {
              const audio = inlineAudio?.segmentId === segment.id ? inlineAudio : segmentSpeech(segment.id, speech).audio;
              if (audio) toggleAudio(audio);
            } else if (!scriptLock) segmentDetail.navigate({ id: segment.id });
          }
          return;
        }
      }
      rowControlTab(event);
    }} onClick={event => {
      const target = event.target as HTMLElement;
      const check = target.closest('.segment-check, .segment-check-header');
      if (check) {
        if (target.closest('.ag-checkbox-input-wrapper')) return;
        const checkbox = check.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (checkbox && !checkbox.disabled) checkbox.click();
        return;
      }
      // AG Grid 异步派发 onCellClicked，可能在随后的 Esc 放弃草稿后才执行切行。
      const cell = target.closest('[role="gridcell"]');
      if (!cell || !event.currentTarget.contains(cell)) return;
      if (target.closest('[data-segment-script]')) {
        const id = cell.closest('[row-id]')?.getAttribute('row-id');
        if (scriptLock || !id) return;
        const viewport = gridElement.current?.querySelector('.ag-grid-viewport');
        const bounds = cell.getBoundingClientRect();
        const index = grid.current?.getRowNode(id)?.rowIndex;
        if (viewport && bounds.height > viewport.clientHeight && bounds.top < viewport.getBoundingClientRect().top && index != null) {
          grid.current?.ensureIndexVisible(index, 'top');
        }
        segmentDetail.navigate({ id, preventScroll: true });
      } else if (segmentDetail.draft && !target.closest('[data-inline-editor], button, input, textarea, select, a, [contenteditable="true"]')) {
        segmentDetail.navigate(null);
      }
    }} onContextMenuCapture={event => {
      const target = event.target as HTMLElement;
      // 序号兼作拖动手柄，仍是本行菜单的入口；其余控件保留自己的右键行为。
      if (!event.currentTarget.contains(target) || !target.closest('[row-id]') || target.closest('[data-inline-editor], input, textarea, select, a, [contenteditable]')
        || (event.button === 2 && target.closest('.segment-check'))
        || (target.closest('button') && !target.closest('[col-id="order"]'))) event.stopPropagation();
    }} onContextMenu={event => {
      const id = (event.target as HTMLElement).closest('[row-id]')?.getAttribute('row-id');
      const segment = id && grid.current?.getRowNode(id)?.data;
      if (!segment) { event.preventDefault(); return; }
      openRowMenu(segment);
      rowMenuRequested.current = true;
      queueMicrotask(() => { rowMenuRequested.current = false; });
    }} onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
      const target = event.target as HTMLElement;
      if (target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], .ag-popup-editor') || editing.getState().editing) return;
      event.preventDefault();
    }}>{drag.indicator}<SegmentEditorContext value={inlineEditor}><AgGridProvider modules={gridModules}><AgGridReact
      animateRows={false} suppressColumnMoveAnimation
      // AG Grid 为覆盖式滚动条绘制 16px，预留这段宽度，避免遮住行末预览。
      scrollbarWidth={reserveScrollbarSpace ? undefined : 16} alwaysShowVerticalScroll
      popupParent={document.body}
      selectionColumnDef={{ headerName: '', width: 36, headerClass: 'segment-check-header', cellClass: 'segment-check' }}
      rowSelection={{ mode: 'multiRow', selectAll: 'all', enableClickSelection: false, enableSelectionWithoutKeys: false }}
      localeText={rowSelectionLabels}
      onSelectionChanged={event => {
        if (panelRestore && ['checkboxSelected', 'rowClicked', 'spaceKey', 'keyboardSelectAll', 'uiSelectAll', 'uiSelectAllFiltered', 'uiSelectAllCurrentPage'].includes(event.source)) {
          panelRestoreCancelled.current = true; setPanelRestore(null);
        }
        synchronizeSelection(event.api.getSelectedRows().map(segment => segment.id));
      }}
      onGridReady={event => { grid.current = event.api; setPanelReadyVersion(version => version + 1); }}
      onModelUpdated={event => {
        const ids: string[] = []; event.api.forEachNodeAfterFilterAndSort(node => { if (node.data) ids.push(node.data.id); });
        setDisplayOrder(previous => previous.join('\0') === ids.join('\0') ? previous : ids);
        if (currentMatch) { const index = event.api.getRowNode(currentMatch)?.rowIndex; if (index != null) searchAnchor.current = index; }
      }}
      getRowId={params => params.data.id}

      rowClass="group/segment" suppressRowHoverHighlight theme={theme} loading={!status && !error} columnDefs={columns} rowData={visibleSegments}
      defaultColDef={{ editable: false, sortable: false, resizable: false, suppressKeyboardEvent: cellControlKeyboard }}
      overlayLoadingTemplate="<span>正在连接本地服务…</span>"
      suppressOverlays={['noRows']} /></AgGridProvider></SegmentEditorContext>
      {(status || error) && !visibleSegments.length && <EmptyProject error={error} reason={actionReason} onPaste={button => openDetail('paste', button)} />}
    </div>
    </ContextMenuTrigger>
    {rowMenu && <RowMenu onCloseAutoFocus={event => {
      event.preventDefault();
      if (menuRestore.current) rowMenu.origin();
    }} onInteractOutside={event => {
      // 点击可聚焦的入口时让位给新操作；点空白处仍回到原行。
      const target = event.detail.originalEvent.target;
      if (target instanceof Element && target.closest('button:not(:disabled), input:not(:disabled), textarea, select, a[href], [tabindex]:not([tabindex="-1"]), [role="gridcell"]')) {
        if (menuRestore.current) rowMenu.origin.cancel();
        menuRestore.current = false;
      }
    }}>
      {(() => {
        const menu = segmentRowMenu(segmentActions({ segment: rowMenu.anchor, segments: rowMenu.targets, checkedIds: rowMenu.targets.map(item => item.id), reason: actionReason }), rowMenu.anchor.order);
        return <><div className="mx-1 mb-1 border-b border-input px-1 py-1.5 text-xs font-medium text-muted-foreground">{menu.scope}</div>
          {menu.items.map(item => <ContextMenuItem key={item.key} variant={item.key === 'delete' ? 'destructive' : 'default'} aria-label={item.label} aria-description={item.reason || undefined} disabled={!item.enabled} title={item.reason} onSelect={() => { if (item.key === 'delete') requestDelete(); else void insertRelative(item.key); }}>
            {item.key === 'delete' ? <TrashIcon aria-hidden /> : item.key === 'before' ? <ArrowUpIcon aria-hidden /> : <ArrowDownIcon aria-hidden />}
            <span>{item.label}{item.reason && <span className="block text-xs text-muted-foreground">{item.reason}</span>}</span>
          </ContextMenuItem>)}</>;
      })()}
    </RowMenu>}
    </ContextMenu>
    {segmentDetail.draft && segmentDetail.deleted && deletedDraftOpen && <DetailPanel title="已删除片段的草稿" onClose={() => focusReturns.close(returnFocus.current.draft, () => setDeletedDraftOpen(false))} restoreFocus={returnFocus.current.draft}><section aria-label="已删除片段的草稿" className="flex min-h-0 max-h-[45dvh] flex-col gap-2 overflow-y-auto rounded-md border border-solid border-input p-3 [&>textarea]:shrink-0 [&>button]:shrink-0">
      <p className="m-0 text-sm">片段已删除，草稿仍可选中复制；无法保存到已删除片段。</p>
      <textarea aria-label="已删除片段的文案草稿" readOnly value={segmentDetail.draft.text} className="min-h-20 rounded-md border border-solid border-input p-2 text-base" />
      <Button variant="outline" onClick={() => { void navigator.clipboard.writeText(segmentDetail.draft!.text).catch(cause => failed(cause)); }}>复制草稿</Button>
      <Button variant="outline" onClick={() => { void segmentDetail.discard(); setDeletedDraftOpen(false); }}>放弃草稿</Button>
    </section></DetailPanel>}
    <footer ref={statusFooter} className="relative flex-none pt-1 text-xs text-muted-foreground [&_button]:px-2 [&_button]:text-xs [&_p]:m-0 [&_p]:wrap-anywhere" aria-label="项目状态">
      {segmentDetail.acquiring && <span role="status" className="pointer-events-none absolute right-2 bottom-full z-10 rounded bg-background px-1 shadow-sm">正在取得修改权</span>}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-[600px]:gap-x-1">
        {selectedIds.length > 0 && <>
          <span className="flex-none rounded-md bg-row-selected px-2 py-1 font-medium text-primary tabular-nums" aria-label="勾选范围" aria-live="polite">已勾选 {selectedIds.length} 条</span>
          <Button variant="ghost" size="sm" onClick={() => grid.current?.deselectAll()}>清空勾选</Button>
          <Button variant="ghost" size="sm" className={`text-destructive hover:bg-error-surface hover:text-destructive ${segmentEditingBusy ? 'disabled:opacity-100' : ''}`} disabled={!checkedAction?.enabled} title={checkedAction?.reason} onClick={event => {
            if (!status) return;
            setDeleteTargets({ targets: structuredClone(segments.filter(item => checkedAction?.ids.includes(item.id))), origin: focusReturns.capture(event.currentTarget) });
          }}><TrashIcon aria-hidden className="max-[481px]:hidden" />删除已勾选</Button>
        </>}
        {footerDraftStatus && <span data-save-status role="status" className={segmentDetail.draftError || segmentDetail.deleted ? 'text-destructive' : undefined}>{footerDraftStatus}</span>}
        {segmentDetail.notice && <span role="status">{segmentDetail.notice}</span>}
        {showDraftRecovery && <Button aria-label="回到草稿" className="text-primary" variant="outline" size="sm" onClick={event => {
          if (segmentDetail.deleted) { rememberOrigin(event.currentTarget, 'draft'); setDeletedDraftOpen(true); }
          else segmentDetail.returnToDraft();
        }}>回到草稿</Button>}
        {segmentDetail.draft && segmentDetail.draftError && !segmentDetail.deleted && <>
          {segmentDetail.draft.phase !== 'blocked' && <Button variant="ghost" size="sm" disabled={composing || segmentDetail.saving || bindingUnavailable} className="bg-row-selected text-primary" onClick={segmentDetail.saveAndExit}>保存并退出</Button>}
          <Button variant="ghost" size="sm" onClick={() => { void navigator.clipboard.writeText(segmentDetail.draft!.text).catch(failed); }}>复制草稿</Button>
          <Button variant="ghost" size="sm" disabled={composing || segmentDetail.saving} className="text-destructive hover:text-destructive" onClick={segmentDetail.discard}>放弃草稿</Button>
        </>}
        {progress.length > 0 && <span role="status" className="rounded-md bg-row-selected px-2 py-1 font-medium text-running tabular-nums">{progress.map(task => task.label).join(' · ')}</span>}
        <div className={`flex min-w-0 grow items-center justify-between gap-1 ${speechProblems.length ? 'basis-full' : ''}`}>
          <div role="status" className="min-w-0">
            {speechProblems.length > 0 && <Button variant="ghost" size="sm" className="min-w-8 max-w-full text-destructive hover:text-destructive" onClick={event => openDetail('tasks', event.currentTarget)}>
              <span className="truncate">配音异常 {speechProblems.length} 项{speechProblems.some(({ task }) => task.state === 'unknown') ? ' · 结果未知，可能已计费' : ' · 生成失败'}</span>
            </Button>}
          </div>
          <Button variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={event => openDetail('tasks', event.currentTarget)}><ListBulletIcon aria-hidden />任务详情</Button>
        </div>
      </div>
      {panelNeedsRefresh(buildIdentity, status?.activePanelIdentity) && <p className="flex items-center gap-2 pt-1" role="status">
        <span>{panelBusy ? '新版面板已准备，当前编辑或播放结束后可刷新。' : '新版面板已准备。'}</span>
        <Button variant="outline" size="sm" disabled={panelBusy} onClick={() => { void refreshPanel(); }}>刷新面板</Button>
      </p>}
      {speechFailed && <p role="status" className="text-warning">配音核对失败，正在自动重试。</p>}
      {previewFailed && <p role="status" className="text-warning">片段合成预览核对失败，正在自动重试。</p>}
      {panelUpdateError && <p role="alert">{panelUpdateError}</p>}
      {versionMismatch && <p role="alert" className="text-destructive">{versionIssue}</p>}
      {(error || segmentDetail.draftError || Object.values(operationErrors).some(Boolean) || exports.connectionError || exports.operationError || exportProblems.length > 0 || selectionState.includes('断开')) && <div className="mt-1 max-h-[22dvh] overflow-auto rounded-md border-l-2 border-destructive bg-error-surface px-3 py-1.5 leading-5 text-destructive" aria-label="操作异常">
        {error && <p role="alert">{error}</p>}
        {segmentDetail.draftError && <p role="alert">{segmentDetail.draftError}</p>}
        {Object.entries(operationErrors).filter(([, message]) => message).map(([kind, message]) => <p key={kind} role="alert">{message}</p>)}
        {exports.connectionError && <p role="alert">{exports.connectionError}</p>}
        {exports.operationError && <p role="alert">{exports.operationError}</p>}
        {exportProblems.length > 0 && <p role="alert">导出或合成异常 {exportProblems.length} 项，请查看任务详情</p>}
        {selectionState.includes('断开') && <p role="alert">{selectionState} <Button variant="outline" size="sm" className="border-input text-foreground px-1.5 py-0.5 text-xs" onClick={() => setConnectionVersion(version => version + 1)}>重新连接勾选</Button></p>}
      </div>}
    </footer>
  </main>;
}
