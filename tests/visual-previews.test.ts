import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { expect, vi } from 'vitest';
import { exportTasks } from '../src/business/export-tasks.js';
import { projectAccess } from '../src/business/project-access.js';
import { speechTasks } from '../src/business/speech-tasks.js';
import { defaultExportSettings, defaultVoice, type Segment, type Snapshot, type SpeechTask } from '../src/shared/contracts.js';
import { test, type ResourceFixtures } from './helpers/resource-test.js';

function previewProject({ createDirectory, openConnection }: Pick<ResourceFixtures, 'createDirectory' | 'openConnection'>, count: number) {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-previews-'));
  mkdirSync(join(directory, 'exports'));
  const createdAt = '2026-01-02T03:04:05.000Z';
  const db = openConnection(() => new DatabaseSync(':memory:'));
  const project: Snapshot = {
    project: { id: randomUUID(), directory, createdAt }, storage: { database: ':memory:', mediaDirectory: directory },
    exportSettings: defaultExportSettings, projectStyle: null, backgroundMusic: null, assets: [],
    segments: Array.from({ length: count }, (_, i) => ({ id: randomUUID(), order: i + 1, text: `第 ${i + 1} 句`, video: null, pause: 0 })),
  };
  const snapshot = vi.fn(() => structuredClone(project));
  const access = projectAccess();
  const unused = (): never => { throw new Error('列表查询不需要制作资源'); };
  const verify = () => {};
  const key = vi.fn(() => '');
  const speech = speechTasks(db, directory, { key, configPath: '' }, snapshot, verify, access, unused);
  const status = vi.fn(speech.getSpeechStatus);
  const exports = exportTasks(db, {
    snapshot, access, verify, speech: status, previewSpeech: speech.getPreviewSpeech, settings: unused, video: unused, audio: unused,
  });
  function recordSpeech(segment: Segment, fields: Partial<SpeechTask> = {}) {
    const taskId = randomUUID();
    const requestId = randomUUID();
    db.prepare('INSERT INTO speech_tasks VALUES (?, ?, ?)').run(taskId, requestId, JSON.stringify({
      id: taskId, requestId, segmentId: segment.id, createdAt, state: 'succeeded', message: '生成成功',
      input: { text: segment.text, voice: defaultVoice }, ...fields,
    }));
    return taskId;
  }
  function recordPreview(segmentId: string, input: string, state: 'succeeded' | 'failed' | 'cancelled' = 'succeeded') {
    const id = randomUUID();
    const path = join(directory, 'exports', `2026-01-02T03-04-05-000Z-${id}.mp4`);
    if (state === 'succeeded') writeFileSync(path, '格式 2 的片段合成预览');
    db.prepare('INSERT INTO export_tasks VALUES (?, ?)').run(id, JSON.stringify({
      id, createdAt, state, message: state, completed: 1, total: 1, issues: [], warnings: [],
      preview: { segmentId, input }, output: state === 'succeeded' ? { path, url: `/api/exports/${id}/file` } : undefined,
    }));
    return { id, path, segmentId, input };
  }
  const previews = project.segments.map(segment => {
    const { id, order, text, video } = segment;
    const taskId = recordSpeech(segment);
    const input = JSON.stringify([{ id, order, text, video }, null, defaultExportSettings, defaultVoice, taskId]);
    return recordPreview(id, input);
  });
  return { exports, snapshot, status, key, project, recordSpeech, speech, previews, recordPreview };
}

function measuredQuery({ exports, snapshot, status, key }: ReturnType<typeof previewProject>, expected: number) {
  snapshot.mockClear();
  status.mockClear();
  key.mockClear();
  const get = vi.spyOn(StatementSync.prototype, 'get');
  const all = vi.spyOn(StatementSync.prototype, 'all');
  try {
    const { tasks } = exports.getVisualPreviews();
    const queries = [...get.mock.contexts, ...all.mock.contexts].map(statement => (statement as StatementSync).sourceSQL);
    const reads = {
      snapshots: snapshot.mock.calls.length,
      voice: queries.filter(sql => /\bvoice_settings\b/i.test(sql)).length,
      speechTasks: queries.filter(sql => /\bspeech_tasks\b/i.test(sql)).length,
      status: status.mock.calls.length,
    };
    expect(reads, JSON.stringify(reads)).toEqual({ snapshots: expected, voice: expected, speechTasks: expected, status: 0 });
    expect(queries.some(sql => /\bspeech_operations\b/i.test(sql))).toBe(false);
    expect(key).not.toHaveBeenCalled();
    return tasks;
  } finally { get.mockRestore(); all.mockRestore(); }
}

test.for([0, 1, 3, 10])('单次列表查询核对 %i 条片段合成预览时按需读取项目和配音', (count, { createDirectory, openConnection }) => {
  const fixture = previewProject({ createDirectory, openConnection }, count);
  const tasks = measuredQuery(fixture, count ? 1 : 0);
  expect(tasks.map(task => task.current)).toEqual(Array(count).fill(true));
});

test('失败、取消和已清理的预览不增加读取次数，最近成功文件丢失不标为已清理', ({ createDirectory, openConnection }) => {
  const fixture = previewProject({ createDirectory, openConnection }, 0);
  const { recordPreview } = fixture;
  const segmentId = randomUUID();
  recordPreview(segmentId, '', 'failed');
  recordPreview(segmentId, '', 'cancelled');
  expect(measuredQuery(fixture, 0)).toMatchObject([{ current: false }, { current: false }]);
  const old = recordPreview(segmentId, '');
  const latest = recordPreview(segmentId, '');
  unlinkSync(old.path);
  unlinkSync(latest.path);
  const tasks = measuredQuery(fixture, 1);
  expect(tasks[2]).toMatchObject({ id: old.id, current: false, outputStatus: 'cleaned', outputMessage: '文件已清理' });
  expect(tasks[2]).not.toHaveProperty('output');
  expect(tasks[3]).toMatchObject({ id: latest.id, output: { path: latest.path } });
  expect(tasks[3]).not.toHaveProperty('outputStatus');
});

test('同一片段保留多份成功预览时逐条比较输入', ({ createDirectory, openConnection }) => {
  const fixture = previewProject({ createDirectory, openConnection }, 1);
  const { segmentId, input } = fixture.previews[0]!;
  fixture.recordPreview(segmentId, input);
  expect(measuredQuery(fixture, 1).map(task => task.current)).toEqual([true, true]);
  const latest = fixture.recordPreview(segmentId, input.replace('第 1 句', '另一句'));
  const tasks = measuredQuery(fixture, 1);
  expect(tasks.map(task => task.current)).toEqual([true, true, false]);
  expect(tasks.at(-1)).toMatchObject({ id: latest.id, output: { path: latest.path } });
});

test('格式 2 的零停顿预览仍匹配，后续查询按片段和项目的最新输入判断', ({ createDirectory, openConnection }) => {
  const { exports, project, speech } = previewProject({ createDirectory, openConnection }, 2);
  const current = () => exports.getVisualPreviews().tasks.map(task => task.current);
  const first = project.segments[0]!;
  expect(current()).toEqual([true, true]);
  first.pause = 0.3;
  expect(current()).toEqual([false, true]);
  expect(speech.getSpeechStatus().audio[0]).toMatchObject({ segmentId: first.id, valid: true });
  first.pause = 0;
  expect(current()).toEqual([true, true]);
  first.text = '改写第一句';
  expect(current()).toEqual([false, true]);
  first.text = '第 1 句';
  expect(current()).toEqual([true, true]);
  project.projectStyle = { styleId: 'a'.repeat(64), id: 'style', version: '1', source: null, summary: null, uses: [] };
  expect(current()).toEqual([false, false]);
  project.projectStyle = null;
  expect(current()).toEqual([true, true]);
  project.exportSettings = { ...defaultExportSettings, fps: 25 };
  expect(current()).toEqual([false, false]);
});

test('仅最近的有效配音决定预览是否待更新，重新生成失败仍保留原配音', ({ createDirectory, openConnection }) => {
  const { exports, project, recordSpeech } = previewProject({ createDirectory, openConnection }, 2);
  const current = () => exports.getVisualPreviews().tasks.map(task => task.current);
  const first = project.segments[0]!;
  expect(current()).toEqual([true, true]);
  recordSpeech(first, { state: 'failed' });
  recordSpeech(first, { audioRemoved: true });
  recordSpeech(first, { input: { text: '其他文案', voice: defaultVoice } });
  recordSpeech(first, { input: { text: first.text, voice: { ...defaultVoice, speechRate: 10 } } });
  recordSpeech(first, { createdAt: '2026-01-01T00:00:00.000Z', succeededAt: '2026-01-01T00:01:00.000Z' });
  expect(current()).toEqual([true, true]);
  recordSpeech(first, { succeededAt: '2026-01-03T00:00:00.000Z' });
  expect(current()).toEqual([false, true]);
});
