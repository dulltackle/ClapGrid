import { Button, NativeSelect } from '@/components/ui/index.js';
import type { SpeechStatus, Voice } from '../shared/contracts.js';
import { DetailPanel } from './detail-panel.js';

/** 声音立即保存；关闭限制及编辑占用继续由主视图的业务状态决定。 */
export function VoicePanel({ speech, disabled, busy, error, onChange, onClose, restoreFocus }: {
  speech: SpeechStatus;
  disabled: boolean;
  busy: boolean;
  error?: string;
  onChange: (voice: Voice) => void;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const close = () => { if (!busy) onClose(); };
  return <DetailPanel title="统一声音设置" className="w-[560px]" onClose={close} restoreFocus={restoreFocus}
    description="更改音色或语速后自动保存。使用 TokenDance seed-tts-2.0 生成配音可能产生费用。">
    <div className="grid grid-cols-2 gap-3 max-[360px]:grid-cols-1">
      <label className="flex min-w-0 flex-col gap-1 text-sm">统一音色
        <NativeSelect aria-label="统一音色" disabled={disabled} value={speech.voice.speaker} onChange={event => onChange({ ...speech.voice, speaker: event.target.value as Voice['speaker'] })}>
          <option value="zh_female_vv_uranus_bigtts">vivi 2.0</option>
          <option value="zh_female_santongyongns_saturn_bigtts">流畅女声</option>
          <option value="zh_male_ruyayichen_saturn_bigtts">儒雅逸辰</option>
        </NativeSelect>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-sm">统一语速
        <NativeSelect aria-label="统一语速" disabled={disabled} value={speech.voice.speechRate} onChange={event => onChange({ ...speech.voice, speechRate: Number(event.target.value) })}>
          {Array.from({ length: 151 }, (_, index) => index - 50).map(rate => <option key={rate} value={rate}>{(1 + rate / 100).toFixed(2)} 倍</option>)}
        </NativeSelect>
      </label>
    </div>
    <div className="space-y-1 rounded-lg bg-muted p-3 text-xs text-muted-foreground">
      <p className={speech.configured ? 'font-medium text-foreground' : 'font-medium text-warning'}>TokenDance 凭据：{speech.configured ? '已配置' : '未配置'}</p>
      <p>配置位置：{speech.configPath}，键名 TOKENDANCE_KEY。已配置不代表服务已验证。</p>
    </div>
    {error && <p role="alert" className="m-0 text-sm text-destructive">{error}</p>}
    <Button variant="outline" size="sm" className="self-end" disabled={busy} onClick={close}>关闭声音设置</Button>
  </DetailPanel>;
}
