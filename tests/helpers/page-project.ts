import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { queryStatus, queryVisualContext } from '../../src/shared/client.js';
import type { ResourceFixtures } from './resource-test.js';
import type { ExportTask, SpeechTimestamp, VisualPlan } from '../../src/shared/contracts.js';

export async function pageProject(resources: Pick<ResourceFixtures, 'createDirectory' | 'execBytes' | 'startService'>, audioDuration: number | { rate: number; samples: number } = 1, customSubtitle = false, text = '页面合成', words?: SpeechTimestamp[]) {
  const root = resources.createDirectory(join(tmpdir(), 'clapgrid-page-render-'));
  const audio = join(root, 'voice.mp3');
  const source = typeof audioDuration === 'number' ? `sine=duration=${audioDuration}` : `sine=sample_rate=${audioDuration.rate},atrim=end_sample=${audioDuration.samples}`;
  await resources.execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, '-c:a', 'libmp3lame', audio]);
  const bytes = readFileSync(audio).toString('base64');
  const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
  const speechFrames = [{ code: 0, data: bytes, ...(words && { sentence: { words } }) }, { code: 20000000 }];
  const options = { projectDirectory: join(root, 'project'), panelDirectory, port: 0, speechRuntime: { configPath: '.env', key: () => 'test', fetch: (async () => new Response(speechFrames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))) as typeof fetch } };
  const service = await resources.startService(options);
  const post = async (path: string, input: unknown) => {
    const r = await fetch(service.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const body = await r.json(); expect(r.status, JSON.stringify(body)).toBe(200); return body;
  };
  await post('/api/codex/modify', { changes: [{ kind: 'add', text }] });
  const segmentId = (await queryStatus(service.url)).snapshot.segments[0]!.id;
  await post('/api/speech/submit', { requestId: randomUUID(), segmentId });
  await expect.poll(async () => (await fetch(service.url + '/api/speech').then(r => r.json())).audio.length).toBe(1);
  await post('/api/codex/export-settings', { expected: (await queryStatus(service.url)).snapshot.exportSettings, settings: { codec: 'libx264', fps: 25 } });
  const subtitleDirectory = join(root, 'subtitle');
  cpSync(new URL('../fixtures/subtitle', import.meta.url), subtitleDirectory, { recursive: true });
  async function setSubtitle() {
    const { moduleId } = (await post('/api/codex/import-subtitle', { sourceDirectory: subtitleDirectory })).subtitle;
    const expected = (await queryStatus(service.url)).snapshot.segments[0]!;
    const result = await post('/api/codex/modify', { changes: [{ kind: 'subtitle', expected, subtitle: { mode: 'custom', moduleId } }] });
    expect(result.summary.applied).toBe(1);
    return moduleId;
  }
  if (customSubtitle) await setSubtitle();
  const context = await queryVisualContext(service.url, segmentId);
  async function importPage(script: string) {
    const sourceDirectory = join(root, randomUUID()); mkdirSync(sourceDirectory);
    writeFileSync(join(sourceDirectory, 'index.html'), `<html><style>html,body{margin:0;background:transparent}</style><script>window.DUR=${context.duration};${script}</script></html>`);
    return (await post('/api/codex/import-page', { sourceDirectory })).page.pageId as string;
  }
  async function save(layers: VisualPlan['layers'], assetIds: string[] = [], target = segmentId) {
    const { segment: expected, duration } = await queryVisualContext(service.url, target);
    let segment = expected;
    await post('/api/codex/modify', { changes: [{ kind: 'materials', expected: segment, assetIds }] });
    segment = (await queryStatus(service.url)).snapshot.segments.find(segment => segment.id === target)!;
    const result = await post('/api/codex/modify', { changes: [{ kind: 'composition', expected: segment, plan: { duration, layers } }] });
    expect(result.summary.applied, JSON.stringify(result)).toBe(1);
  }
  async function task(kind: 'preview' | 'export' = 'preview', timeout = 60000, target = segmentId) {
    const submitted = await post(kind === 'preview' ? '/api/visual-previews/submit' : '/api/exports/submit', kind === 'preview' ? { segmentId: target } : {});
    let task: ExportTask | undefined;
    await expect.poll(async () => {
      const status = await fetch(service.url + (kind === 'preview' ? '/api/visual-previews' : '/api/exports')).then(r => r.json());
      task = status.tasks.find((t: ExportTask) => t.id === submitted.id);
      return !status.locked && task && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.state);
    }, { timeout }).toBe(true);
    return task!;
  }
  return { root, options, service, post, segmentId, duration: context.duration, subtitleDirectory, setSubtitle, importPage, save, task };
}
export const fullPage = (pageId: string, duration: number): Extract<VisualPlan['layers'][number], { kind: 'page' }> => ({ kind: 'page', pageId, assetIds: [], role: 'background', from: 0, to: duration, x: 0, y: 0, width: 1, height: 1, z: 0 });
