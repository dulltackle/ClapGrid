import { panelClient, querySpeech } from '../src/shared/client.js';
import { test, expect } from './helpers/media-project.js';

test('首次查询未返回时任务详情和配音记录保留核对状态', async ({ page, project }) => {
  await project.seed(['等待读取']);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/(speech|visual-previews)$/, async route => { await held; await route.continue(); });
  try {
    await page.goto(project.url);
    await page.getByRole('button', { name: '任务详情', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('片段合成预览正在核对', { timeout: 1000 });
    await expect(dialog).not.toContainText('暂无任务记录');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '片段 1 配音更多操作' }).click();
    await page.getByRole('menuitem', { name: '配音记录与保留音频' }).click();
    await expect(dialog).toContainText('配音正在核对');
    await expect(dialog).not.toContainText('暂无保留音频');
  } finally { release(); }
  await expect(page.getByRole('dialog')).toContainText('暂无保留音频');
});

test('配音查询连续失败时保留已确认的输入失效状态，避免重复提交', async ({ page, project }) => {
  const [id] = await project.seed(['原文']);
  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.goto(project.url);
  await expect(page.getByRole('button', { name: '试听', exact: true })).toBeVisible();
  await page.route('**/api/speech', route => route.abort());
  await page.getByText('原文', { exact: true }).click();
  const input = page.getByRole('textbox', { name: '文案全文' });
  await input.fill('新文案');
  await input.press('Alt+Enter');
  await expect(page.locator('footer')).toContainText('配音核对失败');
  await expect(page.locator('[data-row-entry="speech"]')).toHaveAccessibleName('待更新', { timeout: 1000 });
  await expect(page.locator('[data-row-entry="speech"]')).toBeDisabled();
  await expect(input).toBeEditable();
});
