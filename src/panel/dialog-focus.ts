import { flushSync } from 'react-dom';
import type { GridApi } from 'ag-grid-community';
import type { Segment } from '../shared/contracts.js';

type Grid = () => GridApi<Segment> | null;
type ElementRef = () => HTMLElement | null;
type Destination = { id: string; column?: string; entry?: string };
type Origin = Partial<Destination> & { index: number; trigger?: HTMLElement; parent?: HTMLElement };
export type FocusIntent = { valid: () => boolean };
export type FocusReturn = (() => void) & { cancel: () => void };
type ReturnOptions = { fallback?: 'segment' | 'menu'; preventScroll?: boolean; replacementColumn?: string };

const layers = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')]
  .filter(layer => layer.dataset.state !== 'closed' && available(layer));
const available = (element: HTMLElement | null | undefined): element is HTMLElement => !!element?.isConnected
  && !element.matches(':disabled, [aria-disabled="true"]') && !element.closest('[hidden], [inert], [aria-hidden="true"]')
  && !!element.getClientRects().length && getComputedStyle(element).visibility === 'visible';
const focus = (element: HTMLElement | null | undefined) => {
  if (!available(element)) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
};

/** 共享面板切换保留交接来源；片段子流程结束由来源处理父层及最上层返回。 */
export function restorePanelFocus(restore: () => void, withinLayer = false) {
  const top = layers().at(-1);
  if (top) {
    if (withinLayer) restore();
    if (!top.contains(document.activeElement) || !available(document.activeElement as HTMLElement)) focus(top);
  } else if (document.activeElement === document.body || !available(document.activeElement as HTMLElement)) restore();
  else (restore as Partial<FocusReturn>).cancel?.();
}

/** 片段流程的来源独立于待执行返回；用户新操作只取消旧意图，不删除父流程来源。 */
export function segmentFocusCoordinator(grid: Grid, fallback: { search: ElementRef; table: ElementRef; more: ElementRef }) {
  let epoch = 0;
  let present = true;
  const preparations = new WeakMap<() => void, () => void>();
  const contexts = new WeakMap<() => void, () => boolean>();
  let pending: (() => void) | undefined;
  const cancelPending = () => { epoch++; pending?.(); pending = undefined; };
  const intent = (origin?: () => void): FocusIntent => {
    const current = epoch;
    const startedPresent = present;
    return { valid: () => startedPresent && present && epoch === current && (!origin || (contexts.get(origin)?.() ?? false)) };
  };
  const listen = () => {
    // 不观察控件 focus/blur 和普通 scroll：卸载、轮询、恢复自身也会产生这些事件。
    const events = ['pointerdown', 'keydown', 'beforeinput', 'input', 'wheel', 'touchmove'] as const;
    const interaction = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        // 忙态可以忽略 Escape；长按保存键也不应撤销第一次保存请求的焦点交接。
        const repeatedSave = event.repeat && event.target instanceof HTMLTextAreaElement
          && ((event.key === 'Enter' && (event.ctrlKey || event.metaKey || event.altKey))
            || (event.target.closest('[data-inline-editor]') && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))));
        if (event.key === 'Escape' || repeatedSave) return;
      }
      cancelPending();
    };
    const leave = () => { present = false; cancelPending(); };
    const enter = () => { present = true; cancelPending(); };
    const visibility = () => { present = document.visibilityState !== 'hidden'; cancelPending(); };
    for (const event of events) document.addEventListener(event, interaction, true);
    window.addEventListener('blur', leave);
    window.addEventListener('pagehide', leave);
    window.addEventListener('focus', enter);
    window.addEventListener('pageshow', enter);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancelPending();
      for (const event of events) document.removeEventListener(event, interaction, true);
      window.removeEventListener('blur', leave);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('focus', enter);
      window.removeEventListener('pageshow', enter);
      document.removeEventListener('visibilitychange', visibility);
    };
  };
  const source = (origin: Origin, options: ReturnOptions): FocusReturn => {
    let ended = false;
    let closingIntent: FocusIntent | undefined;
    let closingFocus: Element | null = null;
    let stop: (() => void) | undefined;
    const restore = (() => {
      if (ended) return;
      ended = true;
      if (!present || (closingIntent && !closingIntent.valid())) return;
      pending?.();
      const current = epoch;
      const previousFocus = closingIntent ? closingFocus : document.activeElement;
      let frame = 0;
      let finished = false;
      let waiting: MutationObserver | undefined;
      const finish = () => {
        finished = true;
        if (frame) cancelAnimationFrame(frame);
        waiting?.disconnect();
        origin.parent?.removeEventListener('blur', finish);
        if (pending === finish) pending = undefined;
      };
      pending = finish;
      stop = finish;
      const valid = () => !finished && epoch === current;
      const pageFallback = () => {
        for (const candidate of options.fallback === 'menu' ? [fallback.more] : [fallback.search, fallback.table, fallback.more]) {
          if (focus(candidate())) break;
        }
        finish();
      };
      const attempt = (remaining: number) => {
        if (!valid()) { finish(); return; }
        const top = layers().at(-1);
        if (top) {
          // 父入口必须属于当前最上层；不可穿透到仍被其他模态层遮挡的抽屉或表格。
          if (!(origin.trigger && top.contains(origin.trigger) && focus(origin.trigger))) {
            if (!top.contains(document.activeElement) || !available(document.activeElement as HTMLElement)) focus(top);
          }
          finish(); return;
        }
        // 表格可能自行恢复单元格焦点，已经取得焦点的原位输入框则属于用户继续编辑的位置。
        const active = document.activeElement;
        if (active !== previousFocus && active !== document.body && active instanceof HTMLElement && available(active)
          && (!active.closest('.ag-root') || active.closest('[data-inline-editor]')) && !origin.parent?.contains(active)) {
          finish(); return;
        }
        if (origin.parent && available(origin.parent)) {
          // 释放修改权后，表格可能晚于弹窗卸载才启用入口。仅在焦点仍留在父层时交还。
          const { trigger, parent } = origin;
          if (!focus(trigger) && focus(parent) && trigger?.matches(':disabled') && parent.contains(trigger)) {
            waiting = new MutationObserver(() => {
              const restoreTrigger = valid() && document.activeElement === parent && !layers().length;
              finish();
              if (restoreTrigger) focus(trigger);
            });
            waiting.observe(trigger, { attributeFilter: ['disabled'] });
            parent.addEventListener('blur', finish);
            return;
          }
          finish(); return;
        }
        if (!origin.id && focus(origin.trigger)) { finish(); return; }
        const api = grid();
        if (origin.id && origin.column && api && !api.isDestroyed()) {
          const original = api.getRowNode(origin.id);
          const index = original?.rowIndex ?? Math.min(origin.index, api.getDisplayedRowCount() - 1);
          const row = index >= 0 ? api.getDisplayedRowAtIndex(index) : undefined;
          if (row?.id) {
            const column = row.id === origin.id ? origin.column : options.replacementColumn ?? origin.column;
            const selector = `[row-id="${CSS.escape(row.id)}"] [col-id="${CSS.escape(column)}"]`;
            const range = api.getVerticalPixelRange();
            const top = row.rowTop ?? 0;
            if (!options.preventScroll && (!document.querySelector(selector) || top < range.top || top + (row.rowHeight ?? 0) > range.bottom)) {
              // 滚动也是恢复的一部分，必须在执行时重新核对意图及当前显示位置。
              if (!valid()) { finish(); return; }
              flushSync(() => api.ensureIndexVisible(index));
            }
            if (!options.preventScroll && !document.querySelector(selector)) api.ensureColumnVisible(column);
            if (row.id === origin.id) {
              const cell = document.querySelector<HTMLElement>(selector);
              const entry = origin.entry ? cell?.querySelector<HTMLElement>(`[data-row-entry="${CSS.escape(origin.entry)}"]`) : null;
              if ((cell?.contains(origin.trigger ?? null) && focus(origin.trigger)) || focus(entry)) { finish(); return; }
            }
            if (focus(document.querySelector<HTMLElement>(selector))) {
              api.setFocusedCell(index, column);
              finish(); return;
            }
            if (remaining) { frame = requestAnimationFrame(() => attempt(remaining - 1)); return; }
          }
        }
        pageFallback();
      };
      // 让关闭、Portal 清理及虚拟行提交先完成；任何新操作都能在滚动发生前取消。
      frame = requestAnimationFrame(() => attempt(2));
    }) as FocusReturn;
    contexts.set(restore, () => !ended && (document.activeElement === document.body || document.activeElement === origin.trigger || !!origin.parent?.contains(document.activeElement)));
    preparations.set(restore, () => {
      if (ended || closingIntent) return;
      cancelPending();
      closingFocus = document.activeElement;
      closingIntent = intent();
    });
    restore.cancel = () => { ended = true; stop?.(); };
    return restore;
  };
  const capture = (trigger: HTMLElement, options: ReturnOptions = {}): FocusReturn => {
    cancelPending();
    const row = trigger.closest('[row-id]');
    return source({ trigger, parent: trigger.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? undefined,
      id: row?.getAttribute('row-id') ?? undefined, index: Number(row?.getAttribute('row-index') ?? 0),
      column: trigger.closest('[col-id]')?.getAttribute('col-id') ?? undefined, entry: trigger.dataset.rowEntry }, options);
  };
  const captureSegment = (destination: Destination, options: ReturnOptions = {}): FocusReturn => {
    const api = grid();
    const index = api && !api.isDestroyed() ? api.getRowNode(destination.id)?.rowIndex ?? Math.max(0, api.getDisplayedRowCount() - 1) : 0;
    return source({ ...destination, index }, options);
  };
  /** 接收合法数据时保留用户当前表格位置，不重放已经取消的流程来源。 */
  const acceptGridUpdate = (apply: () => void) => {
    const active = document.activeElement;
    const api = grid();
    const row = active instanceof HTMLElement ? active.closest('[row-id]') : null;
    const id = row?.getAttribute('row-id');
    const column = active instanceof HTMLElement && active.matches('[role="gridcell"][col-id]') ? active.getAttribute('col-id') : null;
    const current = intent();
    // AG Grid 默认在刷新后按旧 rowIndex 重新聚焦；先清除该缓存，稳定身份由此处维护。
    const preserve = id && column && api && !api.isDestroyed() && api.getRowNode(id)?.rowIndex != null;
    if (preserve) api.clearFocusedCell();
    flushSync(apply);
    if (!preserve || !current.valid() || api.isDestroyed() || layers().length) return;
    const node = api.getRowNode(id);
    if (node?.rowIndex == null) return;
    const selector = `[row-id="${CSS.escape(id)}"] [col-id="${CSS.escape(column!)}"]`;
    const target = document.querySelector<HTMLElement>(selector);
    if (!focus(target)) return;
    if (column) api.setFocusedCell(node.rowIndex, column);
  };
  // 在业务已允许关闭时固定意图；Portal 稍后发来的自动焦点回调不能重新取得恢复权。
  const close = (restore: () => void, action: () => void) => { preparations.get(restore)?.(); action(); };
  return { capture, captureSegment, intent, cancelPending, listen, close, acceptGridUpdate };
}
