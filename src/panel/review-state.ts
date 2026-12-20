import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { queryExports, queryStatus, querySpeech, queryVisualPreviews } from '../shared/client.js';
import type { ExportTask, ServiceStatus, SpeechStatus, SpeechTask, Voice } from '../shared/contracts.js';
import { previewInput, speechInputMatcher } from '../shared/review-input.js';
import { isTaskInProgress } from './export-tasks.js';
import { panelServiceUrl } from './service-url.js';

export type Check = '正在核对' | '核对失败';
export type ReviewedSpeech = Omit<SpeechStatus, 'audio'> & {
  audio: (SpeechStatus['audio'][number] & { check?: Check })[];
};
export type ReviewedPreview = ExportTask & { check?: Check };

type Read<T> = { value?: T; confirmed: number; failed?: number; failures: number; error?: string };

function useReviewQuery<T>(load: (url: string) => Promise<T>, version: RefObject<number>, accept?: (value: T, started: number) => void) {
  const [read, setRead] = useState<Read<T>>({ confirmed: -1, failures: 0 });
  const pending = useRef<Promise<T> | null>(null);
  const refresh = () => {
    if (pending.current) return pending.current;
    const started = version.current;
    const result = load(panelServiceUrl()).finally(() => { pending.current = null; });
    pending.current = result;
    void result.then(value => {
      accept?.(value, started);
      setRead({ value, confirmed: started, failures: 0 });
    }, (error: Error) => {
      setRead(previous => ({ ...previous, error: error.message, failed: started, failures: previous.failures + 1 }));
    });
    return result;
  };
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, []);
  const refreshAfterAction = async () => {
    if (pending.current) await pending.current.catch(() => undefined);
    return refresh();
  };
  return { read, refresh, refreshAfterAction };
}

function check(read: Read<unknown>, changed = 0): Check | undefined {
  if (read.confirmed >= changed && read.failures < 2) return;
  return read.failed !== undefined && read.failed >= changed ? '核对失败' : '正在核对';
}

type Changes = { speech: number; preview: number; submitted: number };
type Project = { status?: ServiceStatus; externalOwner?: 'codex' | 'user'; changes: Map<string, Changes> };

export function useReviewState(disconnected: boolean) {
  const version = useRef(0);
  const [{ status, changes, externalOwner }, setProject] = useState<Project>({ changes: new Map() });
  const [voiceInput, setVoiceInput] = useState<{ voice: Voice; speech: number; preview: number }>();
  const acceptVoice = (voice: Voice, started?: number) => {
    const accepted = ++version.current;
    setVoiceInput(previous => {
      if (previous && started !== undefined && started < previous.speech) return previous;
      if (previous && JSON.stringify(previous.voice) === JSON.stringify(voice)) return previous;
      return { voice, speech: started ?? accepted, preview: previous ? accepted : 0 };
    });
  };
  const { read: recordings, refresh: refreshSpeech, refreshAfterAction: verifyRetry } = useReviewQuery(querySpeech, version,
    (result, started) => acceptVoice(result.voice, started));
  const { read: previews } = useReviewQuery(queryVisualPreviews, version);
  const { read: exports, refreshAfterAction: refreshExports } = useReviewQuery(queryExports, version);
  // 断线前发出的明细查询即使迟到，也不能在重连后恢复旧进度。
  const [connectedSince, setConnectedSince] = useState(0);
  const wasDisconnected = useRef(false);
  useLayoutEffect(() => {
    if (wasDisconnected.current && !disconnected) setConnectedSince(++version.current);
    wasDisconnected.current = disconnected;
  }, [disconnected]);
  const current = <T,>(read: Read<T>) => !disconnected && read.confirmed >= connectedSince && !read.failures ? read.value : undefined;

  // 查询以发起时刻为准。即使连续保存后输入又相同，之前的响应也不能重新确认产物。
  const [submission, setSubmission] = useState<{ task: SpeechTask | ExportTask; version: number }>();
  const pollStatus = async () => ({ started: version.current, next: await queryStatus(panelServiceUrl()) });
  const setStatus = (next: ServiceStatus, started?: number) => {
    if (started !== undefined && !next.taskLocked) setSubmission(previous => previous && previous.version > started ? previous : undefined);
    const accepted = ++version.current;
    setProject(previous => {
      const before = previous.status?.snapshot;
      const after = next.snapshot;
      const old = new Map(before?.segments.map(segment => [segment.id, segment]));
      const settingsChanged = JSON.stringify(before?.exportSettings) !== JSON.stringify(after.exportSettings);
      const changes = new Map<string, Changes>();
      for (const segment of after.segments) {
        const prior = old.get(segment.id);
        const last = previous.changes.get(segment.id);
        changes.set(segment.id, {
          submitted: last?.submitted ?? 0,
          speech: before && prior?.text !== segment.text ? accepted : last?.speech ?? 0,
          preview: before && (settingsChanged || JSON.stringify(prior) !== JSON.stringify(segment)) ? accepted : last?.preview ?? 0,
        });
      }
      return { status: next, changes, externalOwner: started !== undefined ? next.modification?.owner : undefined };
    });
  };

  const acceptSubmission = (task: SpeechTask | ExportTask) => {
    const submitted = ++version.current;
    if (task.state === 'accepted' || task.state === 'running' || task.state === 'cleaning') setSubmission({ task, version: submitted });
    if (!('requestId' in task)) return;
    const id = task.segmentId;
    setProject(previous => {
      const prior = previous.changes.get(id);
      if (!prior) return previous;
      return { ...previous, changes: new Map(previous.changes).set(id, { ...prior, submitted }) };
    });
    void refreshSpeech();
  };

  const review = useMemo(() => {
    const raw = recordings.value;
    const voice = voiceInput?.voice;
    const matches = status && voice && speechInputMatcher(status.snapshot.segments, voice);
    const changed = (id: string, kind: 'speech' | 'preview') => Math.max(changes.get(id)?.[kind] ?? 0, voiceInput?.[kind] ?? 0);
    const speechCheck = (id: string) => check(recordings, changed(id, 'speech'));
    const possible = raw && voice && matches && { ...raw, voice, audio: raw.audio.map(audio => ({ ...audio, confirmed: audio.valid, valid: matches(audio) })) };
    const speech: ReviewedSpeech | undefined = possible && { ...possible, audio: possible.audio.map(({ confirmed, ...audio }) => {
      const pending = audio.valid ? speechCheck(audio.segmentId) : undefined;
      return { ...audio, check: pending, valid: audio.valid && confirmed && !pending };
    }) };
    const visualPreviews: ReviewedPreview[] = (previews.value?.tasks ?? []).map(task => {
      if (!task.preview || !task.output || task.state !== 'succeeded') return task;
      const { segmentId, input } = task.preview;
      if (status && possible && input !== previewInput(status.snapshot, segmentId, possible)) return { ...task, current: false };
      const pending = check(previews, changed(segmentId, 'preview')) ?? speechCheck(segmentId);
      return { ...task, check: pending, current: !pending && !!task.current && !!speech && !!status && input === previewInput(status.snapshot, segmentId, speech) };
    });
    const recordingCheck = (id: string) => {
      const retained = possible?.audio.filter(audio => audio.segmentId === id);
      const submission = check(recordings, changes.get(id)?.submitted);
      if (!retained?.length) return submission;
      if (retained.some(audio => audio.valid)) return submission ?? speechCheck(id);
      return submission === '正在核对' ? submission : undefined;
    };
    return { speech, visualPreviews, recordingCheck, speechCheck: check(recordings), previewCheck: check(previews) };
  }, [status, changes, voiceInput, recordings, previews]);
  const lastConnected = useRef(review);
  useLayoutEffect(() => {
    if (!disconnected) lastConnected.current = review;
  }, [review, disconnected]);
  // 提交回执早于轮询。只有提交后发出的明细查询或项目解锁确认能取代它。
  const submitted = submission && submission.version >= connectedSince &&
    ('requestId' in submission.task ? recordings : submission.task.preview ? previews : exports).confirmed < submission.version
    ? submission.task : undefined;
  const visible = disconnected ? lastConnected.current : review;
  const staleSpeech = disconnected || recordings.confirmed < connectedSince;
  const stalePreviews = disconnected || previews.confirmed < connectedSince;
  const speech = visible.speech;
  return { ...visible, status, pollStatus, setStatus, externalOwner, acceptVoice, acceptSubmission, verifyRetry,
    speech: staleSpeech && speech ? { ...speech, tasks: speech.tasks.filter(task => task.state !== 'accepted' && task.state !== 'running') } : speech,
    recordingCheck: staleSpeech ? () => check(recordings, connectedSince) ?? '正在核对' as const : visible.recordingCheck,
    visualPreviews: stalePreviews ? visible.visualPreviews.filter(task => !isTaskInProgress(task)) : visible.visualPreviews,
    taskReports: { submitted, speech: current(recordings), exports: current(exports), previews: current(previews) },
    exportTasks: exports.value?.tasks ?? [], exportError: exports.error ?? '', refreshExports,
    speechFailed: !disconnected && recordings.failures >= 2, previewFailed: !disconnected && previews.failures >= 2 };
}
