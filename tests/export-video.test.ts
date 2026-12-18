import { test, type ResourceFixtures } from './helpers/resource-test.js';
import { finished, probe, ready, rendering } from './helpers/export-project.js';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function frame(t: Pick<ResourceFixtures, 'execBytes'>, path: string, seconds: number) { return t.execBytes('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', path, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 * 1024 * 1024 }); }
function pixel(data: Buffer, x: number, y: number) { return [...data.subarray((y * 1920 + x) * 3, (y * 1920 + x) * 3 + 3)]; }

test('真实全片按项目顺序导出：起点、冻结、留边、默认字幕与 MP4 参数，失败的最新配音不妨碍有效旧配音', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const t = { createDirectory, execBytes, execText, openBusiness };
  const { business, first, second, failNextSpeech, waitSpeech, directory, asset } = await ready(t);
  const table = business.connectTable(); business.selectSegments(table, [second.id]);
  failNextSpeech(); business.submitSpeech({ requestId: randomUUID(), segmentId: first.id }); await waitSpeech();
  const accepted = business.submitExport();
  await rendering(business, accepted.id);
  writeFileSync(business.getMedia(asset.id, 'source'), '原视频已在外部修改');
  writeFileSync(business.getCurrentSpeechAudio(first.id), '原配音已在外部修改');
  const result = await finished(business, accepted.id);
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  assert.equal(result.total, 2); assert.equal(result.completed, 2);
  assert.deepEqual(result.warnings.map(issue => issue.segmentId), [first.id]);
  const path = result.output!.path;
  assert.equal(path.startsWith(join(directory, 'exports')), true);
  const media = (await probe(t, path)); const video = media.streams.find((stream: any) => stream.codec_type === 'video');
  assert.deepEqual([video.codec_name, video.width, video.height, video.r_frame_rate], ['h264', 1920, 1080, '25/1']);
  assert.equal(media.streams.filter((stream: any) => stream.codec_type === 'audio').length, 1);
  const samples = (await execBytes('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ar', '48000', '-ac', '1', '-f', 'f32le', '-']));
  const energy = (hz: number) => {
    let sine = 0; let cosine = 0;
    for (let i = 2400; i < 24000; i++) { const value = samples.readFloatLE(i * 4); sine += value * Math.sin(2 * Math.PI * hz * i / 48000); cosine += value * Math.cos(2 * Math.PI * hz * i / 48000); }
    return sine * sine + cosine * cosine;
  };
  assert.ok(energy(440) > 100 * energy(1000), '只有配音，没有原视频的 1000 Hz 原声');

  assert.ok(Number(media.format.duration) >= 1.6 && Number(media.format.duration) < 1.8);
  const start = (await frame(t, path, 0.1)); const frozen = (await frame(t, path, 0.65)); const next = (await frame(t, path, 0.9));
  assert.ok(pixel(start, 960, 100)[2]! > 200, '第一片段从蓝色画面开始');
  assert.ok(pixel(frozen, 960, 100)[2]! > 200, '视频不足时蓝色末帧冻结');
  assert.ok(pixel(next, 960, 100)[0]! > 200, '第二片段紧接红色画面');
  assert.ok(pixel(start, 10, 100).every(value => value < 5), '方形视频等比缩放留边');
  let white = 0;
  for (let y = 850; y < 1070; y++) for (let x = 120; x < 1420; x++) if (pixel(start, x, y).every(value => value > 210)) white++;
  assert.ok(white > 300, '底部有默认绘制的白色字幕像素');
  assert.deepEqual(readdirSync(join(directory, 'exports')), [path.split('/').at(-1)]);
});

test('再次导出使用新内容和设置，生成唯一文件且保留原成片，长文案仍可导出', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const t = { createDirectory, execBytes, execText, openBusiness };
  const { business, first, waitSpeech, compose } = await ready(t);
  const original = await finished(business, business.submitExport().id);
  assert.equal(original.state, 'succeeded');
  const before = readFileSync(original.output!.path);
  const long = '这是一句完整显示的长文案，用于验证字幕能够自动换行而不被拆成多个片段。'.repeat(5);
  business.editSegment(first.id, long);
  business.submitSpeech({ requestId: randomUUID(), segmentId: first.id }); await waitSpeech();
  await compose();
  const token = business.acquire('user'); const expected = business.getSnapshot().exportSettings;
  await business.setExportSettings(token, { expected, settings: { ...expected, codec: 'mpeg4', fps: 30 } }); business.release(token);
  const result = await finished(business, business.submitExport().id);
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  assert.equal(result.total, 2); assert.notEqual(result.output!.path, original.output!.path);
  assert.deepEqual(readFileSync(original.output!.path), before);
  assert.ok(existsSync(result.output!.path));
  const media = (await probe(t, result.output!.path)); const video = media.streams.find((stream: any) => stream.codec_type === 'video');
  assert.deepEqual([video.codec_name, video.r_frame_rate], ['mpeg4', '30/1']);
  assert.ok(result.warnings.every(issue => issue.field === 'video'));
  const image = (await frame(t, result.output!.path, 0.1));
  let whites = 0;
  for (let y = 940; y < 1000; y++) {
    for (let x = 120; x < 1780; x++) if (pixel(image, x, y).every(value => value > 220)) whites++;
  }
  assert.ok(whites > 300, '新成片保留默认绘制的长文案');
});

test('非方形像素视频按显示宽高比缩放，不能压成方形', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business } = await ready(t, { sar: 2 });
  const task = await finished(business, business.submitExport().id);
  assert.equal(task.state, 'succeeded');
  const image = (await frame(t, task.output!.path, 0.1));
  assert.ok(pixel(image, 100, 540)[2]! > 200, '2:1 显示比例应铺满宽度');
  assert.ok(pixel(image, 960, 10).every(value => value < 5), '上下留边保持显示比例');
});

test('合法起点落在视频末帧持续区间内时，使用末帧冻结而不是丢失画面', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, asset, compose } = await ready(t);
  const token = business.acquire('user');
  await business.modifyBatch(token, { changes: [{ kind: 'video', expected: business.getSnapshot().segments[0]!, assetId: asset.id, start: 0.99 }] }); business.release(token);
  await compose();
  const task = await finished(business, business.submitExport().id);
  assert.equal(task.state, 'succeeded', JSON.stringify(task));
  assert.ok(pixel((await frame(t, task.output!.path, 0.1)), 960, 100)[2]! > 200);
});

test('成片提供含字幕和声音的浏览器兼容预览，MP4 原文件仍独立保留', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const t = { createDirectory, execBytes, execText, openBusiness };
  const { business } = await ready(t);
  const task = await finished(business, business.submitExport().id);
  assert.equal(task.state, 'succeeded');
  assert.ok(task.output!.previewUrl);
  const preview = business.getExportFile(task.id, 'preview');
  const media = (await probe(t, preview));
  assert.equal(media.streams.find((stream: any) => stream.codec_type === 'video').codec_name, 'vp8');
  assert.equal(media.streams.find((stream: any) => stream.codec_type === 'audio').codec_name, 'vorbis');
  assert.equal(business.getExportFile(task.id), task.output!.path);
});
