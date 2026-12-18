import { test } from './helpers/resource-test.js';
import { finished, ready, rendering } from './helpers/export-project.js';
import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

test('预览发布后成片目标冲突：撤销本次预览，不覆盖或删除原有文件', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, directory } = await ready(t);
  const task = business.submitExport();
  const exports = join(directory, 'exports');
  mkdirSync(exports, { recursive: true });
  const collision = join(exports, `${task.createdAt.replace(/[:.]/g, '-')}-${task.id}.mp4`);
  writeFileSync(collision, '原有文件');
  const result = await finished(business, task.id);
  assert.equal(result.state, 'failed');
  assert.match(result.message, /EEXIST/);
  assert.equal(result.completed, result.total);
  assert.deepEqual(readdirSync(exports), [collision.split('/').at(-1)]);
  assert.equal(readFileSync(collision, 'utf8'), '原有文件');
  assert.equal(existsSync(join(business.getSnapshot().storage.mediaDirectory, `${task.id}.export.webm`)), false);
  assert.throws(() => business.getExportFile(task.id), /导出未成功/);
  assert.equal(business.getExportTasks().locked, false);
});

test('成片和预览已发布后在清理期间取消：撤销两份文件，终态保存前保持占用', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness, onTestFinished, openConnection }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, directory } = await ready(t);
  const task = business.submitExport();
  const workspace = join(directory, 'exports', `.work-${task.id}`);
  let cleaning = false;
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const remove = fs.rm;
  // 只延迟本次真实目录删除，精确控制取消发生在清理尚未完成时。
  const mock = vi.spyOn(fs, 'rm').mockImplementation(async (...[path, options]: Parameters<typeof fs.rm>) => {
    if (path === workspace) { cleaning = true; await paused; }
    return remove(path, options);
  });
  openConnection(() => ({ close: () => { resume(); mock.mockRestore(); } }));
  try {
    await expect.poll(() => cleaning, { timeout: 60000 }).toBeTruthy();
    const preview = join(business.getSnapshot().storage.mediaDirectory, `${task.id}.export.webm`);
    assert.equal(existsSync(preview), true);
    assert.equal(readdirSync(join(directory, 'exports')).filter(name => name.endsWith('.mp4')).length, 1);
    assert.equal(business.cancelExport(task.id).state, 'cleaning');
    assert.equal(business.getExportTasks().locked, true);
    assert.throws(() => business.acquire('user'), /导出/);
    assert.throws(() => business.getExportFile(task.id), /导出未成功/);
    resume();
    assert.equal((await finished(business, task.id)).state, 'cancelled');
    assert.deepEqual(readdirSync(join(directory, 'exports')), []);
    assert.equal(existsSync(preview), false);
    assert.equal(business.getExportTasks().locked, false);
  } finally { resume(); }
});

test('取消导出清理结束后下一例恢复真实文件删除，不泄漏暂停替身', async ({ createDirectory }) => {
  assert.equal(vi.isMockFunction(fs.rm), false);
  const directory = createDirectory(join(tmpdir(), 'clapgrid-export-rm-restored-'));
  await fs.rm(directory, { recursive: true, force: true });
  assert.equal(existsSync(directory), false);
});

test('成功产物已发布但终态保存失败：继续锁定且不可读取，重开清理后标记中断', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness, openConnection }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, directory, close } = await ready(t);
  const history = await finished(business, business.submitExport().id);
  assert.equal(history.state, 'succeeded');
  const historicalFile = business.getExportFile(history.id);
  const historicalPreview = business.getExportFile(history.id, 'preview');
  const historicalBytes = readFileSync(historicalFile);
  const db = openConnection(() => new DatabaseSync(business.getSnapshot().storage.database));

  db.exec(`CREATE TRIGGER reject_export_success BEFORE UPDATE ON export_tasks
    WHEN json_extract(NEW.value, '$.state') = 'succeeded'
    BEGIN SELECT RAISE(ABORT, '模拟成功状态保存失败'); END`);
  const task = business.submitExport();
  await expect.poll(() => business.getExportTasks().tasks.some(item => item.id === task.id && item.message.includes('清理或保存失败')), { timeout: 60000 }).toBeTruthy();
  const pending = business.getExportTasks().tasks.find(item => item.id === task.id)!;
  assert.equal(pending.state, 'cleaning');
  const pendingFile = join(directory, 'exports', `${task.createdAt.replace(/[:.]/g, '-')}-${task.id}.mp4`);
  const pendingPreview = join(business.getSnapshot().storage.mediaDirectory, `${task.id}.export.webm`);
  assert.equal(existsSync(pendingFile), true); assert.equal(existsSync(pendingPreview), true);
  assert.equal(existsSync(join(directory, 'exports', `.work-${task.id}`)), false);
  assert.throws(() => business.getExportFile(task.id), /导出未成功/);
  assert.throws(() => business.getExportFile(task.id, 'preview'), /导出未成功/);
  assert.throws(() => business.acquire('user'), /导出/);
  assert.equal(business.getExportTasks().locked, true);
  await close();
  db.exec('DROP TRIGGER reject_export_success');
  const reopened = openBusiness(directory);
  try {
    await expect.poll(() => !reopened.getExportTasks().locked, { timeout: 60000 }).toBeTruthy();
    const recovered = reopened.getExportTasks().tasks.find(item => item.id === task.id)!;
    assert.equal(recovered.state, 'interrupted');
    assert.equal(reopened.getExportTasks().tasks.length, 2, '重开不自动创建新的导出任务');
    assert.equal(existsSync(pendingFile), false); assert.equal(existsSync(pendingPreview), false);
    assert.deepEqual(readFileSync(reopened.getExportFile(history.id)), historicalBytes);
    assert.equal(reopened.getExportFile(history.id, 'preview'), historicalPreview);
    const token = reopened.acquire('user'); reopened.release(token);
  } finally { await reopened.close(); }
});

test('取消真实渲染显示清理状态，停止并删除本次文件后才解锁，保留历史成片', { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, directory, first } = await ready(t);
  mkdirSync(join(directory, 'exports')); writeFileSync(join(directory, 'exports', 'previous.mp4'), '已有成片');
  const task = business.submitExport();
  await rendering(business, task.id);
  assert.equal(business.submitExport().id, task.id);
  assert.throws(() => business.submitSpeech({ requestId: randomUUID(), segmentId: first.id }), /导出/);
  assert.throws(() => business.submitSpeechBatch({ requestId: randomUUID(), mode: 'generate', scope: { kind: 'all' } }), /导出/);
  assert.equal(business.cancelExport(task.id).state, 'cleaning');
  assert.equal(business.getExportTasks().locked, true);
  assert.throws(() => business.acquire('codex'), /导出/);
  assert.equal((await finished(business, task.id)).state, 'cancelled');
  assert.equal(business.getExportTasks().locked, false);
  assert.deepEqual(readdirSync(join(directory, 'exports')), ['previous.mp4']);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(readdirSync(join(directory, 'exports')), ['previous.mp4'], '已停止的进程不会重新生成半成品');
  assert.equal(readFileSync(join(directory, 'exports', 'previous.mp4'), 'utf8'), '已有成片');
});

for (const { name, output, completed } of [
  { name: '片段渲染失败时定位片段并', output: 'clip-0.mkv', completed: 0 },
  { name: '标准化编码失败时', output: 'result.mp4', completed: 2 },
]) test(`${name}清理半成品，已有成片保留且项目恢复编辑`, { timeout: 60000 }, async ({ createDirectory, execBytes, execText, openBusiness }) => {
  const t = { createDirectory, execBytes, openBusiness };
  const { business, directory, root, first } = await ready(t);
  const actualFfmpeg = (await execText('which', ['ffmpeg'], { encoding: 'utf8' })).trim();
  const shim = join(root, 'bin'); mkdirSync(shim);
  writeFileSync(join(shim, 'ffmpeg'), `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args.at(-1) === ${JSON.stringify(output)}) { fs.writeFileSync(args.at(-1), '半成品'); console.error('模拟编码器运行失败'); process.exit(7); }\nconst result = require('node:child_process').spawnSync(${JSON.stringify(actualFfmpeg)}, args, {stdio:'inherit', timeout:10000, killSignal:'SIGKILL'}); process.exit(result.status ?? 1);\n`, { mode: 0o755 });
  const previous = process.env.PATH; process.env.PATH = `${shim}:${previous}`;
  try {
    mkdirSync(join(directory, 'exports')); writeFileSync(join(directory, 'exports', 'previous.mp4'), '已有成片');
    const result = await finished(business, business.submitExport().id);
    assert.equal(result.state, 'failed'); assert.match(result.message, /模拟编码器运行失败/);
    assert.equal(result.completed, completed);
    assert.equal(result.output, undefined);
    const segmentId = output === 'clip-0.mkv' ? first.id : undefined;
    assert.equal(result.segmentId, segmentId);
    assert.equal(result.issues.at(-1)?.segmentId, segmentId);
    assert.deepEqual(readdirSync(join(directory, 'exports')), ['previous.mp4']);
    const token = business.acquire('user'); business.release(token);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});
