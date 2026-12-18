import { test } from './helpers/resource-test.js';
import { finished, ready } from './helpers/export-project.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('先受理再汇总空项目问题，重复请求共享任务且校验期间锁定', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-export-task-'));
  const business = openBusiness(directory);

  const task = business.submitExport();
  assert.equal(task.state, 'accepted');
  assert.equal(business.submitExport().id, task.id);
  assert.equal(business.getExportTasks().locked, true);
  assert.throws(() => business.acquire('user'), /导出/);
  assert.throws(() => business.addSegment('不能新增'), /导出/);
  assert.throws(() => business.setVoice({ speaker: 'zh_female_vv_uranus_bigtts', speechRate: 0 }), /导出|修改/);
  const result = await finished(business, task.id);
  assert.equal(result.state, 'failed');
  assert.match(result.issues.map(issue => issue.message).join('；'), /空项目/);
  assert.equal(business.getExportTasks().locked, false);
  assert.equal(business.getSpeechStatus().tasks.length, 0);
});

test('汇总逐片段缺失视频和配音，不自动配音或跳过片段', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-export-invalid-'));
  const business = openBusiness(directory);

  const first = business.addSegment('甲').segments[0]!;
  const second = business.addSegment('乙').segments[1]!;
  const task = business.submitExport();
  const result = await finished(business, task.id);
  assert.equal(result.state, 'failed');
  for (const segment of [first, second]) {
    assert.ok(result.issues.some(issue => issue.segmentId === segment.id && issue.order === segment.order && issue.field === 'video'));
    assert.ok(result.issues.some(issue => issue.segmentId === segment.id && issue.field === 'speech'));
  }
  assert.equal(business.getSpeechStatus().tasks.length, 0);
});

test('全片预检汇总背景乐缺失和片段问题，任务占用期间不能修改背景乐', async ({ createDirectory, execBytes, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-music-validation-'));
  const business = openBusiness(directory);
  business.addSegment('缺少画面与配音');
  const sourcePath = join(directory, 'music.wav');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=0.2', sourcePath]);
  const token = business.acquire('codex');
  const backgroundMusic = await business.setBackgroundMusic(token, null, sourcePath);
  business.release(token);
  assert.ok(backgroundMusic);
  const media = business.getSnapshot().storage.mediaDirectory;
  const files = readdirSync(media);
  assert.equal(files.length, 1);
  unlinkSync(join(media, files[0]!));

  const accepted = business.submitExport();
  assert.throws(() => business.acquire('user'), /导出进行中/);
  assert.throws(() => business.acquire('codex'), /导出进行中/);
  await assert.rejects(business.setBackgroundMusic(token, backgroundMusic.id, null), /修改权/);
  const task = await finished(business, accepted.id);
  assert.equal(task.state, 'failed');
  assert.equal(task.completed, 0);
  expect(task.issues).toEqual(expect.arrayContaining([
    { field: 'settings', message: expect.stringMatching(/music.wav.*背景乐不可读或不可解码/) },
    expect.objectContaining({ field: 'speech', order: 1 }),
    expect.objectContaining({ field: 'video', order: 1 }),
  ]));
  assert.equal(task.issues.filter(issue => issue.message.includes('背景乐')).length, 1);
  assert.deepEqual(business.getSnapshot().backgroundMusic, backgroundMusic);
});

for (const owner of ['user', 'codex'] as const) test(`${owner} 持有修改权时拒绝导出，不创建任务且原编辑可以继续`, async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-export-editing-'));
  const business = openBusiness(directory);

  const token = business.acquire(owner);
  const before = business.getSnapshot();
  assert.throws(() => business.submitExport(), owner === 'user' ? /用户正在编辑/ : /Codex 正在修改/);
  assert.deepEqual(business.getExportTasks(), { locked: false, tasks: [] });
  assert.equal(existsSync(join(directory, 'exports')), false);
  assert.deepEqual(business.getSnapshot(), before);
  assert.equal(business.owns(token, owner), true);
  business.addSegment('继续编辑', token);
  business.release(token);
  const task = business.submitExport();
  assert.equal(task.state, 'accepted');
  assert.equal((await finished(business, task.id)).state, 'failed');
});

test('损坏视频、真实时长变化导致起点失效、待更新或损坏配音一次汇总且不产生成片', async ({ createDirectory, execBytes, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, first, second, asset, directory, root } = await ready(t);
  const source = business.getMedia(asset.id, 'source');
  const shorter = join(root, 'short.mp4');
  (await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=96x96:d=0.4', '-c:v', 'libx264', shorter]));
  writeFileSync(source, readFileSync(shorter));
  business.editSegment(first.id, '文案已修改，配音待更新');
  writeFileSync(business.getCurrentSpeechAudio(second.id), '损坏配音');
  let result = await finished(business, business.submitExport().id);
  assert.equal(result.state, 'failed');
  assert.ok(result.issues.some(issue => issue.segmentId === first.id && issue.field === 'start'));
  assert.ok(result.issues.some(issue => issue.segmentId === first.id && issue.message === '配音待更新'));
  assert.ok(result.issues.some(issue => issue.segmentId === second.id && issue.message.includes('不可解码')));
  assert.equal(result.completed, 0);
  writeFileSync(source, '不是视频');
  result = await finished(business, business.submitExport().id);
  assert.equal(result.issues.filter(issue => issue.field === 'video' && issue.message.includes('不可读或不可解码')).length, 2);
  assert.equal(business.getSpeechStatus().tasks.length, 2);
  assert.deepEqual(readdirSync(join(directory, 'exports')), []);
});

for (const { name, source } of [
  { name: '完全静音', source: 'anullsrc=r=24000:cl=mono:d=0.8' },
  { name: '低于 −50 dBFS', source: 'sine=frequency=440:duration=0.8,volume=-36dB' },
]) test(`有效配音${name}时在校验阶段定位到口播片段`, async ({ createDirectory, execBytes, openBusiness }) => {
  const { business, directory, root, second } = await ready({ createDirectory, execBytes, openBusiness });
  const silent = join(root, 'silent.mp3');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, '-ar', '24000', silent]);
  writeFileSync(business.getCurrentSpeechAudio(second.id), readFileSync(silent));
  const result = await finished(business, business.submitExport().id);
  expect(result).toMatchObject({ state: 'failed', completed: 0, issues: [{
    segmentId: second.id, order: second.order, field: 'speech', message: '配音为静音，请重新生成',
  }] });
  expect(result.output).toBeUndefined();
  expect(readdirSync(join(directory, 'exports'))).toEqual([]);
});

test('配音刚受理及生成时拒绝导出且不创建任务，结束后恢复前置校验', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-export-speech-lock-'));
  let finish!: (response: Response) => void;
  const business = openBusiness(directory, { configPath: '.env', key: () => 'key', fetch: (async () => new Promise<Response>(resolve => { finish = resolve; })) as typeof fetch });

  const segment = business.addSegment('配音尚未完成').segments[0]!;
  business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
  assert.equal(business.getSpeechStatus().tasks[0]!.state, 'accepted');
  assert.throws(() => business.submitExport(), /配音任务尚未结束/);
  assert.deepEqual(business.getExportTasks(), { locked: false, tasks: [] });
  assert.equal(existsSync(join(directory, 'exports')), false);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(business.getSpeechStatus().tasks[0]!.state, 'running');
  assert.throws(() => business.submitExport(), /配音任务尚未结束/);
  assert.deepEqual(business.getExportTasks(), { locked: false, tasks: [] });
  assert.equal(existsSync(join(directory, 'exports')), false);
  assert.equal(business.getSpeechStatus().tasks.length, 1);
  assert.throws(() => business.acquire('user'), /配音/);
  finish(new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n'));
  await expect.poll(() => business.getSpeechStatus().locked).toBeFalsy();
  const token = business.acquire('user'); business.release(token);
  const result = await finished(business, business.submitExport().id);
  assert.equal(result.state, 'failed');
  assert.ok(result.issues.some(issue => issue.field === 'video'));
  assert.ok(result.issues.every(issue => !/配音任务尚未结束/.test(issue.message)));

});

test('兼容视频写入口保留关联和起点，未保存编排时拒绝自动均分或贯穿导出', async ({ createDirectory, execBytes, openBusiness }) => {
  const { business, asset } = await ready({ createDirectory, execBytes, openBusiness });
  const token = business.acquire('codex');
  await business.modifyBatch(token, { changes: [{ kind: 'videos', expected: business.getSnapshot().segments[0]!, videos: [{ assetId: asset.id, start: 0 }, { assetId: asset.id, start: 0.6 }] }] });
  business.release(token);
  const result = await finished(business, business.submitExport().id);
  assert.equal(result.state, 'failed');
  assert.ok(result.issues.some(issue => issue.message.includes('编排缺失')));
  assert.equal(business.getSnapshot().segments[0]!.additionalVideos?.[0]?.start, 0.6);
});
