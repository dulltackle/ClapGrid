import type { ResourceFixtures } from './resource-test.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { openBusiness } from '../../src/business/index.js';
import type { ExportTask } from '../../src/shared/contracts.js';

export async function finished(business: ReturnType<typeof openBusiness>, id: string): Promise<ExportTask> {
  let task: ExportTask | undefined;
  await expect.poll(() => {
    task = business.getExportTasks().tasks.find(task => task.id === id);
    return task?.state;
  }, { timeout: 60000, message: `导出任务 ${id} 未结束` }).toSatisfy(state => ['failed', 'cancelled', 'succeeded', 'interrupted'].includes(state));
  return task!;
}

export async function ready(t: Pick<ResourceFixtures, 'createDirectory' | 'execBytes' | 'openBusiness'>, options: { duration?: number; sar?: number; speechSource?: string } = {}) {
  const root = t.createDirectory(join(tmpdir(), 'clapgrid-render-'));
  const source = join(root, 'source.mp4'); const audio = join(root, 'speech.mp3');
  (await t.execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=96x96:r=25:d=0.4', '-f', 'lavfi', '-i', 'color=c=blue:s=96x96:r=25:d=0.6', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=1', '-filter_complex', `[0:v][1:v]concat=n=2:v=1:a=0,setsar=${options.sar ?? 1}[v]`, '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-c:a', 'aac', source]));
  (await t.execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', options.speechSource ?? `sine=frequency=440:duration=${options.duration ?? 0.8}`, '-ar', '24000', audio]));
  let failSpeech: number | undefined;
  let payload = readFileSync(audio).toString('base64');
  const directory = join(root, 'project');
  const business = t.openBusiness(directory, { key: () => 'test-key', configPath: '.env', fetch: (async () => failSpeech
    ? new Response('失败', { status: failSpeech })
    : new Response(`data: {"code":0,"data":"${payload}"}\n\ndata: {"code":20000000}\n\n`)) as typeof fetch });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= business.close();

  const token = business.acquire('codex');
  const asset = await business.importVideo(token, { sourcePath: source });
  const first = business.addSegment('第一句字幕，整句随配音显示。', token).segments[0]!;
  const second = business.addSegment('第二句字幕', token).segments[1]!;
  await business.modifyBatch(token, { changes: [
    { kind: 'video', expected: first, assetId: asset.id, start: 0.6 },
    { kind: 'video', expected: second, assetId: asset.id, start: 0 },
  ] });
  const expected = business.getSnapshot().exportSettings;
  await business.setExportSettings(token, { expected, settings: { ...expected, fps: 25 } });
  business.release(token);
  const waitSpeech = async () => {
    await expect.poll(() => business.getSpeechStatus().locked).toBeFalsy();
    assert.equal(business.getSpeechStatus().locked, false);
  };
  for (const segment of [first, second]) { business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id }); await waitSpeech(); }
  const compose = async () => {
    const editing = business.acquire('codex');
    try {
      for (const segment of business.getSnapshot().segments) {
        const context = await business.getVisualContext(segment.id);
        const reference = context.segment.video!;
        await business.modifyBatch(editing, { changes: [{ kind: 'composition', expected: context.segment, plan: { duration: context.duration, layers: [{ assetId: reference.assetId, role: 'background', from: 0, to: context.duration, start: reference.start, x: 0, y: 0, width: 1, height: 1, z: 0 }] } }] });
      }
    } finally { business.release(editing); }
  };
  await compose();
  return { root, directory, business, close, asset, first, second, waitSpeech, compose,
    setSpeechAudio: (path: string) => { payload = readFileSync(path).toString('base64'); },
    failNextSpeech: (status = 500) => { failSpeech = status; } };
}

export async function probe(t: Pick<ResourceFixtures, 'execText'>, path: string) { return JSON.parse((await t.execText('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], { encoding: 'utf8' }))); }

export function decodeAudio(execBytes: ResourceFixtures['execBytes'], path: string) {
  return execBytes('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
}

export function level(audio: Buffer, frequency: number, from: number, to: number) {
  let real = 0; let imaginary = 0;
  const start = Math.round(from * 48000); const end = Math.round(to * 48000);
  for (let i = start; i < end; i++) {
    const sample = audio.readFloatLE(i * 4);
    const phase = 2 * Math.PI * frequency * i / 48000;
    real += sample * Math.cos(phase); imaginary += sample * Math.sin(phase);
  }
  return 20 * Math.log10(2 * Math.hypot(real, imaginary) / (end - start));
}

export async function renderPreview(business: ReturnType<typeof openBusiness>, segmentId: string) {
  const submitted = business.submitPreview(segmentId);
  expect(submitted).toMatchObject({ state: 'accepted', total: 1, preview: { segmentId } });
  await expect.poll(() => business.getVisualPreviews().locked, { timeout: 30000 }).toBe(false);
  return business.getVisualPreviews().tasks.find(task => task.id === submitted.id)!;
}

export async function rendering(business: ReturnType<typeof openBusiness>, id: string) {
  let task: ExportTask | undefined;
  await expect.poll(() => {
    task = business.getExportTasks().tasks.find(task => task.id === id);
    return task?.state;
  }, { timeout: 10000, message: `导出任务 ${id} 未进入渲染` }).toSatisfy(state => ['rendering', 'failed', 'cancelled', 'succeeded', 'interrupted'].includes(state));
  assert.equal(task!.state, 'rendering', JSON.stringify(task));
}
