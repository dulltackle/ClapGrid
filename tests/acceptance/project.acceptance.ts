import { selectTestStyle } from '../helpers/project-style.js';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../helpers/acceptance.js';
import { codexClient, panelClient, queryVisualContext, queryExports, queryExportSettings, querySpeech } from '../../src/shared/client.js';

test('空项目', async ({ acceptance, project }) => {
  await acceptance.hold('空项目', project);
});

test('真实成片已导出', async ({ acceptance, project, mediaFiles }) => {
  const [id] = await project.seed(['真实成片']);
  const { asset } = await codexClient(project.url).importVideo(mediaFiles.video);
  await project.modify({ changes: [{ kind: 'video', expected: (await project.status()).snapshot.segments[0]!, assetId: asset.id, start: 1 }] });
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked, { timeout: 30000 }).toBe(false);
  const details = await queryExportSettings(project.url);
  await selectTestStyle(project.url);
  await codexClient(project.url).saveExportSettings({ expected: details.settings, settings: { ...details.settings, codec: 'libx264', fps: 24 } });
  const context = await queryVisualContext(project.url, id!);
  await project.modify({ changes: [{ kind: 'composition', expected: context.segment, plan: { duration: context.duration, layers: [{ assetId: asset.id, role: 'background', from: 0, to: context.duration, start: 1, x: 0, y: 0, width: 1, height: 1, z: 0 }] } }] });
  const task = await panelClient(project.url).submitExport();
  await expect.poll(async () => (await queryExports(project.url)).tasks.find(value => value.id === task.id)?.state, { timeout: 60000 }).toMatch(/^(succeeded|failed|cancelled|interrupted)$/);
  const exported = (await queryExports(project.url)).tasks.find(value => value.id === task.id)!;
  expect(exported.state, JSON.stringify(exported)).toBe('succeeded');
  expect(exported.output?.previewUrl).toBeTruthy();
  await acceptance.hold('真实成片已导出', project);
});
