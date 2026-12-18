import { test } from './helpers/resource-test.js';
import { decodeAudio, level, ready, renderPreview } from './helpers/export-project.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test.for(['更新的配音不匹配', '重新生成失败', '选中的音频损坏'])('第二句片段合成预览使用最近的有效配音（%s）', { timeout: 60000 }, async (scenario, { createDirectory, execBytes, openBusiness }) => {
  const { root, business, second, waitSpeech, compose, setSpeechAudio, failNextSpeech } = await ready({ createDirectory, execBytes, openBusiness });
  const segmentId = second.id;
  const original = business.getCurrentSpeechAudio(segmentId);
  const { voice } = business.getSpeechStatus();
  async function generate(frequency: number) {
    const path = join(root, `${frequency}.mp3`);
    await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=0.8`, '-ar', '24000', path]);
    setSpeechAudio(path);
    const { id } = business.submitSpeech({ requestId: randomUUID(), segmentId });
    await waitSpeech();
    expect(business.getSpeechStatus().tasks.at(-1)).toMatchObject({ id, state: 'succeeded' });
    return id;
  }
  const selected = await generate(660);
  if (scenario === '更新的配音不匹配') {
    business.setVoice({ ...voice, speechRate: 10 });
    await generate(880);
    business.setVoice(voice);
  } else if (scenario === '重新生成失败') {
    failNextSpeech(429);
    business.submitSpeech({ requestId: randomUUID(), segmentId });
    await waitSpeech();
    expect(business.getSpeechStatus().tasks.at(-1)?.state).toBe('failed');
    const token = business.acquire('codex');
    const expected = business.getSnapshot().segments[1]!;
    await business.modifyBatch(token, { changes: [{ kind: 'pause', expected, seconds: 0.2 }] });
    business.release(token);
    await compose();
  } else {
    writeFileSync(business.getSpeechAudio(selected), '损坏配音');
    expect(readFileSync(original).length).toBeGreaterThan(0);
  }
  const before = business.getSnapshot();
  const task = await renderPreview(business, segmentId);
  expect(business.getSnapshot()).toEqual(before);
  expect(task.preview!.input).toBe(JSON.stringify([before.segments[1], before.exportSettings, voice, selected]));
  if (scenario === '选中的音频损坏') {
    expect(task).toMatchObject({ state: 'failed', current: false, completed: 0, issues: [
      { segmentId, order: 2, field: 'speech', message: expect.stringContaining('配音不可读或不可解码') },
    ] });
    expect(task.output).toBeUndefined();
    return;
  }
  const pause = scenario === '重新生成失败' ? 0.2 : 0;
  expect(task, JSON.stringify(task)).toMatchObject({ state: 'succeeded', current: true, completed: 1,
    segmentBoundaries: [{ segmentId, order: 2, start: 0, duration: 0.8 + pause }] });
  const audio = await decodeAudio(execBytes, task.output!.path);
  expect(level(audio, 660, 0.3, 0.6)).toBeGreaterThan(-30);
  expect(level(audio, 440, 0.3, 0.6)).toBeLessThan(-60);
  expect(level(audio, 880, 0.3, 0.6)).toBeLessThan(-60);
});
