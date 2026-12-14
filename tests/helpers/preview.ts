import { expect } from '@playwright/test';
import type { Project } from './project.js';
import { codexClient, panelClient, querySpeech, queryVisualContext, queryVisualPreviews } from '../../src/shared/client.js';

export async function preparePreview(project: Project, video: string, segmentId: string) {
  const { asset } = await codexClient(project.url).importMaterial(video);
  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  const expected = (await project.status()).snapshot.segments.find(segment => segment.id === segmentId)!;
  await project.modify({ changes: [{ kind: 'materials', expected, assetIds: [asset.id] }] });
  const { segment, duration } = await queryVisualContext(project.url, segmentId);
  await project.modify({ changes: [{ kind: 'composition', expected: segment, plan: { duration, layers: [
    { assetId: asset.id, role: 'background', from: 0, to: duration, start: 0, x: 0, y: 0, width: 1, height: 1, z: 0 },
  ] } }] });
  const task = await panelClient(project.url).previewSegment(segmentId);
  await expect.poll(async () => {
    const status = await queryVisualPreviews(project.url);
    return !status.locked && status.tasks.find(item => item.id === task.id)?.current;
  }, { timeout: 30000 }).toBe(true);
  return task;
}
