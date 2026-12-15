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
  return JSON.stringify([segment, snapshot.exportSettings, voice, taskId]);
}
