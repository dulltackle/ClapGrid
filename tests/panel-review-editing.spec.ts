import { test, expect } from './helpers/media-project.js';
import { preparePreview } from './helpers/preview.js';
import { holdResponse } from './helpers/response-gate.js';

test('原位保存后立即停用旧预览，迟到的成功响应不能恢复播放或覆盖下一份草稿', async ({ page, project, mediaFiles }, testInfo) => {
  const [id] = await project.seed(['初稿']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  const old = await holdResponse(page, '/api/visual-previews');
  const oldSpeech = await holdResponse(page, '/api/speech');
  await Promise.all([old.received, oldSpeech.received]);
  try {
    await page.getByText('初稿', { exact: true }).click();
    const input = page.getByRole('textbox', { name: '文案全文' });
    await input.fill('第一份修订稿');
    await input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(1, 3));
    await input.press('Alt+Enter');
    await expect.poll(async () => (await project.status()).snapshot.segments[0]?.text).toBe('第一份修订稿');
    await expect(page.getByRole('button', { name: '试听旧配音' })).toBeVisible();
    await expect(preview).toHaveAccessibleName(/待更新/, { timeout: 2000 });
    await expect(preview).toBeDisabled();
    await expect(input).toBeEditable();
    await expect(input).toBeFocused();
    expect(await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([1, 3]);
    expect((await project.status()).modification?.owner).toBe('user');
    await testInfo.attach('原位保存后', { body: await page.getByRole('grid').screenshot(), contentType: 'image/png' });
    await input.fill('第二份修订稿');
    await input.press('Alt+Enter');
    await expect.poll(async () => (await project.status()).snapshot.segments[0]?.text).toBe('第二份修订稿');
    await input.fill('下一份草稿');
    await input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(2, 4));
    oldSpeech.release();
    await oldSpeech.delivered;
    await page.route('**/api/visual-previews', route => route.abort());
    old.release();
    await old.delivered;
    await page.waitForResponse('**/api/speech');
    expect(await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([2, 4]);
    await expect(page.getByRole('button', { name: '试听旧配音' })).toBeVisible();
    await expect(input).toHaveValue('下一份草稿');
    await expect(input).toBeFocused();
    await expect(preview).toBeDisabled();
    await page.getByRole('button', { name: '任务详情', exact: true }).click();
    await expect(page.getByRole('heading', { name: '片段 1 合成 · 待更新' })).toBeVisible();
    await expect(page.getByText(/保存失败/)).toHaveCount(0);
  } finally { old.release(); oldSpeech.release(); }
});

test('保存回原文需重新确认，预览核对失败期间可以继续编辑和试听，恢复无需再次制作', async ({ page, project, mediaFiles, speechControl }) => {
  const [id] = await project.seed(['原文']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && !path.startsWith('/api/table-') && !path.includes('session')) writes.push(path);
  });
  await page.getByText('原文', { exact: true }).click();
  const input = page.getByRole('textbox', { name: '文案全文' });
  await input.fill('新文案');
  await input.press('Alt+Enter');
  await expect(preview).toHaveAccessibleName(/待更新/);
  const attempts: number[] = [];
  let reject!: () => void;
  const waiting = new Promise<void>(resolve => { reject = resolve; });
  await page.route('**/api/visual-previews', async route => {
    attempts.push(Date.now());
    await waiting;
    await route.abort();
  });
  try {
    await input.fill('原文');
    await input.press('Alt+Enter');
    await expect.poll(async () => (await project.status()).snapshot.segments[0]?.text).toBe('原文');
    await expect(preview).toHaveAccessibleName(/正在核对/, { timeout: 2000 });
    await expect(preview).toBeDisabled();
    await expect(page.getByRole('button', { name: '试听', exact: true })).toBeVisible();
    await expect.poll(() => attempts.length).toBe(1);
    await page.waitForResponse('**/api/speech');
    await page.waitForResponse('**/api/speech');
    expect(attempts).toHaveLength(1);
  } finally { reject(); }
  await expect(preview).toHaveAccessibleName(/核对失败/);
  await expect(preview).toBeDisabled();
  await input.fill('保留草稿');
  const notice = page.getByText(/片段合成预览核对失败/);
  await expect(notice).toBeVisible();
  await expect.poll(() => attempts.length).toBeGreaterThanOrEqual(3);
  expect(attempts[2]! - attempts[1]!).toBeGreaterThan(700);
  expect(attempts[2]! - attempts[1]!).toBeLessThan(1700);
  await page.unroute('**/api/visual-previews');
  await expect(preview).toBeEnabled();
  await expect(notice).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('保留草稿');
  expect(writes).toEqual(['/api/segments/edit', '/api/segments/edit']);
  expect(speechControl.requests).toHaveLength(1);
});

for (const resource of ['speech', 'visual-previews']) test(`首次打开时 ${resource} 未返回或失败，表格仍可编辑，单项恢复不抢焦点`, async ({ page, project }) => {
  await project.seed(['可编辑']);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const url = `**/api/${resource}`;
  await page.route(url, async route => { await held; await route.abort(); });
  const table = page.locator('main');
  const button = resource === 'speech' ? page.locator('[data-row-entry="speech"]') : page.locator('[data-row-entry="composed-preview"]');
  const input = page.getByRole('textbox', { name: '文案全文' });
  try {
    await page.goto(project.url);
    await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
    await expect(button).toHaveAccessibleName(/正在核对/, { timeout: 2000 });
    await expect(button).toBeDisabled();
    await page.getByText('可编辑', { exact: true }).click();
    await input.fill('成功保存');
    await input.press('Alt+Enter');
    await expect.poll(async () => (await project.status()).snapshot.segments[0]?.text).toBe('成功保存');
  } finally { release(); }
  await expect(button).toHaveAccessibleName(/核对失败/);
  await expect(page.getByText(/核对失败，正在自动重试/)).toBeVisible();
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  await expect(input).toBeEditable();
  await page.unroute(url);
  await expect(button).toHaveAccessibleName(resource === 'speech' ? /生成配音/ : /未生成/);
  await expect(input).toBeFocused();
});

test('播放已保存版本保留同句草稿，保存前改回原文仍可播放', async ({ page, project, mediaFiles }, testInfo) => {
  const [id] = await project.seed(['已保存']);
  await preparePreview(project, mediaFiles.video, id!);
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toBeEnabled();
  await page.getByText('已保存', { exact: true }).click();
  const input = page.getByRole('textbox', { name: '文案全文' });
  await input.fill('草稿');
  await preview.click();
  const dialog = page.getByRole('dialog', { name: '片段合成预览' });
  await expect(dialog).toContainText('当前预览对应已保存的文案，未包含草稿', { timeout: 2000 });
  await expect(dialog.locator('video')).toBeVisible();
  await testInfo.attach('保留同句草稿', { body: await dialog.screenshot(), contentType: 'image/png' });
  expect((await project.status()).snapshot.segments[0]?.text).toBe('已保存');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('草稿');
  await input.fill('已保存');
  await input.press('Alt+Enter');
  await preview.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('未包含草稿');
});
