import { test } from './helpers/resource-test.js';
import { decodeAudio, finished, level, probe, ready, renderPreview } from './helpers/export-project.js';
import { expect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, truncateSync } from 'node:fs';
import { join } from 'node:path';

test('全片背景乐循环或截断、随配音压低并淡出，片段合成预览保留原配音', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const { business, root, first, compose } = await ready({ createDirectory, execBytes, openBusiness }, {
    speechSource: "aevalsrc=exprs='if(between(t,0.35,0.85),0,0.15*sin(2*PI*440*t))':s=24000:d=1.25",
  });
  const sourcePath = join(root, 'music.wav');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=0.32', '-af', 'volume=4', sourcePath]);
  const token = business.acquire('user');
  await business.setBackgroundMusic(token, null, sourcePath);
  business.release(token);

  const decode = (path: string) => decodeAudio(execBytes, path);
  const audioDuration = async (path: string) => {
    const metadata = await probe({ execText }, path);
    return Number(metadata.streams.find((stream: { codec_type: string }) => stream.codec_type === 'audio').duration);
  };

  async function previewFirst() {
    const preview = await renderPreview(business, first.id);
    assert.equal(preview?.state, 'succeeded', JSON.stringify(preview));
    return preview;
  }
  const preview = await previewFirst();
  const previewAudio = await decode(preview.output!.path);
  expect(level(previewAudio, 1000, 0.1, 0.25)).toBeLessThan(-60);
  expect(level(previewAudio, 440, 0.1, 0.25)).toBeCloseTo(-16.5, 0);

  const result = await finished(business, business.submitExport().id);
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  expect(result.technicalChecks?.loudnessAfter.integratedLufs).toBeCloseTo(-14, 0);
  const audio = await decode(result.output!.path);
  const speechLevel = level(audio, 440, 0.1, 0.25);
  const musicLevel = level(audio, 1000, 0.1, 0.25);
  expect(speechLevel - musicLevel).toBeGreaterThan(9);
  expect(speechLevel - musicLevel).toBeLessThan(11);
  expect(level(audio, 1000, 0.72, 0.82)).toBeGreaterThan(musicLevel + 4);
  expect(level(audio, 1000, 1.4, 1.55)).toBeGreaterThan(musicLevel - 2);
  expect(level(audio, 1000, 2.46, 2.49)).toBeLessThan(musicLevel - 15);
  expect(await audioDuration(result.output!.path)).toBeCloseTo(2.5, 2);

  async function setPauses(seconds: number[]) {
    const update = business.acquire('codex');
    try {
      const { segments } = business.getSnapshot();
      const saved = await business.modifyBatch(update, { changes: segments.map((expected, index) => ({ kind: 'pause', expected, seconds: seconds[index]! })) });
      expect(saved.summary.applied).toBe(2);
    } finally { business.release(update); }
    await compose();
  }
  await setPauses([0.31, 0.37]);
  const paused = await finished(business, business.submitExport().id);
  expect(paused, JSON.stringify(paused)).toMatchObject({ state: 'succeeded', segmentBoundaries: [
    { start: 0, duration: 1.56 }, { start: 1.56, duration: 1.62, visualStart: 1.56 },
  ] });
  const pausedAudio = await decode(paused.output!.path);
  expect(await audioDuration(paused.output!.path)).toBeCloseTo(3.18, 2);
  expect(level(pausedAudio, 440, 1.57, 1.90)).toBeLessThan(-60);
  expect(level(pausedAudio, 440, 1.96, 2.1)).toBeGreaterThan(-30);
  const firstPauseMusic = level(pausedAudio, 1000, 0.04, 0.24);
  expect(level(pausedAudio, 1000, 1.57, 1.60)).toBeCloseTo(firstPauseMusic, 0);
  expect(level(pausedAudio, 1000, 1.91, 1.92)).toBeCloseTo(firstPauseMusic, 0);
  expect(level(pausedAudio, 1000, 1.96, 2.1)).toBeLessThan(firstPauseMusic - 4);
  await setPauses([0, 0]);
  const revertedPreview = await previewFirst();
  expect(revertedPreview.segmentBoundaries).toEqual(preview.segmentBoundaries);
  expect(await decode(revertedPreview.output!.path)).toEqual(previewAudio);

  const longTrack = join(root, 'long-music.wav');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=3.2', '-af', 'volume=4', longTrack]);
  const previous = business.getSnapshot().backgroundMusic;
  assert.ok(previous);
  const replacement = business.acquire('codex');
  const current = await business.setBackgroundMusic(replacement, previous.id, longTrack);
  business.release(replacement);
  assert.ok(current);
  expect(business.getVisualPreviews().tasks.find(task => task.id === revertedPreview.id)?.current).toBe(true);
  const truncated = await finished(business, business.submitExport().id);
  assert.equal(truncated.state, 'succeeded', JSON.stringify(truncated));
  expect(truncated.segmentBoundaries).toEqual(result.segmentBoundaries);
  const truncatedAudio = await decode(truncated.output!.path);
  expect(level(truncatedAudio, 700, 0.1, 0.25)).toBeGreaterThan(-40);
  expect(await audioDuration(truncated.output!.path)).toBeCloseTo(2.5, 2);

  const media = business.getSnapshot().storage.mediaDirectory;
  const stored = readdirSync(media).find(file => file.startsWith(current.id));
  assert.ok(stored);
  // 保留成片需要的前 2.5 秒，只破坏未混入的尾部，预检仍须完整解码。
  truncateSync(join(media, stored), readFileSync(longTrack).length - 2049);
  const invalid = await finished(business, business.submitExport().id);
  assert.equal(invalid.state, 'failed');
  assert.equal(invalid.completed, 0);
  expect(invalid.issues).toEqual([{ field: 'settings', message: expect.stringMatching(/long-music.wav.*背景乐不可读或不可解码/) }]);
});

test('响度无法测量时停止导出并清理本次文件', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  // 两段可听的配音合计不足一个 400 ms 的综合响度测量窗口。
  const { business, directory } = await ready({ createDirectory, execBytes, openBusiness }, { duration: 0.12 });
  const result = await finished(business, business.submitExport().id);
  expect(result).toMatchObject({ state: 'failed', completed: 2, issues: [] });
  expect(result.message).toContain('无法读取标准化前的响度测量值');
  expect(result.output).toBeUndefined();
  expect(readdirSync(join(directory, 'exports'))).toEqual([]);
});

test('配音时长不是视频帧整倍数时，拼接处不插入静音间隔', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business } = await ready(t, { duration: 0.83 });
  const task = await finished(business, business.submitExport().id);
  assert.equal(task.state, 'succeeded');
  const samples = (await execBytes('ffmpeg', ['-v', 'error', '-i', task.output!.path, '-vn', '-ar', '48000', '-ac', '1', '-f', 'f32le', '-']));
  let square = 0;
  for (let i = 40032; i < 40224; i++) square += samples.readFloatLE(i * 4) ** 2;
  assert.ok(Math.sqrt(square / 192) > 0.05, '0.834–0.838 秒处应已开始第二段配音，不能存在按帧补齐的静音');
  const packets = JSON.parse((await execText('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_packets', '-show_entries', 'packet=pts,duration', '-of', 'json', task.output!.path], { encoding: 'utf8' }))).packets;
  assert.ok(packets.every((packet: { duration: number }) => packet.duration <= 1024), 'AAC 包不能因片段取整增加播放时间间隔');
  for (let i = 1; i < packets.length; i++) assert.equal(packets[i].pts - packets[i - 1].pts, 1024);

});
