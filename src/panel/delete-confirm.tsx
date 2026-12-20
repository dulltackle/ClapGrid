import { TrashIcon } from '@radix-ui/react-icons';
import { useEffect, useRef, useState } from 'react';
import type { Segment } from '../shared/contracts.js';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/index.js';

function focusWhenScrollable(list: HTMLUListElement | null) {
  if (!list) return;
  const resize = new ResizeObserver(() => { list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1; });
  resize.observe(list);
  return () => resize.disconnect();
}

/** 删除目标由调用方冻结；原语负责通用焦点约束，业务负责稳定行恢复。 */
export function DeleteConfirm({ targets, draft, disabled, lock, onClose, onConfirm, restoreFocus }: {
  targets: Segment[]; draft?: Pick<Segment, 'id' | 'text'> | null; disabled: boolean; lock: string; onClose: () => void;
  onConfirm: () => void; restoreFocus: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const count = targets.length;
  const [preview] = useState(() => targets.map(({ id, order, text }) => ({
    id, order, text: draft?.id === id ? draft.text : text,
  })));
  useEffect(() => {
    // 旧版 Chrome 设置 disabled 时先把焦点移到 body，effect 中不能只检查确认按钮。
    const active = document.activeElement;
    if (disabled && (active === confirm.current || active === document.body)) cancel.current?.focus({ preventScroll: true });
  }, [disabled]);
  return <AlertDialog open onOpenChange={open => { if (!open) onClose(); }}>
    <AlertDialogContent onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}>
      <AlertDialogHeader className="shrink-0 items-start text-left">
        <AlertDialogTitle className="m-0 flex items-center gap-2"><TrashIcon aria-hidden className="size-5 text-destructive" />删除口播片段</AlertDialogTitle>
        <AlertDialogDescription className="m-0">{count === 1 ? '确定删除这个口播片段？' : `确定删除已勾选的 ${count} 个口播片段？`}</AlertDialogDescription>
      </AlertDialogHeader>
      <ul ref={focusWhenScrollable} aria-label="待删除片段" className="m-0 max-h-[min(40dvh,280px)] min-h-10 list-none divide-y divide-input overflow-y-auto overscroll-contain rounded-md border border-solid border-input bg-muted p-0">
        {preview.map(({ id, order, text }) => <li key={id} className="flex items-start gap-3 px-3 py-2 text-sm leading-6">
          <span className="min-w-5 shrink-0 text-right text-xs leading-6 tabular-nums text-muted-foreground">{order}</span>
          {text.trim() ? <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">{text}</span> : <span className="text-muted-foreground">空白文案</span>}
        </li>)}
      </ul>
      {lock && <p id="delete-restriction" className="m-0 text-sm text-warning" role="status">{lock}</p>}
      <AlertDialogFooter className="shrink-0 flex-row justify-end">
        <AlertDialogCancel ref={cancel}>取消</AlertDialogCancel>
        <AlertDialogAction ref={confirm} variant="destructive" data-delete-confirm disabled={disabled} title={lock} aria-describedby={lock ? 'delete-restriction' : undefined} onClick={event => { event.preventDefault(); onConfirm(); }}>删除</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
