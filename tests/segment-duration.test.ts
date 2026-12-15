import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, vi } from 'vitest';
import { querySpeech, queryStatus, queryVisualContext, queryVisualPreviews } from '../src/shared/client.js';
import { pageProject } from './helpers/page-project.js';
import { test, type ResourceFixtures } from './helpers/resource-test.js';

type Resources = Pick<ResourceFixtures, 'createDirectory' | 'execBytes' | 'startService'>;

async function durationProject(resources: Resources, pause: number, speech?: { rate: number; samples: number }) {
  const p = await pageProject(resources, speech, true);
  const sourcePath = join(p.root, 'background.mp4');
  await resources.execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:d=2:r=25', '-c:v', 'libx264', sourcePath]);
  const { asset } = await p.post('/api/codex/import-material', { sourcePath });
  const segment = async () => (await queryStatus(p.service.url)).snapshot.segments[0]!;
  const modify = async (change: object) => p.post('/api/codex/modify', { changes: [{ ...change, expected: await segment() }] });
  if (pause) expect((await modify({ kind: 'pause', seconds: pause })).summary.applied).toBe(1);
  expect((await modify({ kind: 'materials', assetIds: [asset.id] })).summary.applied).toBe(1);
  const context = () => queryVisualContext(p.service.url, p.segmentId);
  const saveDuration = (duration: number) => modify({ kind: 'composition', plan: { duration, layers: [
    { assetId: asset.id, role: 'background', from: 0, to: duration, start: 0, x: 0, y: 0, width: 1, height: 1, z: 0 },
  ] } });
  return { ...p, context, saveDuration };
}

test('24 kHz 原配音加停顿按完整精度校验，接近边界的编排与完整时长对照组都能合成', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await durationProject({ createDirectory, execBytes, startService }, 0.31, { rate: 24000, samples: 24004 });
  const context = await p.context();
  expect(context.duration).toBe(1.3101666666666667);
  for (const duration of [1.309167, context.duration]) {
    expect((await p.saveDuration(duration)).summary.applied).toBe(1);
    const saved = await p.context();
    expect(saved).toMatchObject({ compositionCurrent: true, segment: { composition: { duration, layers: [{ from: 0, to: duration }] } } });
    expect((await p.saveDuration(1.311167)).results[0]).toMatchObject({ outcome: 'failed', message: expect.stringContaining('片段时长') });
    expect((await p.context()).segment.composition).toEqual(saved.segment.composition);
    for (const kind of ['preview', 'export'] as const) {
      const task = await p.task(kind);
      expect(task, JSON.stringify(task.issues)).toMatchObject({ state: 'succeeded', segmentBoundaries: [{ start: 0, duration: 1.310167 }] });
      const output = await fetch(p.service.url + task.output!.url);
      expect(output.ok).toBe(true);
      expect((await output.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
  }
});

test('44.1 kHz 配音重采样跨过编排容差时，预览和相邻片段仍按原配音衔接', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await durationProject({ createDirectory, execBytes, startService }, 0, { rate: 44100, samples: 44104 });
  expect((await p.saveDuration(0.9991)).summary.applied).toBe(1);
  const context = await p.context();
  expect(context).toMatchObject({ duration: 1.0000907029478459, compositionCurrent: true });
  const preview = await p.task();
  expect(preview, JSON.stringify(preview.issues)).toMatchObject({ state: 'succeeded', segmentBoundaries: [{ duration: 1.000091 }] });

  await p.post('/api/codex/modify', { changes: [{ kind: 'add', text: '下一句' }] });
  const second = (await queryStatus(p.service.url)).snapshot.segments[1]!;
  await p.post('/api/speech/submit', { requestId: crypto.randomUUID(), segmentId: second.id });
  await expect.poll(async () => (await querySpeech(p.service.url)).locked).toBe(false);
  const layer = context.segment.composition!.layers[0]!;
  await p.save([{ ...layer, to: context.duration }], [context.assets[0]!.id], second.id);
  const result = await p.task('export');
  expect(result, JSON.stringify(result.issues)).toMatchObject({ state: 'succeeded', segmentBoundaries: [
    { start: 0, duration: 1.000091 }, { start: 1.000091, duration: 1.000091 },
  ] });
});

test.for([
  { name: '转码偏差恰好 1 毫秒可合成，多一个采样点只报告配音转码异常', pause: 0.31, speech: { rate: 24000, samples: 24004 }, plan: 1.309167, duration: 1.310167, rate: 48000, accepted: 48056, rejected: 48057 },
  // 48 kHz 下 0.8 毫秒是 38.4 个采样点，用 40 kHz WAV 精确构造 1.0008 秒。
  { name: '编排短 0.8 毫秒、转码长 0.8 毫秒时不交叉比较', pause: 0, plan: 0.9992, duration: 1, rate: 40000, accepted: 40032, rejected: 39959 },
  { name: '编排偏长、转码短 1 毫秒时仍按原配音时长合成', pause: 0, plan: 1.0008, duration: 1, rate: 48000, accepted: 47952, rejected: 47951 },
])('$name', { timeout: 60000 }, async ({ pause, speech, plan, duration, rate, accepted, rejected }, { createDirectory, execBytes, execText, startService, onTestFinished }) => {
  const bin = createDirectory(join(tmpdir(), 'clapgrid-transcode-'));
  const ffmpeg = (await execText('which', ['ffmpeg'], { encoding: 'utf8' })).trim();
  const wav = join(bin, 'converted.wav');
  writeFileSync(join(bin, 'ffmpeg'), `#!/bin/bash
case "\${!#}" in
  */audio-0.wav) exec cp "${wav}" "\${!#}" ;;
esac
exec "${ffmpeg}" "$@"
`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const p = await durationProject({ createDirectory, execBytes, startService }, pause, speech);
  expect((await p.saveDuration(plan)).summary.applied).toBe(1);
  for (const samples of [rejected, accepted]) {
    const source = samples === rejected ? 'anullsrc=channel_layout=mono' : 'sine=frequency=440';
    await execBytes(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `${source}:sample_rate=${rate},atrim=end_sample=${samples}`, wav]);
    for (const kind of ['preview', 'export'] as const) {
      const task = await p.task(kind);
      if (samples === accepted) {
        expect(task, JSON.stringify(task.issues)).toMatchObject({ state: 'succeeded', segmentBoundaries: [{ duration }] });
        if (kind === 'preview' && duration === 1) {
          const length = await execText('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', task.output!.path], { encoding: 'utf8' });
          expect(Number(length)).toBe(duration);
        }
      } else {
        expect(task).toMatchObject({ state: 'failed', issues: [
          { field: 'speech', segmentId: p.segmentId, order: 1, message: expect.stringContaining('配音转码异常') },
        ] });
        expect(task.output).toBeUndefined();
        expect((await p.context()).compositionCurrent).toBe(true);
      }
    }
  }
});

test('重新配音只按当前片段时长核对编排，旧预览待更新，超差后拒绝沿用编排', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await durationProject({ createDirectory, execBytes, startService }, 0);
  expect((await p.saveDuration(1.0008)).summary.applied).toBe(1);
  const previous = await p.task();
  expect(previous).toMatchObject({ state: 'succeeded', current: true });
  async function regenerate(samples: number) {
    const path = join(p.root, `speech-${samples}.wav`);
    await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=sample_rate=40000,atrim=end_sample=${samples}`, path]);
    const audio = readFileSync(path).toString('base64');
    p.options.speechRuntime.fetch = async () => new Response(`data: {"code":0,"data":"${audio}"}\n\ndata: {"code":20000000}\n\n`);
    await p.post('/api/speech/submit', { requestId: crypto.randomUUID(), segmentId: p.segmentId });
    await expect.poll(async () => (await querySpeech(p.service.url)).locked).toBe(false);
    return p.context();
  }
  expect(await regenerate(40064)).toMatchObject({ duration: 1.0016, compositionCurrent: true });
  expect((await queryVisualPreviews(p.service.url)).tasks).toContainEqual(expect.objectContaining({ id: previous.id, current: false }));
  expect(await regenerate(40073)).toMatchObject({ duration: 1.001825, compositionCurrent: false });
  for (const kind of ['preview', 'export'] as const) {
    expect(await p.task(kind)).toMatchObject({ state: 'failed', issues: [
      { field: 'video', segmentId: p.segmentId, message: expect.stringContaining('编排时长') },
    ] });
  }
});

test.for([
  { pause: 0, samples: 24000, seconds: 1 },
  { pause: 0.31, samples: 24000, seconds: 1.31 },
  { pause: 0.31, samples: 96096, seconds: 4.314 },
  { pause: 0.05, samples: 4830, seconds: 0.25125 },
])('片段 $seconds 秒、停顿 $pause 秒时，编排时长双向偏差不超过 1 毫秒才可保存并沿用', async ({ pause, samples, seconds }, { createDirectory, execBytes, startService }) => {
  const p = await durationProject({ createDirectory, execBytes, startService }, pause, { rate: 24000, samples });
  for (const direction of [-1, 1]) {
    for (const offset of [0.0009999, 0.001]) {
      const duration = seconds + direction * offset;
      expect((await p.saveDuration(duration)).summary.applied, String(duration)).toBe(1);
      expect(await p.context()).toMatchObject({ compositionCurrent: true, segment: { composition: { duration, layers: [{ from: 0, to: duration }] } } });
    }
    const before = await p.context();
    const rejected = await p.saveDuration(seconds + direction * 0.0010001);
    expect(rejected.results[0]).toMatchObject({ outcome: 'failed', message: expect.stringContaining('片段时长') });
    expect((await p.context()).segment.composition).toEqual(before.segment.composition);
  }
});
