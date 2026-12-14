import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { Cross2Icon } from '@radix-ui/react-icons';
import { cn } from '@/lib/utils.js';
import { Button, Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/index.js';
import { restorePanelFocus } from './dialog-focus.js';

/** 选择器重新可用时，只接回暂时交给弹窗的焦点。 */
export function useSettingsFocus(disabled: boolean) {
  const target = useRef<HTMLSelectElement | null>(null);
  useLayoutEffect(() => {
    const field = target.current;
    if (!field || disabled) return;
    target.current = null;
    if (field.closest('[role="dialog"]') === document.activeElement) field.focus();
  }, [disabled]);
  return target;
}

/** 图标和 Esc 共享关闭限制；切换面板时把焦点交给已打开的浮层。 */
export function DetailPanel({
  title, titleExtra, label, description, className, onClose, closeLabel = '关闭', closeDisabled, closeRef,
  restoreFocus, restoreWithinLayer = false, children, footer,
}: {
  title: string;
  titleExtra?: ReactNode;
  label?: string;
  description?: string;
  className?: string;
  onClose: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  closeRef?: Ref<HTMLButtonElement>;
  restoreFocus: () => void;
  /** 嵌套业务恢复原入口后，仍将焦点约束在剩余最上层。 */
  restoreWithinLayer?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return <Dialog open onOpenChange={open => { if (!open && !closeDisabled) onClose(); }}>
    <DialogContent aria-label={label} {...(!description ? { 'aria-describedby': undefined } : {})} className={cn("gap-3 overflow-hidden [overflow-wrap:anywhere]", className)} onCloseAutoFocus={event => {
      event.preventDefault();
      restorePanelFocus(restoreFocus, restoreWithinLayer);
    }}>
      <div className="flex shrink-0 items-start gap-2">
        <div className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <DialogTitle className="text-lg font-semibold">{title}</DialogTitle>
          {titleExtra}
        </div>
        <Button ref={closeRef} type="button" variant="ghost" size="icon-sm" className="-mr-1 text-muted-foreground hover:text-foreground"
          aria-label={closeLabel} title={`${closeLabel}（Esc）`} disabled={closeDisabled} onClick={onClose}>
          <Cross2Icon aria-hidden className="size-5" />
        </Button>
      </div>
      <div className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain p-1">
        {description && <DialogDescription className="text-sm leading-5 text-muted-foreground">{description}</DialogDescription>}
        {children}
      </div>
      {footer && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-input pt-3 [@media(max-height:360px)]:pt-2">{footer}</div>}
    </DialogContent>
  </Dialog>;
}
