import { NativeSelect } from '@/components/ui/index.js';
import type { SpeechStatus, Voice } from '../shared/contracts.js';
import { DetailPanel, useSettingsFocus } from './detail-panel.js';

/** 声音立即保存；关闭限制及编辑占用继续由主视图的业务状态决定。 */
export function VoicePanel({ speech, disabled, busy, reason, error, onChange, onClose, restoreFocus }: {
  speech: SpeechStatus;
  disabled: boolean;
  busy: boolean;
  reason: string;
  error?: string;
  onChange: (voice: Voice) => void;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const focusTarget = useSettingsFocus(disabled);
  return <DetailPanel title="统一声音设置" className="w-[560px]" closeLabel="关闭声音设置" closeDisabled={busy} onClose={onClose} restoreFocus={restoreFocus}
    description="更改后自动保存，适用于全部片段。与新设置不符的配音需重新生成。">
    <div className="grid grid-cols-2 gap-3 max-[360px]:grid-cols-1"
      onChangeCapture={event => { if (event.target instanceof HTMLSelectElement) focusTarget.current = event.target; }}>
      <label className="flex min-w-0 flex-col gap-1 text-sm">统一音色
        <NativeSelect aria-label="统一音色" disabled={disabled} title={reason} aria-describedby={reason ? 'voice-restriction' : undefined} value={speech.voice.speaker} onChange={event => onChange({ ...speech.voice, speaker: event.target.value as Voice['speaker'] })}>
          <option value="zh_female_vv_uranus_bigtts">vivi 2.0</option>
          <option value="zh_female_santongyongns_saturn_bigtts">流畅女声</option>
          <option value="zh_male_ruyayichen_saturn_bigtts">儒雅逸辰</option>
        </NativeSelect>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-sm">统一语速
        <NativeSelect aria-label="统一语速" disabled={disabled} title={reason} aria-describedby={reason ? 'voice-restriction' : undefined} value={speech.voice.speechRate} onChange={event => onChange({ ...speech.voice, speechRate: Number(event.target.value) })}>
          {Array.from({ length: 151 }, (_, index) => index - 50).map(rate => <option key={rate} value={rate}>{(1 + rate / 100).toFixed(2)} 倍</option>)}
        </NativeSelect>
      </label>
    </div>
    {(busy || reason) && <p id="voice-restriction" role="status" className="text-sm text-muted-foreground">{busy ? '正在保存声音设置…' : reason}</p>}
    {error && <p role="alert" className="rounded-md bg-error-surface p-2 text-sm text-destructive">{error}</p>}
    <div className="space-y-1 rounded-lg bg-muted p-3 text-xs leading-5 text-muted-foreground">
      <p>使用 TokenDance seed-tts-2.0 生成配音可能产生费用。</p>
      <details open={!speech.configured}>
        <summary className="min-h-8 cursor-pointer rounded leading-8 hover:underline">
          <span className={speech.configured ? 'font-medium text-ok' : 'font-medium text-warning'}>TokenDance 凭据：{speech.configured ? '已配置' : '未配置'}</span> · 配置说明
        </summary>
        <p>配置位置</p>
        <code className="block select-all rounded bg-background px-2 py-1">{speech.configPath}</code>
        <p className="mt-1">键名 <code>TOKENDANCE_KEY</code>。已配置不代表服务已验证。</p>
      </details>
    </div>
  </DetailPanel>;
}
