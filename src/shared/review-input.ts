import type { Segment, Snapshot, SpeechStatus, SpeechTask, Voice } from './contracts.js';

export function speechInputMatcher(segments: Segment[], settings: Voice) {
  const texts = new Map(segments.map(segment => [segment.id, segment.text]));
  return (task: Pick<SpeechTask, 'segmentId' | 'input'>) => texts.get(task.segmentId) === task.input.text
    && settings.speaker === task.input.voice.speaker && settings.speechRate === task.input.voice.speechRate;
}

export function previewInput(snapshot: Snapshot, segmentId: string, speech: SpeechStatus) {
  const segment = snapshot.segments.find(segment => segment.id === segmentId);
  const taskId = speech.audio.filter(audio => audio.segmentId === segmentId && audio.valid).at(-1)?.taskId;
  return previewIdentity(snapshot, segment, speech.voice, taskId);
}

export function previewIdentity(snapshot: Snapshot, segment: Segment | undefined, voice: Voice, taskId?: string) {
  // 格式 2 未记录停顿。保留零停顿预览的原输入标识。
  const { pause, ...visualInput } = segment ?? {};
  return JSON.stringify([pause ? segment : segment && visualInput, snapshot.projectStyle?.styleId ?? null, snapshot.exportSettings, voice, taskId]);
}
