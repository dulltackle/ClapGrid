import type { Page } from '@playwright/test';
import { test, expect } from './helpers/project.js';

// Chromium 无头模式默认隐藏滚动条，会掩盖滚动条改变可用列宽的问题。
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
const sideColumns = '[role="columnheader"]:is([col-id="materials"], [col-id="speech"]), [data-segment-support], [data-segment-speech] > button';

test('草稿增高和退出编辑使表格跨过纵向滚动阈值时，素材和配音列保持位置', async ({ page, project }) => {
  const ids = await project.seed([
    '今天，我们来做一杯手冲咖啡。',
    '先用热水润湿滤纸，顺便把分享壶温一下。',
    '倒入咖啡粉，轻轻晃平。',
    '从中心注入少量热水，让咖啡粉均匀湿透。等大约三十秒，看到表面的气泡慢慢变少，再开始下一次注水。',
    '接下来把水流放细，从中心往外画小圈，快到滤纸边缘时就往回收。',
    '等最后几滴咖啡落下，移开滤杯。先闻一闻，再趁温热尝一口。',
  ]);
  await page.setViewportSize({ width: 780, height: 578 });
  await page.goto(project.url);
  const first = page.locator(`[row-id="${ids[0]}"]`);
  const last = page.locator(`[row-id="${ids.at(-1)}"]`);
  const viewport = page.locator('.ag-grid-viewport');
  await expect(last).toBeInViewport({ ratio: 0.999 });
  const free = (await viewport.boundingBox())!.y + (await viewport.boundingBox())!.height - ((await last.boundingBox())!.y + (await last.boundingBox())!.height);
  await page.setViewportSize({ width: 780, height: Math.round(578 - free + 12) });
  const overflow = () => viewport.evaluate(element => element.scrollHeight > element.clientHeight);
  await expect.poll(overflow).toBe(false);
  const editor = first.getByRole('textbox', { name: '文案全文', exact: true });
  await recordTransition(page, async () => {
    await first.locator('[data-segment-script]').click();
    await expect(editor).toBeFocused();
    await editor.fill('一行手冲咖啡文案\n'.repeat(6));
    await expect.poll(overflow).toBe(true);
    await expect(page.locator('.ag-body-vertical-scroll')).toBeVisible();
  }, sideColumns, 16);
  await recordTransition(page, async () => {
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect.poll(overflow).toBe(false);
  }, sideColumns);
});

/** 同时检查交接中的每一帧和结束后的布局，避免只验证最终静态页面。 */
async function recordTransition(page: Page, action: () => Promise<void>, selector = `header, footer, .segment-grid, .ag-grid-viewport, [col-id="order"] button, header button, footer button, ${sideColumns}`, settleFrames = 3) {
  const recording = page.evaluate(async ({ selector, settleFrames }) => {
    const captureState = { done: false };
    (window as typeof window & { editingCapture?: typeof captureState }).editingCapture = captureState;
    const capture = () => {
      const nodes = [...document.querySelectorAll<HTMLElement>(selector)];
      return nodes.filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && node.getAttribute('aria-label') !== '回到草稿').map(node => {
        const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
        const row = node.closest('[row-id]');
        const key = `${row?.getAttribute('row-id') ?? ''}:${node.tagName}:${node.getAttribute('aria-label') ?? node.getAttribute('data-segment-support') ?? node.className}:${node.tagName === 'BUTTON' ? node.textContent?.trim() : ''}`;
        // 草稿撑高所在行，后续行整体下移。行内控件相对于所在行应保持稳定。
        const y = rect.y - (row?.getBoundingClientRect().y ?? 0);
        return { key, x: rect.x, y, width: rect.width, height: rect.height, opacity: style.opacity };
      });
    };
    const frames = [capture()];
    await new Promise<void>(resolve => {
      let settled = 0;
      const frame = () => { frames.push(capture()); if (captureState.done) settled++; if (settled < settleFrames) requestAnimationFrame(frame); else resolve(); };
      requestAnimationFrame(frame);
    });
    return frames;
  }, { selector, settleFrames });
  try { await action(); }
  finally { await page.evaluate(() => { const state = (window as typeof window & { editingCapture?: { done: boolean } }).editingCapture; if (state) state.done = true; }); }
  const frames = await recording;
  // 样式类可以随业务状态变化，按相同区域及稳定身份比较几何和实际透明度。
  const shape = (frame: typeof frames[number]) => frame.map(({ key, ...appearance }) => appearance);
  const baseline = shape(frames[0]!);
  const differences = frames.flatMap(frame => shape(frame).flatMap((appearance, index) => JSON.stringify(appearance) === JSON.stringify(baseline[index]) ? [] : [{ element: frame[index]!.key, before: baseline[index], after: appearance }]));
  const unique = [...new Map(differences.map(item => [item.element, item])).values()];
  expect(unique).toEqual([]);
}

test('编辑切换保留素材区与配音区的现有 DOM', async ({ page, project }) => {
  const [id] = await project.seed(['保持素材缩略图与配音控件']);
  await page.goto(project.url);
  const row = page.locator(`[row-id="${id}"]`);
  const support = await row.locator('[data-segment-support]').elementHandle();
  const speech = await row.locator('[data-segment-speech]').elementHandle();
  await row.locator('[data-segment-script]').click();
  await expect(page.getByLabel('文案全文', { exact: true })).toBeEditable();
  expect(await support!.evaluate(node => node.isConnected)).toBe(true);
  expect(await speech!.evaluate(node => node.isConnected)).toBe(true);
});

test('窄面板在两行文案之间切换编辑时，正文与下方片段逐帧保持原位', async ({ page, project }, testInfo) => {
  const [target, source, following] = await project.seed([
    '准备器具：滤杯、滤纸、电子秤和手冲壶。',
    '先用热水润湿滤纸，再倒掉滤杯下面的水。把咖啡粉倒进滤杯，轻轻晃平。',
    '第一次注水约 30 mL。',
  ]);
  await page.setViewportSize({ width: 780, height: 578 });
  await page.goto(project.url);
  const row = page.locator(`[row-id="${target}"]`);
  await page.locator(`[row-id="${source}"] [data-segment-script]`).click();
  await expect(page.getByRole('textbox', { name: '文案全文', exact: true })).toBeFocused();
  const frames = page.evaluate(async ({ target, source, following }) => {
    const row = document.querySelector(`[row-id="${target}"]`)!;
    const oldRow = document.querySelector(`[row-id="${source}"]`)!;
    const nextRow = document.querySelector(`[row-id="${following}"]`)!;
    const measure = (segment: Element) => {
      const text = segment.querySelector('.text-summary, textarea')!;
      const { x, y, width, height } = text.getBoundingClientRect();
      return { x, y, width, height, rowHeight: segment.getBoundingClientRect().height };
    };
    const sample = () => ({ target: measure(row), source: measure(oldRow), nextY: nextRow.getBoundingClientRect().top });
    const baseline = sample();
    const differences = new Map<string, ReturnType<typeof sample>>();
    let editFrames = 0;
    const startedAt = performance.now();
    while (editFrames < 8 && performance.now() - startedAt < 3000) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const current = sample();
      const key = JSON.stringify(current);
      if (key !== JSON.stringify(baseline)) differences.set(key, current);
      if (row.querySelector('textarea')) editFrames++;
    }
    return { baseline, editFrames, differences: [...differences.values()] };
  }, { target, source, following });
  await row.locator('[data-segment-script]').click();
  await expect(row.getByRole('textbox', { name: '文案全文', exact: true })).toBeFocused();
  const sample = await frames;
  await testInfo.attach('切换编辑布局', { body: JSON.stringify(sample), contentType: 'application/json' });
  expect(sample.editFrames).toBe(8);
  expect(sample.differences).toEqual([]);
});

test('面板短暂变高再恢复时保留表尾草稿位置，主动滚动优先', async ({ page, project }) => {
  await project.seed(Array.from({ length: 30 }, (_, index) => `片段 ${index + 1}`));
  const small = { width: 758, height: 548 };
  const large = { width: 1138, height: 822 };
  await page.setViewportSize(small);
  await page.goto(project.url);
  const viewport = page.locator('.ag-grid-viewport');
  await expect(page.getByText('片段 1', { exact: true })).toBeVisible();
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.getByText('片段 30', { exact: true }).click();
  const editor = page.getByLabel('文案全文', { exact: true });
  await editor.fill('末行未提交');
  await expect(editor).toBeInViewport();
  const top = () => viewport.evaluate(element => element.scrollTop);
  const before = await top();
  await page.setViewportSize(large);
  await expect.poll(top).toBeLessThan(before);
  await page.setViewportSize(small);
  await expect.poll(top, { timeout: 2000 }).toBe(before);
  await expect(editor).toBeInViewport();
  await expect(editor).toHaveValue('末行未提交');
  await page.setViewportSize(large);
  await expect.poll(top).toBeLessThan(before);
  await viewport.evaluate(element => { element.scrollTop = 100; });
  await expect.poll(top).toBe(100);
  await page.setViewportSize(small);
  await expect.poll(top).toBe(100);
});

test('快速缩放后，独立滚动条不能把恢复的表尾拉回旧位置', async ({ page, project }) => {
  await project.seed(Array.from({ length: 30 }, (_, index) => `片段 ${index + 1}`));
  await page.setViewportSize({ width: 758, height: 548 });
  await page.goto(project.url);
  await expect(page.getByText('片段 1', { exact: true })).toBeVisible();
  const viewport = page.locator('.ag-grid-viewport');
  const bar = page.locator('.ag-body-vertical-scroll-viewport');
  await bar.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.getByText('片段 30', { exact: true })).toBeInViewport();
  const before = await viewport.evaluate(element => element.scrollTop);
  // 两次缩放合并到一帧时，内容区已经恢复，滚动条仍保留放大时的较小上限。
  const clamped = await bar.evaluate(async element => {
    const height = element.style.minHeight;
    element.style.minHeight = `${element.clientHeight + 274}px`;
    const top = element.scrollTop;
    element.style.minHeight = height;
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return top;
  });
  expect(clamped).toBeLessThan(before);
  expect(await viewport.evaluate(element => element.scrollTop)).toBe(before);
  expect(await bar.evaluate(element => element.scrollTop)).toBe(before);
});

test('退出部分可见片段的编辑时不把整行滚入视口', async ({ page, project }) => {
  const ids = await project.seed(Array.from({ length: 12 }, (_, index) => `片段 ${index + 1}`));
  await page.setViewportSize({ width: 780, height: 579 });
  await page.goto(project.url);
  const viewport = page.locator('.ag-grid-viewport');
  await viewport.evaluate(element => { element.scrollTop = 150; });
  await page.locator(`[row-id="${ids[5]}"] [data-segment-script]`).click();
  const editor = page.getByLabel('文案全文', { exact: true });
  await expect(editor).toBeEditable();
  const before = await viewport.evaluate(element => element.scrollTop);
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(page.locator(`[row-id="${ids[5]}"] [col-id="text"]`)).toBeFocused();
  expect(await viewport.evaluate(element => element.scrollTop)).toBe(before);
});

for (const width of [780, 420]) for (const action of ['进入', '切换', '退出', '保存', '放弃'] as const) {
  test(`${width} ${action}编辑时持久控件和表格布局稳定`, async ({ page, project }) => {
    const ids = await project.seed(Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 条测试文案，检查编辑交接。`));
    await page.setViewportSize({ width, height: 579 });
    await page.goto(project.url);
    const add = page.getByRole('button', { name: '新增口播片段', exact: true });
    await expect(add).toBeEnabled(); await expect(add).toHaveCSS('opacity', '1');
    await page.locator(`[row-id="${ids[0]}"] input[type="checkbox"]`).check();
    await expect(page.getByRole('button', { name: '清空勾选', exact: true })).toHaveCSS('opacity', '1');
    const script = (index: number) => page.locator(`[row-id="${ids[index]}"] [data-segment-script]`);
    const editor = page.getByLabel('文案全文', { exact: true });
    if (action !== '进入') { await script(0).click(); await expect(editor).toBeEditable(); }
    if (action === '保存' || action === '放弃') await editor.fill('第 1 条修改文案，检查编辑交接。');
    await recordTransition(page, async () => {
      if (action === '进入') await script(0).click();
      if (action === '切换') await script(1).click();
      if (action === '退出' || action === '放弃') await editor.press('Escape');
      if (action === '保存') await editor.press('Control+Enter');
      if (action === '保存') await expect(editor).toHaveValue('第 2 条测试文案，检查编辑交接。');
      else if (action === '进入' || action === '切换') await expect(editor).toBeEditable();
      else await expect(editor).toHaveCount(0);
    });
  });
}
