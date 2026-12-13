import { useEffect, useRef, useState } from 'react';
import { Button, Textarea } from '@/components/ui/index.js';
import { DetailPanel } from './detail-panel.js';

/** 草稿与提交仍由主视图拥有；修改权获取及提交期间均禁止关闭。 */
export function PastePanel({ value, busy, reason, error, onChange, onSubmit, onClose, restoreFocus }: {
  value: string;
  busy: boolean;
  reason: string;
  error: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const count = value.split(/\r\n|\r|\n/).filter(line => line.trim()).length;
  const [submitted, setSubmitted] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const disabled = busy || !!reason || !count;
  const added = !value && submitted > 0 && !error;
  const status = busy ? '正在新增…' : reason || (count ? `将新增 ${count} 条` : added ? `已新增 ${submitted} 条` : '空行会自动跳过');
  const statusColor = busy || !disabled ? 'text-primary' : reason ? 'text-warning' : added ? 'text-ok' : 'text-muted-foreground';
  const submit = () => {
    if (disabled) return;
    setSubmitted(count);
    onSubmit();
  };
  useEffect(() => {
    if (!busy && submitted) input.current?.focus();
  }, [busy, submitted]);
  return <DetailPanel title="粘贴多行文案" description="每个非空行创建一个口播片段，按原顺序追加到表格末尾。" onClose={() => { if (!busy) onClose(); }} restoreFocus={restoreFocus}>
    {error && <p role="alert" className="m-0 rounded-md bg-error-surface p-2 text-destructive">{error}</p>}
    <Textarea ref={input} aria-label="多行文案" autoFocus className="h-[clamp(112px,36dvh,320px)] shrink-0 text-base" aria-keyshortcuts="Control+Enter Meta+Enter" value={value} disabled={busy}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.ctrlKey === event.metaKey || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (!event.repeat) submit();
      }}
      onChange={event => { setSubmitted(0); onChange(event.target.value); }} placeholder="在这里粘贴或输入文案" />
    <div className="flex flex-wrap items-center gap-2">
      <span role="status" className={`mr-auto text-sm tabular-nums ${statusColor}`}>{status}</span>
      <kbd className="rounded border border-input bg-muted px-1.5 py-0.5 font-sans text-xs text-muted-foreground max-[520px]:hidden">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} + Enter</kbd>
      <Button size="sm" disabled={disabled} aria-keyshortcuts="Control+Enter Meta+Enter" title="按非空行新增（Ctrl+Enter / ⌘Enter）" onClick={submit}>按非空行新增</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>关闭</Button>
    </div>
  </DetailPanel>;
}
