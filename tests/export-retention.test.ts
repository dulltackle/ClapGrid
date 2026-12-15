import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, vi } from 'vitest';
import { createBusinessMcp } from '../src/mcp/server.js';
import { panelClient, cancelExport, queryStatus, queryVisualPreviews } from '../src/shared/client.js';
import { fullPage, pageProject } from './helpers/page-project.js';
import { test } from './helpers/resource-test.js';

test('多片段项目按最近一次成功任务回收渲染缓存和片段合成预览', { timeout: 90000 }, async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.5, true, '第一句');
  const url = p.service.url;
  await p.post('/api/codex/modify', { changes: [{ kind: 'add', text: '第二句' }] });
  const [first, second] = (await queryStatus(url)).snapshot.segments.map(segment => segment.id) as [string, string];
  await p.post('/api/speech/submit', { requestId: randomUUID(), segmentId: second });
  await expect.poll(async () => (await fetch(url + '/api/speech').then(r => r.json())).audio.length).toBe(2);
  const compose = async (target: string, color: string) => {
    const page = await p.importPage(`window.render=()=>{document.body.style.background='${color}'};window.READY=true`);
    await p.save([fullPage(page, p.duration)], [], target);
  };
  await compose(first, 'red');
  await compose(second, 'green');
  const a = await p.task();
  const b = await p.task('preview', 60000, second);
  const project = p.options.projectDirectory;
  const cache = join(project, '.cache', 'rendered-layers');
  const names = (path: string) => existsSync(path) ? readdirSync(path) : [];
  const previews = () => names(join(project, 'previews')).sort();
  const exports = () => names(join(project, 'exports')).sort();
  const layers = () => names(cache).sort();
  const compatibility = (id: string) => join(project, 'media', `${id}.export.webm`);
  for (const task of [a, b]) expect(task, JSON.stringify(task)).toMatchObject({ state: 'succeeded', current: true });
  expect(previews()).toEqual([basename(a.output!.path), basename(b.output!.path)].sort());
  expect(exports()).toEqual([]);
  expect(a.renderedCaches?.[first]).toHaveLength(2);
  expect(b.renderedCaches?.[second]).toHaveLength(2);
  const aLayers = a.renderedCaches![first]!;
  const bLayers = b.renderedCaches![second]!;
  expect(layers()).toEqual([...aLayers, ...bLayers].sort());

  const unrelated = ['page-inspection', 'review-frames'].map(name => join(project, '.cache', name));
  for (const directory of unrelated) { mkdirSync(directory); writeFileSync(join(directory, '保留'), '原件'); }
  const blue = await p.importPage("window.render=()=>{document.body.style.background='blue'};window.READY=true");
  const broken = await p.importPage("window.render=()=>{throw new Error('测试用渲染故障')};window.READY=true");
  await p.save([fullPage(blue, p.duration), { ...fullPage(broken, p.duration), role: 'overlay', z: 1 }], [], first);
  const originals = [a.output!.path, b.output!.path, compatibility(a.id), compatibility(b.id)].map(path => ({ path, bytes: readFileSync(path) }));
  const failed = await p.task();
  expect(failed).toMatchObject({ state: 'failed', message: expect.stringContaining('测试用渲染故障') });
  expect(layers()).toEqual([...aLayers, ...bLayers].sort());
  expect(previews()).toEqual([basename(a.output!.path), basename(b.output!.path)].sort());
  for (const { path, bytes } of originals) expect(readFileSync(path)).toEqual(bytes);

  await compose(first, 'blue');
  const changed = await p.task();
  expect(changed, JSON.stringify(changed)).toMatchObject({ state: 'succeeded', current: true });
  const changedLayers = changed.renderedCaches![first]!;
  expect(changedLayers.filter(key => aLayers.includes(key))).toHaveLength(1);
  expect(layers()).toEqual([...changedLayers, ...bLayers].sort());
  expect(previews()).toEqual([basename(changed.output!.path), basename(b.output!.path)].sort());
  expect(existsSync(compatibility(a.id))).toBe(false);
  expect(existsSync(compatibility(b.id))).toBe(true);

  const mcp = openConnection(() => createBusinessMcp(url));
  const client = openConnection(() => new Client({ name: '预览回收验收', version: '1' }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport); await client.connect(clientTransport);
  const result = await client.callTool({ name: 'clapgrid_visual_previews', arguments: {} });
  expect(result.isError).not.toBe(true);
  const cleaned = { id: a.id, state: 'succeeded', current: false, outputStatus: 'cleaned', outputMessage: '文件已清理' };
  expect(result.structuredContent).toMatchObject({ tasks: [cleaned, { id: b.id }, { id: failed.id }, { id: changed.id }] });
  expect((await queryVisualPreviews(url)).tasks[0]).toMatchObject(cleaned);
  expect((await queryVisualPreviews(url)).tasks[0]?.output).toBeUndefined();
  for (const path of [a.output!.url, a.output!.previewUrl!]) {
    const response = await fetch(url + path);
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: '文件已清理' });
  }

  const full = await p.task('export');
  expect(full, JSON.stringify(full)).toMatchObject({ state: 'succeeded', renderedCaches: {
    [first]: changedLayers, [second]: bLayers,
  } });
  expect(exports()).toEqual([basename(full.output!.path)]);
  expect(layers()).toEqual([...changedLayers, ...bLayers].sort());

  const secondSegment = (await queryStatus(url)).snapshot.segments.find(segment => segment.id === second);
  await p.post('/api/codex/modify', { changes: [{ kind: 'delete', expected: secondSegment }] });
  const later = await p.task('export');
  expect(later, JSON.stringify(later)).toMatchObject({ state: 'succeeded', renderedCaches: { [first]: changedLayers } });
  expect(exports()).toEqual([basename(full.output!.path), basename(later.output!.path)].sort());
  expect(layers()).toEqual([...changedLayers].sort());
  for (const directory of unrelated) expect(readFileSync(join(directory, '保留'), 'utf8')).toBe('原件');
});

test('回收失败时保留已落盘的成功结果与警告，回收结束前继续占用项目', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.24);
  const page = await p.importPage("window.render=()=>{document.body.style.background='red'};window.READY=true");
  await p.save([fullPage(page, p.duration)]);
  const original = await p.task();
  expect(original.state).toBe('succeeded');
  const cancelled = await panelClient(p.service.url).previewSegment(p.segmentId);
  await cancelExport(p.service.url, cancelled.id);
  await expect.poll(async () => (await queryVisualPreviews(p.service.url)).locked).toBe(false);
  expect((await queryVisualPreviews(p.service.url)).tasks).toMatchObject([
    { id: original.id, current: true, output: original.output }, { id: cancelled.id, state: 'cancelled', current: false },
  ]);
  expect(existsSync(original.output!.path)).toBe(true);
  const oldCompatibility = join(p.options.projectDirectory, 'media', `${original.id}.export.webm`);
  let collecting = false;
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const rm = fs.rm;
  const mock = vi.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
    if (path === oldCompatibility) {
      collecting = true;
      await paused;
      throw new Error('测试用旧预览删除失败');
    }
    return rm(path, options);
  });
  try {
    const url = p.service.url;
    const task = await panelClient(url).previewSegment(p.segmentId);
    try {
      await expect.poll(() => collecting, { timeout: 30000 }).toBe(true);
      const locked = await queryVisualPreviews(url);
      expect(locked.locked).toBe(true);
      expect(locked.tasks.at(-1)?.state).toBe('succeeded');
      expect((await cancelExport(url, task.id)).state).toBe('succeeded');
    } finally { resume(); }
    await expect.poll(async () => (await queryVisualPreviews(url)).locked).toBe(false);
    const result = (await queryVisualPreviews(url)).tasks.at(-1)!;
    expect(result).toMatchObject({ id: task.id, state: 'succeeded', current: true,
      warnings: [{ field: 'project', message: '片段产物回收失败：测试用旧预览删除失败' }],
    });
    expect(existsSync(original.output!.path)).toBe(false);
    expect(existsSync(oldCompatibility)).toBe(true);
    expect((await fetch(url + original.output!.previewUrl)).status).toBe(410);
    expect(existsSync(result.output!.path)).toBe(true);
  } finally { mock.mockRestore(); }
});

test('升级前的预览仍从原路径读取，没有任务记录的渲染缓存会回收', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.24);
  const url = p.service.url;
  await p.post('/api/codex/modify', { changes: [{ kind: 'add', text: '升级前预览过的片段' }] });
  const { snapshot } = await queryStatus(url);
  const legacySegment = snapshot.segments[1]!.id;
  const id = randomUUID();
  const createdAt = '2026-01-02T03:04:05.000Z';
  const exports = join(p.options.projectDirectory, 'exports');
  mkdirSync(exports);
  const legacyFile = join(exports, `2026-01-02T03-04-05-000Z-${id}.mp4`);
  writeFileSync(legacyFile, '升级前的预览');
  const legacyUrl = `/api/exports/${id}/file`;
  const database = new DatabaseSync(snapshot.storage.database);
  try {
    database.prepare('INSERT INTO export_tasks VALUES (?, ?)').run(id, JSON.stringify({
      id, createdAt, state: 'succeeded', message: '合成成功', completed: 1, total: 1, issues: [], warnings: [],
      preview: { segmentId: legacySegment, input: '' }, output: { path: legacyFile, url: legacyUrl },
    }));
  } finally { database.close(); }
  const cache = join(p.options.projectDirectory, '.cache', 'rendered-layers');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, `${'a'.repeat(64)}.mkv`), '升级前未记录的缓存');
  expect(await (await fetch(url + legacyUrl)).text()).toBe('升级前的预览');
  const page = await p.importPage("window.render=()=>{document.body.style.background='red'};window.READY=true");
  await p.save([fullPage(page, p.duration)]);
  const next = await p.task();
  expect(next).toMatchObject({ state: 'succeeded' });
  expect(next.renderedCaches?.[p.segmentId]).toHaveLength(2);
  expect(readdirSync(cache).sort()).toEqual([...next.renderedCaches![p.segmentId]!].sort());
  expect((await queryVisualPreviews(url)).tasks[0]).toMatchObject({ id, output: { path: legacyFile } });
  expect(await (await fetch(url + legacyUrl)).text()).toBe('升级前的预览');
});

test('重开项目会继续完成已落盘成功任务的回收', { timeout: 60000 }, async ({ createDirectory, execBytes, startService }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.24);
  async function render(color: string) {
    const page = await p.importPage(`window.render=()=>{document.body.style.background='${color}'};window.READY=true`);
    await p.save([fullPage(page, p.duration)]);
    const task = await p.task();
    expect(task.state).toBe('succeeded');
    return task;
  }
  const old = await render('red');
  const cache = join(p.options.projectDirectory, '.cache', 'rendered-layers');
  const oldFiles = [old.output!.path, join(p.options.projectDirectory, 'media', `${old.id}.export.webm`), join(cache, old.renderedCaches![p.segmentId]![0]!)];
  const oldBytes = oldFiles.map(path => readFileSync(path));
  const latest = await render('blue');
  const databasePath = (await queryStatus(p.service.url)).snapshot.storage.database;
  await p.service.close();

  // 构造成功已落盘、旧文件尚未回收且新缓存仍在暂存区的重开现场。
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare("UPDATE export_tasks SET value = json_remove(value, '$.finishedAt') WHERE id = ?").run(latest.id);
  } finally { database.close(); }
  const stage = join(cache, `.work-${latest.id}`);
  mkdirSync(stage);
  const layers = latest.renderedCaches![p.segmentId]!;
  for (const name of layers) renameSync(join(cache, name), join(stage, name));
  oldFiles.forEach((path, index) => writeFileSync(path, oldBytes[index]!));

  const reopened = await startService(p.options);
  await expect.poll(async () => (await queryVisualPreviews(reopened.url)).locked).toBe(false);
  const { tasks } = await queryVisualPreviews(reopened.url);
  expect(tasks[0]).toMatchObject({ id: old.id, state: 'succeeded', outputStatus: 'cleaned' });
  expect(tasks[1]).toMatchObject({ id: latest.id, state: 'succeeded', current: true, finishedAt: expect.any(String) });
  expect(readdirSync(cache)).toEqual(layers);
  expect(oldFiles.every(path => !existsSync(path))).toBe(true);
});
