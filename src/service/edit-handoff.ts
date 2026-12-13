import { createHash, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { HandoffMessage, HandoffResult } from '../shared/edit-handoff.js';
import type { ServiceStatus } from '../shared/contracts.js';

export type PanelHandoffConnection = { binding: string; sendHandoff?: (message: HandoffMessage) => void };
export type InlineEdit = { tableId: string; draftId: string };
type Pending = {
  panel: PanelHandoffConnection; accept: (result: HandoffResult) => void; reject: (error: Error) => void;
  draft?: InlineEdit & { segmentId: string }; deadline: number; saveStarted: boolean;
};

const HANDOFF_MS = 16_000;
const SAVE_MS = 7_000;
const stopped = '文案交接已停止，未执行后续项目操作。';

export function editHandoff(
  panels: ReadonlyMap<string, PanelHandoffConnection>,
  activity: () => Pick<ServiceStatus, 'modification' | 'taskLocked'>,
  userSession: () => { binding: string; inline?: InlineEdit } | undefined,
  savedText: (segmentId: string) => string | undefined,
) {
  const pending = new Map<string, Pending>();
  let running = false;
  const ask = (panel: PanelHandoffConnection, message: Exclude<HandoffMessage, { kind: 'cancel' }>, signal: AbortSignal, tableId: string) => {
    signal.throwIfAborted();
    return new Promise<HandoffResult>((resolve, reject) => {
      const abort = () => {
        fail(signal.reason);
        try { panel.sendHandoff?.({ kind: 'cancel', id: message.id }); } catch { /* 断线的面板由连接清理处理。 */ }
      };
      const settle = () => {
        pending.delete(message.id);
        signal.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => { settle(); reject(error); };
      const accept = (result: HandoffResult) => { settle(); resolve(result); };
      const draft = message.kind === 'handoff' ? { tableId, draftId: message.draft.id, segmentId: message.draft.segmentId } : undefined;
      pending.set(message.id, { panel, accept, reject: fail, draft, deadline: message.deadline, saveStarted: false });
      signal.addEventListener('abort', abort, { once: true });
      try { panel.sendHandoff!(message); } catch (error) { fail(error as Error); }
    });
  };
  return {
    disconnect(panel: PanelHandoffConnection) {
      for (const request of pending.values()) if (request.panel === panel) request.reject(new Error(`面板连接已断开。${stopped}`));
    },
    reply(tableId: string, binding: string, id: string, result: HandoffResult) {
      const request = pending.get(id);
      const panel = panels.get(tableId);
      if (!request || Date.now() >= request.deadline || !panel || panel !== request.panel || panel.binding !== binding) return false;
      if ((result.kind === 'probe' && request.draft) || (result.kind === 'finished' && !request.draft)) return false;
      request.accept(result);
      return true;
    },
    claimSave(binding: string, inline: InlineEdit | undefined, id: string, segmentId: unknown) {
      const request = pending.get(id);
      if (!inline || !request?.draft || request.saveStarted || Date.now() >= request.deadline || request.panel.binding !== binding
        || request.draft.tableId !== inline.tableId || request.draft.draftId !== inline.draftId || request.draft.segmentId !== segmentId) return false;
      request.saveStarted = true;
      return true;
    },
    async run<T>(binding: string, response: ServerResponse, verifyBinding: () => Promise<void>, work: () => T): Promise<T> {
      if (response.destroyed) throw new Error(stopped);
      if (!binding) return work();
      if (running) throw new Error('正在为另一条项目操作交接文案，请先确认原请求结果。');
      const current = activity();
      const session = current.modification?.owner === 'user' ? userSession() : undefined;
      if (current.taskLocked || current.modification?.owner === 'codex' || (current.modification?.owner === 'user' && session?.binding !== binding)) return work();
      const chatPanels = () => [...panels].filter(([, panel]) => panel.binding === binding);
      const connected = chatPanels();
      const candidates = connected.filter(([, panel]) => !!panel.sendHandoff);
      if (session && !candidates.some(([id]) => id === session.inline?.tableId)) {
        if (!session.inline) throw new Error('用户正在编辑，当前面板或编辑操作不支持文案交接。请在面板完成编辑后重试。');
        throw new Error('文案编辑所属面板已断开。' + stopped + '请在原面板完成编辑后重试。');
      }
      if (!candidates.length) return work();

      running = true;
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error(stopped));
      response.once('close', cancel);
      let reason = '面板未确认文案交接';
      const deadline = Date.now() + HANDOFF_MS;
      const timer = setTimeout(() => controller.abort(new Error(`${reason}，请在面板查看草稿。${stopped}`)), HANDOFF_MS);
      const signal = controller.signal;
      const checkDeadline = () => {
        signal.throwIfAborted();
        if (Date.now() >= deadline) throw new Error(reason + '。' + stopped);
      };
      const probe = async () => (await Promise.all(candidates.map(async ([tableId, panel]) => {
        const result = await ask(panel, { kind: 'probe', id: randomUUID(), deadline }, signal, tableId);
        if (result.kind === 'failed') throw new Error(result.message + stopped);
        return result.kind === 'probe' && result.draft ? [{ tableId, panel, draft: result.draft }] : [];
      }))).flat();
      try {
        const drafts = await probe();
        if (drafts.length > 1) throw new Error('当前聊天有多个面板保留文案草稿，无法确定交接位置。' + stopped);
        const target = drafts[0];
        if (target) {
          const owner = userSession();
          if (owner && (owner.binding !== binding || owner.inline?.tableId !== target.tableId || owner.inline.draftId !== target.draft.id)) {
            throw new Error('修改权属于另一编辑会话。' + stopped);
          }
          reason = `片段 ${target.draft.order} 的文案交接超时`;
          const result = await ask(target.panel, {
            kind: 'handoff', id: randomUUID(), draft: target.draft, saveBy: deadline - SAVE_MS, deadline,
          }, signal, target.tableId);
          if (result.kind === 'failed') throw new Error(`片段 ${target.draft.order}：${result.message}${stopped}`);
          const text = savedText(target.draft.segmentId);
          if (result.kind !== 'finished' || (result.savedHash !== undefined && (text === undefined || result.savedHash !== createHash('sha256').update(text).digest('hex')))) {
            throw new Error(`片段 ${target.draft.order} 的文案保存结果无法确认。${stopped}`);
          }
        }
        await verifyBinding();
        checkDeadline();
        const [newDraft] = await probe();
        checkDeadline();
        if (newDraft) throw new Error(`片段 ${newDraft.draft.order} 出现新的文案草稿，请核对后再发起操作。` + stopped);
        if (chatPanels().length !== connected.length || connected.some(([id, panel]) => panels.get(id) !== panel)) {
          throw new Error('面板连接已改变。' + stopped);
        }
        const next = activity();
        if (next.modification || next.taskLocked) throw new Error('项目已被另一编辑或任务占用。' + stopped);
        return work();
      } finally {
        clearTimeout(timer);
        response.off('close', cancel);
        cancel();
        running = false;
      }
    },
  };
}
