import { test, expect } from './helpers/project.js';
import { panelTheme } from './helpers/theme-contract.js';

for (const [width, height] of [[1280, 800], [780, 579]] as const) test(`行内编辑框占满文案列且行高随草稿变化 ${width}×${height}`, async ({ page, project }) => {
  const text = '欢迎来到 ClapGrid！今天用一分钟，体验从文案到口播视频的制作流程。\n接下来，我们来看怎样为口播片段准备文案和画面素材。';
  const [id] = await project.seed([text]);
  await page.setViewportSize({ width, height });
  await page.goto(project.url);
  const row = page.locator(`[row-id="${id}"]`);
  const script = row.locator('[data-segment-script]');
  const column = (await script.boundingBox())!;
  const support = await row.locator('[data-segment-support]').boundingBox();
  const speech = await row.locator('[data-segment-speech]').boundingBox();
  await script.click();
  const input = page.getByLabel('文案全文', { exact: true });
  await expect(input).toBeFocused();
  const editor = row.locator('[data-inline-editor]');
  await expect(editor).toHaveCSS('border-top-color', panelTheme.color.focus);
  const box = (await editor.boundingBox())!;
  expect(box.x).toBe(column.x);
  expect(box.width).toBe(column.width);
  await expect(editor.getByRole('button')).toHaveCount(0);
  expect(await row.locator('[data-segment-support]').boundingBox()).toEqual(support);
  expect(await row.locator('[data-segment-speech]').boundingBox()).toEqual(speech);

  const allLinesVisible = async () => {
    await expect(input).toBeInViewport({ ratio: 0.999 });
    expect(await input.evaluate(node => node.scrollTop === 0 && node.scrollHeight <= node.clientHeight + 1)).toBe(true);
  };
  await allLinesVisible();
  const rowHeight = async () => (await row.boundingBox())!.height;
  const originalHeight = await rowHeight();
  await input.fill('再添加一行。\n'.repeat(14) + '最后一行。');
  await expect.poll(rowHeight).toBeGreaterThan(originalHeight);
  await allLinesVisible();
  await input.fill('短句。');
  await expect.poll(rowHeight).toBeLessThan(originalHeight);
  await allLinesVisible();
});

test('单击进入文案编辑后光标位于末尾，不显示滚动条且输入保留原文', async ({ page, project }) => {
  const [id] = await project.seed(['保留这段原文']);
  await page.goto(project.url);
  await page.locator(`[row-id="${id}"] [data-segment-script]`).click();
  const input = page.getByLabel('文案全文', { exact: true });
  await expect(input).toBeFocused();
  expect(await input.evaluate(node => {
    const textarea = node as HTMLTextAreaElement;
    return textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
  })).toBe(true);
  expect(await input.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
  await input.pressSequentially('!');
  await expect(input).toHaveValue('保留这段原文!');
});

test('单击文案进入编辑，通过真实服务保存并在重载后保留', async ({ page, project }) => {
  const [id] = await project.seed(['原文']);
  await page.goto(project.url);
  const row = page.locator(`[row-id="${id}"]`);
  const background = () => row.evaluate(element => getComputedStyle(element.querySelector('.ag-grid-scrolling-cells')!, '::before').backgroundColor);
  await expect(row).toBeVisible();
  const initialBackground = await background();
  await row.locator('[data-segment-script]').click();
  await page.getByLabel('文案全文', { exact: true }).fill('已保存的新文案');
  await page.getByLabel('文案全文', { exact: true }).press('Control+Enter');
  await expect(row.locator('.text-summary')).toHaveText('已保存的新文案');
  await expect.poll(background).toBe(initialBackground);
  await expect(page.locator('[data-save-status]')).toHaveCount(0);
  await page.reload();
  await expect(row.locator('.text-summary')).toHaveText('已保存的新文案');
  expect((await project.status()).snapshot.segments[0]!.text).toBe('已保存的新文案');
});

import { holdRequest, holdResponse } from './helpers/response-gate.js';

for (const same of [true, false]) test(`申请修改权期间连续点击${same ? '同一' : '其他'}文案仍进入最后点击的编辑目标`, async ({ page, project }) => {
  const [id, next] = await project.seed(['原文', '下一条']);
  await page.goto(project.url);
  const gate = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  let requests = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/edit-session') requests++; });
  try {
    await page.locator(`[row-id="${id}"] [data-segment-script]`).click();
    await gate.received;
    await expect(input).toBeFocused();
    if (same) await input.click();
    else await page.locator(`[row-id="${next}"] [data-segment-script]`).click();
    await expect(input).toHaveValue(same ? '原文' : '下一条');
  } finally { gate.release(); }
  await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
  await expect(input).toHaveValue(same ? '原文' : '下一条');
  await expect(input).toBeFocused();
  expect(requests).toBe(same ? 1 : 2);
  expect((await project.status()).modification?.owner).toBe('user');
});

test('保存草稿期间连续点击文案只提交一次并进入最后点击的目标', async ({ page, project }) => {
  const [a, b, c] = await project.seed(['A', 'B', 'C']);
  await page.goto(project.url);
  await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
  const input = page.getByLabel('文案全文', { exact: true });
  await input.fill('A 草稿');
  const gate = await holdResponse(page, '/api/segments/edit');
  try {
    await page.locator(`[row-id="${b}"] [data-segment-script]`).click();
    await gate.received;
    await page.locator(`[row-id="${c}"] [data-segment-script]`).click();
  } finally { gate.release(); }
  await expect(input).toHaveValue('C');
  await expect(input).toBeFocused();
  expect(gate.calls).toBe(1);
  expect((await project.status()).snapshot.segments.map(segment => segment.text)).toEqual(['A 草稿', 'B', 'C']);
});

for (const width of [780, 420]) test(`原位编辑保留画面上下文，Enter 保存并移动，Esc 撤销 ${width}`, async ({ page, project }) => {
  const [id, next] = await project.seed(['原文', '下一条']);
  await page.setViewportSize({ width, height: 579 });
  await page.goto(project.url);
  const row = page.locator(`[row-id="${id}"]`);
  const initialHeight = (await row.boundingBox())!.height;
  await row.locator('[data-segment-script]').dblclick();
  const editor = row.locator('[data-inline-editor]');
  const input = page.getByLabel('文案全文', { exact: true });
  await expect(row.getByRole('button', { name: '片段 1 画面素材（0）' })).toBeInViewport();
  await expect.poll(async () => {
    const bounds = (await editor.boundingBox())!, support = (await row.locator('[data-segment-support]').boundingBox())!;
    return support.x >= bounds.x + bounds.width;
  }).toBe(true);
  await expect(input).toHaveCSS('outline-style', 'none');
  await expect.poll(async () => {
    const current = (await row.boundingBox())!, following = (await page.locator(`[row-id="${next}"]`).boundingBox())!;
    return following.y >= current.y + current.height - 1;
  }).toBe(true);
  await input.fill('第一行'); await input.press('Shift+Enter'); await input.pressSequentially('第二行');
  await input.press('Shift+Enter'); await input.pressSequentially('第三行');
  await expect(input).toHaveValue('第一行\n第二行\n第三行');
  await expect(editor).toBeVisible();
  await input.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect(page.locator(`[row-id="${next}"] [col-id="text"]`)).toBeFocused();
  await expect(input).toHaveCount(0);
  await expect.poll(async () => (await project.status()).snapshot.segments[0]!.text).toBe('第一行\n第二行\n第三行');
  await expect.poll(async () => (await row.boundingBox())!.height).toBeGreaterThan(initialHeight);
  await row.locator('[data-segment-script]').dblclick();
  await input.fill('不保存的草稿');
  await input.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await project.status()).modification).toBeNull();
  expect((await project.status()).snapshot.segments[0]!.text).toBe('第一行\n第二行\n第三行');
});

test('行内 Escape 取消且 Shift+Enter 保留多行输入', async ({ page, project }) => {
  const [id] = await project.seed(['原文']);
  await page.goto(project.url);
  const cell = page.locator(`[row-id="${id}"] [data-segment-script]`);
  const input = page.getByLabel('文案全文', { exact: true });
  await cell.dblclick(); await input.fill('取消的草稿'); await input.press('Escape');
  await expect(input).toHaveCount(0);
  expect((await project.status()).snapshot.segments[0]!.text).toBe('原文');
  await cell.dblclick(); await input.fill('第一行'); await input.press('Shift+Enter');
  await input.pressSequentially('第二行');
  await expect(input).toHaveValue('第一行\n第二行');
  // 浏览器不提供系统 IME 原语：这里只验证 editor 的 composition 兼容事件。
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await expect(input).toBeVisible();
  await input.press('Control+Enter');
  await expect.poll(async () => (await project.status()).snapshot.segments[0]!.text).toBe('第一行\n第二行');
});

test('相邻双击等待原行保存后进入新行，连接先关闭仍显示保存成功', async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  await page.goto(project.url);
  await page.locator(`[row-id="${a}"] [data-segment-script]`).dblclick();
  await page.getByLabel('文案全文', { exact: true }).fill('A 新文案');
  const gate = await holdResponse(page, '/api/segments/edit');
  try {
    await page.locator(`[row-id="${b}"] [data-segment-script]`).dblclick();
    await gate.received;
    await expect(page.locator('[data-save-status]')).toContainText('保存中');
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A 新文案');
  } finally { gate.release(); }
  await gate.delivered;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(page.getByLabel('文案全文', { exact: true })).toHaveValue('B');
  await expect(page.getByLabel('文案全文', { exact: true })).toBeFocused();
  await expect(page.locator('[data-save-status]')).toHaveCount(0);
  expect(gate.calls).toBe(1);
});

test('真实页面关闭最终释放编辑修改权', async ({ page, project }) => {
  await project.seed(['A']); await page.goto(project.url);
  await page.locator('[data-segment-script]').dblclick();
  await expect(page.getByLabel('文案全文', { exact: true })).toBeEditable();
  expect((await project.status()).modification?.owner).toBe('user');
  await page.close();
  await expect.poll(async () => (await project.status()).modification).toBeNull();
});
