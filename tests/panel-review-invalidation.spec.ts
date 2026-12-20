import { test, expect } from './helpers/media-project.js';
import { codexClient, querySpeech, queryVisualPreviews } from '../src/shared/client.js';
import { preparePreview } from './helpers/preview.js';
import { holdResponse } from './helpers/response-gate.js';

// 这里核对输入变更后的有效性，缩短配音可减少两句预览串行渲染的帧数。
test.use({ audioDuration: 0.5 });

test('两句预览按文案、序号、声音、导出设置、停顿和画面素材分别失效', async ({ page, project, mediaFiles }) => {
  test.slow();
  const ids = await project.seed(['第一句', '第二句']);
  for (const id of ids) await preparePreview(project, mediaFiles.video, id);
  await page.goto(project.url);
  const verify = async (first: boolean, second: boolean) => {
    const tasks = (await queryVisualPreviews(project.url)).tasks;
    for (const [i, current] of [first, second].entries()) {
      expect(tasks.find(task => task.preview?.segmentId === ids[i])?.current).toBe(current);
      const button = page.locator(`[row-id="${ids[i]}"] [data-row-entry="composed-preview"]`);
      await expect(button).toHaveAccessibleName(current ? /已就绪/ : /待更新/);
      await expect(button).toBeEnabled({ enabled: current });
    }
  };
  await verify(true, true);
  const original = (await project.status()).snapshot;
  await page.getByText('第一句', { exact: true }).click();
  const input = page.getByRole('textbox', { name: '文案全文' });
  await input.fill('改第一句');
  await input.press('Alt+Enter');
  await expect(page.getByRole('button', { name: '试听旧配音' })).toBeVisible();
  await verify(false, true);
  await input.fill('第一句');
  await input.press('Enter');
  await expect(input).toHaveCount(0);
  await verify(true, true);
  const reversed = ids.slice().reverse();
  await project.modify({ changes: [{ kind: 'reorder', expectedIds: ids, ids: reversed }] });
  await verify(false, false);
  await project.modify({ changes: [{ kind: 'reorder', expectedIds: reversed, ids }] });
  await verify(true, true);
  const client = codexClient(project.url);
  const settings = { codec: 'libx264', fps: 25 } as const;
  await client.saveExportSettings({ expected: original.exportSettings, settings });
  await verify(false, false);
  await client.saveExportSettings({ expected: settings, settings: original.exportSettings });
  await verify(true, true);
  const voice = (await querySpeech(project.url)).voice;
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '声音设置', exact: true }).click();
  await page.getByLabel('统一语速').selectOption('10');
  await page.getByRole('button', { name: '关闭声音设置' }).click();
  await verify(false, false);
  await client.setVoice(voice);
  await verify(true, true);
  await project.modify({ changes: [{ kind: 'pause', expected: original.segments[0]!, seconds: 0.5 }] });
  await verify(false, true);
  await expect(page.getByRole('button', { name: '试听', exact: true })).toHaveCount(2);
  await project.modify({ changes: [{ kind: 'materials', expected: original.segments[1]!, assetIds: [] }] });
  await verify(false, false);
});

test('外部改回声音设置后等待新的预览确认', async ({ page, project, mediaFiles }) => {
  const [id] = await project.seed(['外部修改']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  const client = codexClient(project.url);
  const voice = (await querySpeech(project.url)).voice;
  const old = await holdResponse(page, '/api/visual-previews');
  await old.received;
  try {
    await client.setVoice({ ...voice, speechRate: 15 });
    await expect(preview).toHaveAccessibleName(/待更新/);
    await client.setVoice(voice);
    await expect(page.getByRole('button', { name: '试听', exact: true })).toBeVisible();
    await expect(preview).toHaveAccessibleName(/正在核对/, { timeout: 700 });
    await expect(preview).toBeDisabled();
  } finally { old.release(); }
  await expect(preview).toBeEnabled();
});

test('单独关闭一句字幕只让本句预览待更新，两句配音仍有效', async ({ page, project, mediaFiles }) => {
  const ids = await project.seed(['保留字幕', '关闭字幕']);
  for (const id of ids) await preparePreview(project, mediaFiles.video, id);
  await page.goto(project.url);
  const first = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  const second = page.getByRole('button', { name: /^片段 2 的片段合成预览/ });
  await expect(first).toBeEnabled();
  await expect(second).toBeEnabled();
  await project.modify({ changes: [{ kind: 'subtitle', expected: (await project.status()).snapshot.segments[1]!, subtitle: { mode: 'off' } }] });
  await expect(second).toHaveAccessibleName(/待更新/);
  await expect(second).toBeDisabled();
  await expect(first).toHaveAccessibleName(/已就绪/);
  await expect(first).toBeEnabled();
  expect((await querySpeech(project.url)).audio.map(audio => audio.valid)).toEqual([true, true]);
});
