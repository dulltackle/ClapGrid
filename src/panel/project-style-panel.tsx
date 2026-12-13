import { useState } from 'react';
import { Button } from '@/components/ui/index.js';
import type { ProjectStyle } from '../shared/contracts.js';
import { DetailPanel } from './detail-panel.js';
import { panelServiceUrl } from './service-url.js';

export function ProjectStylePanel({ style, onClose, restoreFocus }: {
  style: ProjectStyle;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const [posterFailed, setPosterFailed] = useState(false);
  return <DetailPanel title="项目风格" onClose={onClose} restoreFocus={restoreFocus}>
    <p className="text-base font-semibold text-primary">{style.id} <span className="text-sm font-normal text-muted-foreground">· 版本 {style.version}</span></p>
    {style.summary && <p className="m-0">{style.summary}</p>}
    {posterFailed
      ? <p role="status" className="rounded-lg bg-muted p-6 text-center text-sm text-muted-foreground">没有可用的风格海报</p>
      : <figure className="m-0">
        <img className="block h-auto max-h-[54dvh] w-full rounded-md object-contain" width={1280} height={720} alt="风格海报"
          src={`${panelServiceUrl()}/api/project-style/poster?styleId=${style.styleId}`} onError={() => setPosterFailed(true)} />
        <figcaption className="mt-2 text-center text-xs text-muted-foreground">风格示例，不是本项目的画面</figcaption>
      </figure>}
    <Button variant="outline" size="sm" className="self-end" onClick={onClose}>关闭</Button>
  </DetailPanel>;
}
