import { test, expect } from './helpers/media-project.js';
import { preparePreview } from './helpers/preview.js';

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
