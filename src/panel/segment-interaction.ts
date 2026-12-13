import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { GridApi } from 'ag-grid-community';
import { querySpeech, queryStatus, saveSegment } from '../shared/client.js';
import { panelServiceUrl } from './service-url.js';
import type { Segment, ServiceStatus, SpeechStatus } from '../shared/contracts.js';
import type { HandoffMessage, HandoffResult } from '../shared/edit-handoff.js';
import type { FocusIntent, segmentFocusCoordinator } from './dialog-focus.js';
import type { ProjectEditing } from './project-editing.js';
import type { SegmentNavigation } from './segment-navigation.js';
import type { TextCommit } from './text-editor.js';

export { segmentTargets } from './segment-targets.js';

type Destination = { id: string; column?: string; preventScroll?: boolean } | null;
type Target = { projectId: string; draftId: string; focus?: FocusIntent };
type Draft = {
  target: Target;
  id: string;
  segment: Segment;
  base: string;
  text: string;
  phase: 'waiting' | 'ready' | 'retry' | 'blocked';
  composing: boolean;
  problem?: { text: string; message: string };
};
type Move = { destination: Destination; focus: FocusIntent };
const dirtyDraft = (draft: Draft) => draft.text !== draft.base;
const bindingLost = (error: Error) => /工作空间|服务身份/.test(error.message);
const connectionFailure = (error: Error) => error instanceof TypeError || error.name === 'AbortError'
  ? new Error('编辑连接已断开，请重新保存或放弃。') : error;
const digestText = async (text: string) => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
};

export function useSegmentInteraction({ editing, status, accept, acceptSpeech, canEdit, connectionError, bindingUnavailable, failed, navigation, focus, grid }: {
  editing: ProjectEditing; status: ServiceStatus | undefined; accept: (status: ServiceStatus) => void;
  acceptSpeech: (speech: SpeechStatus) => void; connectionError?: Error; bindingUnavailable: boolean;
  canEdit: () => boolean; grid: () => GridApi<Segment> | null; failed: (error: Error) => void;
  navigation: SegmentNavigation; focus: ReturnType<typeof segmentFocusCoordinator>;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const current = useRef(draft);
  const update = (value: Draft | null) => { current.current = value; setDraft(value); };
  const latest = useRef({ accept, status, canEdit, bindingUnavailable });
  latest.current = { accept, status, canEdit, bindingUnavailable };
  const ownedSnapshot = useRef<ServiceStatus | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [notice, setNotice] = useState('');
  const lease = useRef<Promise<void> | null>(null);
  const lifetime = useRef(0);
  const writing = useRef(false);
  const pending = useRef<{ move?: Move } | null>(null);
  const actionRunning = useRef(false);

  useEffect(() => {
    const leave = () => {
      ++lifetime.current;
      current.current = null; lease.current = null; pending.current = null;
      writing.current = false; actionRunning.current = false;
      ownedSnapshot.current = undefined;
      setDraft(null); setSaving(false); setFinishing(false); setReleasing(false); setNotice('');
    };
    window.addEventListener('pagehide', leave);
    return () => { leave(); window.removeEventListener('pagehide', leave); };
  }, []);

  const queueLease = (work: () => Promise<void>) => {
    const version = lifetime.current;
    // 先归还旧目标迟到取得的修改权，避免同一面板的新申请被自己的旧会话拒绝。
    const next = (lease.current ?? Promise.resolve()).then(async () => {
      if (version === lifetime.current) await work();
    }).finally(() => { if (lease.current === next) lease.current = null; });
    lease.current = next;
    return next;
  };
  const release = (refresh: boolean) => {
    const version = lifetime.current;
    if (refresh) setReleasing(true);
    const released = queueLease(async () => {
      await editing.cancel('segments');
      if (!refresh || version !== lifetime.current || current.current) return;
      try {
        const next = await queryStatus(panelServiceUrl());
        if (version === lifetime.current && !current.current && !editing.getState().owner) {
          focus.acceptGridUpdate(() => latest.current.accept(next));
        }
      } catch { /* 常规轮询会报告连接状态。 */ }
    });
    return released.finally(() => {
      if (refresh && version === lifetime.current && !current.current) {
        setReleasing(false);
      }
    });
  };
  const editorInput = (id: string) => document.querySelector<HTMLTextAreaElement>(`[row-id="${CSS.escape(id)}"] [data-inline-editor] textarea`);
  const returnFocus = (value: Draft, requested: FocusIntent) => {
    if (requested.valid() && current.current?.target === value.target) editorInput(value.id)?.focus({ preventScroll: true });
  };
  const closeDraft = (value: Draft, restore: boolean) => {
    const origin = restore ? focus.captureSegment({ id: value.id, column: 'text' }, { preventScroll: true }) : undefined;
    pending.current = null;
    update(null);
    origin?.();
  };
  const draftFailed = (target: Target, cause: Error, blocked = bindingLost(cause)) => {
    const value = current.current;
    if (value?.target !== target) return;
    const move = pending.current?.move;
    pending.current = null;
    if (!dirtyDraft(value) && !value.composing) {
      closeDraft(value, document.activeElement === editorInput(value.id));
      failed(cause);
      return;
    }
    update({ ...value, phase: blocked ? 'blocked' : 'retry', problem: { text: value.text, message: cause.message } });
    if (move) returnFocus(value, move.focus);
  };

  useEffect(() => {
    const value = current.current;
    if (value && connectionError && bindingLost(connectionError)) {
      draftFailed(value.target, connectionError, true);
    }
  }, [connectionError]);

  const acquire = (target: Target, newSegment?: Draft) => {
    const waiting = () => {
      const value = current.current;
      if (newSegment) return !value && target.focus?.valid() ? newSegment : undefined;
      return value?.target === target && value.phase === 'waiting' ? value : undefined;
    };
    return queueLease(async () => {
      if (!waiting()) return;
      let rejected: Error | undefined;
      let conflict = false;
      await editing.begin('segments', next => {
        const value = waiting();
        if (!value) throw new Error('编辑已取消');
        const segment = next.snapshot.segments.find(item => item.id === value.id);
        if (next.snapshot.project.id !== target.projectId || !segment || segment.text !== value.base) {
          conflict = true;
          throw new Error(next.snapshot.project.id !== target.projectId ? '工作空间绑定已失效，请复制草稿后放弃。'
            : !segment ? '口播片段已删除，草稿仍保留，请复制后放弃。' : '文案已被其他操作修改，草稿仍保留；不能覆盖新内容。');
        }
        ownedSnapshot.current = next;
        focus.acceptGridUpdate(() => {
          latest.current.accept(next);
          if (newSegment) setNotice('');
          update({ ...value, phase: 'ready', problem: undefined });
        });
      }, () => {
        const value = current.current;
        if (value?.target === target && value.phase === 'ready' && !writing.current) {
          draftFailed(target, new Error('编辑连接已断开，请重新保存或放弃。'));
        }
      }, cause => { rejected = cause; }, target.draftId);
      if (waiting()) {
        const cause = rejected ?? new Error('项目正在处理其他操作，请重新保存或放弃。');
        if (newSegment) failed(connectionFailure(cause));
        else draftFailed(target, connectionFailure(cause), conflict || bindingLost(cause));
      }
      void savePending();
    });
  };
  const canStart = () => {
    const state = editing.getState();
    const status = latest.current.status;
    const inlineSession = !!lease.current || (state.owner === 'segments' && !!current.current && !actionRunning.current);
    return latest.current.canEdit() && ((!state.busy && !state.editing) || inlineSession)
      && (!status?.modification || status === ownedSnapshot.current);
  };
  const begin = async (id: string, requested = navigation.intent(), { waitForGrant = false } = {}) => {
    if (current.current || !latest.current.canEdit() || !requested.valid()) return;
    const snapshot = latest.current.status?.snapshot;
    const segment = grid()?.getRowNode(id)?.data;
    if (!snapshot || !segment) return;
    const target: Target = { projectId: snapshot.project.id, draftId: crypto.randomUUID(), focus: requested };
    const value: Draft = { target, id, segment, base: segment.text, text: segment.text, phase: 'waiting', composing: false };
    if (waitForGrant) return acquire(target, value);
    flushSync(() => {
      setNotice(''); setReleasing(false);
      update(value);
    });
    acquire(target);
  };
  const arrive = (move: Move) => {
    const destination = move.destination;
    if (!destination || !move.focus.valid()) return;
    if (destination.column) {
      focus.captureSegment({ id: destination.id, column: destination.column }, { preventScroll: destination.preventScroll })();
      return;
    }
    if (!canStart()) return;
    const api = grid();
    const row = api?.getRowNode(destination.id);
    if (!api || row?.rowIndex == null) return;
    if (!destination.preventScroll) {
      api.ensureColumnVisible('text'); api.ensureIndexVisible(row.rowIndex, 'middle');
    }
    void begin(destination.id);
  };
  const moveTo = (destination: Destination): Move => {
    const requested = navigation.intent();
    const api = grid();
    const top = api?.getVerticalPixelRange().top;
    const left = api?.getHorizontalPixelRange().left;
    return { destination, focus: { valid: () => requested.valid() && api?.getVerticalPixelRange().top === top && api?.getHorizontalPixelRange().left === left } };
  };
  const leaveClean = (value: Draft, move?: Move) => {
    const released = release(true);
    closeDraft(value, !move && document.activeElement === editorInput(value.id));
    if (move) arrive(move);
    return released;
  };

  const write = async (value: Draft, retain: boolean, handoff?: { id: string; baseHash: string }) => {
    if (latest.current.bindingUnavailable) return;
    let result: ServiceStatus | undefined;
    await editing.save('segments', { retain }, async (token, action) => {
      const next = await saveSegment(panelServiceUrl(), { id: value.id, text: value.text }, token, handoff);
      const speech = handoff ? undefined : await querySpeech(panelServiceUrl()).catch(() => undefined);
      action.apply(() => {
        ownedSnapshot.current = next;
        focus.acceptGridUpdate(() => { latest.current.accept(next); if (speech) acceptSpeech(speech); });
        result = next;
      });
    }, cause => {
      draftFailed(value.target, new Error(`保存失败：${connectionFailure(cause).message}`));
      if (retain) void release(false);
    });
    return result;
  };
  const savePending = async () => {
    const value = current.current;
    if (writing.current || !pending.current || !value || value.phase !== 'ready' || value.composing || editing.getState().busy) return;
    const version = lifetime.current;
    writing.current = true; setSaving(true);
    try {
      const result = await write(value, true);
      if (!result || version !== lifetime.current || current.current?.target !== value.target) return;
      const move = pending.current?.move;
      pending.current = null;
      const saved = { ...value, base: value.text, phase: editing.getState().editing ? 'ready' : 'retry' } as const;
      update(saved);
      const destination = move?.destination;
      if (destination && !result.snapshot.segments.some(segment => segment.id === destination.id)) {
        setNotice('文案已保存，目标片段已删除');
        returnFocus(value, move.focus);
      } else if (move) {
        // 即使焦点意图已撤销，显式要求的保存和退出仍然生效。
        void leaveClean(saved, move);
      }
    } finally {
      if (version === lifetime.current) { writing.current = false; setSaving(false); }
    }
  };
  const requestSave = (move?: Move) => {
    const value = current.current;
    if (!value || value.composing || value.phase === 'blocked' || actionRunning.current || latest.current.bindingUnavailable) return;
    if (writing.current) { if (move && pending.current) pending.current = { move }; return; }
    if (!dirtyDraft(value)) { if (move) void leaveClean(value, move); return; }
    pending.current = { move };
    if (value.phase === 'retry') {
      update({ ...value, phase: 'waiting' });
      acquire(value.target);
    } else void savePending();
  };
  const discard = () => {
    const value = current.current;
    if (!value || value.composing || writing.current || actionRunning.current) return;
    setNotice('');
    void leaveClean(value);
  };
  const handoff = async (message: Exclude<HandoffMessage, { kind: 'cancel' }>, signal: AbortSignal): Promise<HandoffResult> => {
    if (message.kind === 'probe') {
      if (!current.current && lease.current) await lease.current;
      const value = current.current;
      return { kind: 'probe', draft: value ? { id: value.target.draftId, segmentId: value.id, order: value.segment.order } : null };
    }
    const version = lifetime.current;
    const aborted = () => signal.aborted || version !== lifetime.current || Date.now() >= message.deadline;
    const stillEditing = (value: Draft) => value.composing || (document.hasFocus() && document.activeElement === editorInput(value.id));
    const messageDraftId = message.draft.id;
    const failedHandoff = (message: string): HandoffResult => {
      const value = current.current;
      if (value?.target.draftId === messageDraftId && !aborted()) {
        update({ ...value, problem: { text: value.text, message: `片段 ${value.segment.order}：${message}` } });
      }
      return { kind: 'failed', message };
    };
    while (!aborted()) {
      const value = current.current;
      const busy = writing.current || actionRunning.current || !!lease.current || editing.getState().busy;
      if (value && (value.target.draftId !== message.draft.id || value.id !== message.draft.segmentId)) {
        return { kind: 'failed', message: '编辑位置已改变，请核对当前草稿。' };
      }
      if (!value && !busy) return { kind: 'finished' };
      if (Date.now() >= message.saveBy) return failedHandoff('等待文案交接超时，请保存并退出或放弃草稿。');
      if (value && !busy && !stillEditing(value)) {
        if (value.phase === 'blocked') return failedHandoff(value.problem?.message ?? '草稿无法提交，请复制或放弃。');
        if (!dirtyDraft(value)) {
          closeDraft(value, false);
          await release(false);
          return { kind: 'finished' };
        }
        if (value.phase === 'retry') {
          update({ ...value, phase: 'waiting' });
          await acquire(value.target);
          const refreshed = current.current as Draft | null;
          if (refreshed?.target === value.target && refreshed.phase !== 'ready') {
            return failedHandoff(refreshed.problem?.message ?? '未能重新取得修改权。');
          }
          continue;
        }
        if (value.phase !== 'ready') return failedHandoff('未能确认文案修改权。');
        const [baseHash, savedHash] = await Promise.all([digestText(value.base), digestText(value.text)]);
        if (aborted() || Date.now() >= message.saveBy || current.current !== value || lease.current
          || writing.current || actionRunning.current || editing.getState().busy || stillEditing(value)) continue;
        writing.current = true; setSaving(true);
        let saved;
        try {
          saved = await write(value, true, { id: message.id, baseHash });
        } finally {
          if (version === lifetime.current) { writing.current = false; setSaving(false); }
        }
        if (!saved || current.current?.target !== value.target) {
          return failedHandoff(current.current?.problem?.message ?? '未能确认文案已保存。');
        }
        if (aborted()) {
          update({ ...value, base: value.text, phase: editing.getState().editing ? 'ready' : 'retry' });
          return { kind: 'failed', message: '文案交接已停止。' };
        }
        closeDraft(value, false);
        await release(false);
        return { kind: 'finished', savedHash };
      }
      await new Promise<void>(resolve => setTimeout(resolve, 40));
    }
    return { kind: 'failed', message: '文案交接已停止。' };
  };
  const perform = async (work: (savedTarget: (target: Segment) => Segment) => Promise<void>) => {
    const value = current.current;
    if (actionRunning.current || writing.current || editing.getState().busy || value?.composing || value?.phase === 'waiting' || value?.phase === 'blocked') return;
    actionRunning.current = true;
    const version = lifetime.current;
    setFinishing(true);
    try {
      if (value) {
        if (value.phase === 'retry') {
          update({ ...value, phase: 'waiting' });
          await acquire(value.target);
          if (current.current?.target !== value.target || current.current.phase !== 'ready' || current.current.text !== value.text) return;
        }
        if (dirtyDraft(value)) {
          writing.current = true; setSaving(true);
          if (!await write(value, false) || version !== lifetime.current || current.current?.target !== value.target) return;
        }
        await leaveClean(value);
      }
      if (version === lifetime.current) await work(target => {
        if (!value || value.id !== target.id || target.text !== value.base) return target;
        return { ...target, text: value.text };
      });
    } finally {
      if (version === lifetime.current) {
        actionRunning.current = false; writing.current = false; setSaving(false); setFinishing(false);
      }
    }
  };
  const dirty = !!draft && dirtyDraft(draft);
  const deleted = !!draft && !draft.composing && !!status && !status.snapshot.segments.some(segment => segment.id === draft.id);
  const acquiring = draft?.phase === 'waiting';
  const draftStatus = deleted ? '无法保存 · 片段已删除'
    : saving ? '保存中…' : acquiring ? '正在取得修改权'
    : draft?.phase === 'blocked' ? '无法保存' : draft?.problem
      ? (draft.text === draft.problem.text ? '保存失败' : '保存失败 · 未保存') : dirty ? '未保存' : '';
  const returnToDraft = () => {
    const value = current.current;
    if (!value || deleted) return;
    const api = grid();
    const row = api?.getRowNode(value.id);
    if (row?.rowIndex != null) { api?.ensureColumnVisible('text'); api?.ensureIndexVisible(row.rowIndex, 'middle'); }
    const requested = navigation.intent();
    requestAnimationFrame(() => returnFocus(value, requested));
  };
  return {
    draft, dirty, deleted, acquiring, saving, finishing: finishing || releasing, draftStatus, draftError: draft?.problem?.message ?? '', notice, returnToDraft, begin, canStart, perform, discard, handoff,
    saveAndExit: () => requestSave(moveTo(null)),
    activate: (target: Target) => {
      const requested = target.focus;
      target.focus = undefined;
      const value = current.current;
      if (value?.target !== target || !requested?.valid()) return false;
      const api = grid();
      const index = api?.getRowNode(value.id)?.rowIndex;
      if (index != null) api?.setFocusedCell(index, 'text');
      return true;
    },
    navigate: (destination: Destination) => {
      if (actionRunning.current || (!current.current && !destination)) return;
      const move = moveTo(destination);
      if (!current.current) arrive(move);
      else if (destination?.id !== current.current.id) requestSave(move);
      else if (current.current.phase === 'retry') requestSave();
    },
    change: (text: string) => {
      const value = current.current;
      if (!value || writing.current || (value.phase === 'blocked' && !value.composing) || value.text === text) return;
      pending.current = null;
      setNotice('');
      update({ ...value, text, problem: text === value.base && !value.composing ? undefined : value.problem });
    },
    composition: (composing: boolean, text: string) => {
      const value = current.current;
      if (!value) return;
      if (composing) { pending.current = null; update({ ...value, composing }); return; }
      const next = { ...value, composing, text };
      if (next.phase !== 'waiting' && next.phase !== 'ready' && !dirtyDraft(next)) {
        closeDraft(next, document.activeElement === editorInput(next.id));
        if (next.problem) failed(new Error(next.problem.message));
      } else update(next);
    },
    save: (mode: TextCommit) => {
      const value = current.current;
      if (!value || writing.current) return;
      if (mode === 'stay') { requestSave(); return; }
      const api = grid();
      const index = api?.getRowNode(value.id)?.rowIndex;
      const next = index == null ? undefined : api?.getDisplayedRowAtIndex(index + 1)?.data;
      const textColumn = api?.getColumn('text');
      const adjacent = textColumn && (mode === 'left' ? api?.getDisplayedColBefore(textColumn)
        : mode === 'right' ? api?.getDisplayedColAfter(textColumn) : null);
      const down = mode === 'advance' || mode === 'down';
      const destination = {
        id: (down ? next?.id : undefined) ?? value.id,
        column: mode === 'advance' && next ? undefined : adjacent?.getColId() ?? 'text',
        preventScroll: !(down && next) && !adjacent,
      };
      requestSave(moveTo(destination));
    },
  };
}
