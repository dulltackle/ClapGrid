import { test, expect } from './helpers/media-project.js';
import { codexClient, querySpeech, queryVisualPreviews } from '../src/shared/client.js';
import { preparePreview } from './helpers/preview.js';
import { holdResponse } from './helpers/response-gate.js';

test('常规查询容忍一次失败，连续失败后行末、播放器和任务详情同步限制，恢复后可播', async ({ page, project, mediaFiles }) => {
  const [id] = await project.seed(['常规核对']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  const url = '**/api/visual-previews';
  let failures = 0;
  let release!: () => void;
  const second = new Promise<void>(resolve => { release = resolve; });
  await page.route(url, async route => {
    if (++failures === 2) await second;
    await route.abort();
  });
  try {
    await expect.poll(() => failures).toBe(2);
    await expect(preview).toBeEnabled();
    await preview.click();
  } finally { release(); }
  const dialog = page.getByRole('dialog', { name: '片段合成预览' });
  await expect(dialog).toContainText('核对失败');
  await page.keyboard.press('Escape');
  await expect(preview).toHaveAccessibleName(/核对失败/);
  await expect(preview).toBeDisabled();
  await expect(page.getByRole('button', { name: '试听', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '任务详情', exact: true }).click();
  const heading = page.getByRole('heading', { name: /^片段 1 合成/ });
  await expect(heading).toContainText('核对失败', { timeout: 2000 });
  await page.unroute(url);
  await expect(heading).toContainText('已就绪');
  await page.keyboard.press('Escape');
  await expect(preview).toBeEnabled();
  await page.route('**/api/speech', route => route.abort());
  await expect(page.getByText(/配音核对失败/)).toBeVisible();
  await expect(preview).toBeDisabled();
  await expect(page.getByRole('button', { name: '试听旧配音' })).toBeEnabled();
  await page.getByText('常规核对', { exact: true }).click();
  await expect(page.getByRole('textbox', { name: '文案全文' })).toBeEditable();
  await page.unroute('**/api/speech');
  await expect(preview).toBeEnabled();
});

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

test('服务整体断线保留上次确认的预览状态，直到项目恢复才允许打开', async ({ page, project, mediaFiles }) => {
  const [id] = await project.seed(['断线前']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  const table = page.locator('main');
  await page.context().setOffline(true);
  try {
    await expect(table).toHaveAttribute('data-clapgrid-table', 'error');
    await page.waitForEvent('requestfailed', request => request.url().endsWith('/api/visual-previews'));
    await page.waitForEvent('requestfailed', request => request.url().endsWith('/api/visual-previews'));
    await expect(preview).toHaveAccessibleName(/已就绪.*服务连接已断开/, { timeout: 1000 });
    await expect(preview).toBeDisabled();
  } finally { await page.context().setOffline(false); }
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  await expect(preview).toBeEnabled();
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
