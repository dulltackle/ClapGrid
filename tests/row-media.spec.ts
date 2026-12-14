import { randomUUID } from 'node:crypto';
import { panelTheme } from './helpers/theme-contract.js';
import { test, expect } from './helpers/media-project.js';
import { codexClient, panelClient, querySpeech } from '../src/shared/client.js';

test('极窄面板试听旧配音时，进度、停顿、菜单和素材都在行内', async ({ page, project }, testInfo) => {
  const [id] = await project.seed(['清晨', '第二句']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  const current = async () => (await project.status()).snapshot.segments[0]!;
  await project.modify({ changes: [{ kind: 'pause', expected: await current(), seconds: 1.23 }] });
  await project.modify({ changes: [{ kind: 'edit', expected: await current(), text: '清晨六点' }] });
  await page.setViewportSize({ width: 280, height: 540 });
  await page.goto(project.url);
  const first = page.locator(`[row-id="${id}"]`);
  await first.getByRole('button', { name: '试听旧配音' }).click();
  await first.getByRole('button', { name: '暂停试听' }).press('Enter');
  await expect(first.getByRole('slider')).toBeVisible();
  const menu = first.getByRole('button', { name: '片段 1 配音更多操作' });
  for (const width of [280, 320, 360, 420, 900]) {
    await page.setViewportSize({ width, height: 540 });
    await expect(page.locator('.ag-body-horizontal-scroll')).not.toBeVisible();
    await expect(first.getByRole('button', { name: /画面素材/ })).toBeInViewport({ ratio: 1 });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect.poll(() => first.evaluate(row => {
      const cell = row.querySelector('[col-id="speech"]')!.getBoundingClientRect();
      const content = row.querySelector('[data-segment-speech]')!;
      const pause = content.lastElementChild!.getBoundingClientRect();
      const controls = content.firstElementChild!.getBoundingClientRect();
      return pause.top - controls.bottom >= 4 && cell.bottom - pause.bottom >= 4 && content.scrollWidth <= content.clientWidth;
    })).toBe(true);
    if (width >= 320) await expect.poll(async () => (await page.locator('.ag-row[row-index="1"]').boundingBox())!.height).toBeLessThanOrEqual(52);
    await page.screenshot({ path: testInfo.outputPath(`speech-${width}.png`) });
  }
});

for (const environment of ['wide', 'compact', 'touch'] as const) test.describe(environment, () => {
  test.use({ viewport: environment === 'wide' ? { width: 1200, height: 800 } : { width: 780, height: 579 }, hasTouch: environment === 'touch', isMobile: environment === 'touch' });
  test('悬浮素材卡键盘添加与移出，试听拖动与键盘进度，全表单条播放', async ({ page, project, mediaFiles }) => {
    const [a, b] = await project.seed(['A', 'B']);
    const { asset } = await codexClient(project.url).importVideo(mediaFiles.video);
    for (const id of [a!, b!]) {
      await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id });
      await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
    }
    await page.goto(project.url);
    const row = page.locator(`[row-id="${a}"]`);
    await row.getByRole('button', { name: /片段 1 画面素材/ }).press('Enter');
    await page.getByRole('dialog', { name: '片段 1 素材面板', exact: true }).getByRole('button', { name: '为片段 1 添加画面素材', exact: true }).press('Enter');
    await page.getByLabel('项目素材', { exact: true }).selectOption(asset.id);
    await page.getByRole('button', { name: '加入本句', exact: true }).press('Enter');
    const originalButton = page.getByRole('button', { name: '播放原件 实际素材.mp4', exact: true });
    await originalButton.press('Enter');
    const original = page.getByRole('dialog', { name: '视频原件', exact: true });
    await expect(original).toBeVisible(); await page.keyboard.press('Escape');
    await expect(original).toHaveCount(0);
    await expect(originalButton).toBeFocused();
    await page.getByRole('button', { name: '移出本句 实际素材.mp4', exact: true }).press('Enter');
    await expect(row.getByRole('button', { name: '片段 1 画面素材（0）', exact: true })).toBeVisible();
    await row.getByRole('button', { name: '片段 1 画面素材（0）', exact: true }).press('Enter');
    await expect(page.getByRole('dialog', { name: '片段 1 素材面板', exact: true })).toHaveCount(0);
    const listen = row.getByRole('button', { name: '试听', exact: true });
    await expect(listen).toHaveText('0:02');
    const speech = row.getByRole('region', { name: '片段 1 配音' });
    const speechWidth = (await speech.boundingBox())!.width;
    await listen.press('Enter');
    const player = page.locator('main > audio');
    await expect.poll(() => player.evaluate(node => (node as HTMLAudioElement).readyState)).toBeGreaterThan(0);
    const pause = row.getByRole('button', { name: '暂停试听', exact: true });
    const slider = row.getByRole('slider', { name: '配音进度', exact: true });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(pause).toBeFocused();
    await expect(pause).toHaveCSS('border-top-style', 'solid');
    await expect(speech.getByText(/^0:0[01]$/)).toBeVisible();
    expect((await speech.boundingBox())!.width).toBe(speechWidth);
    await page.getByRole('button', { name: '查找', exact: true }).focus();
    await expect.poll(() => row.evaluate(node => getComputedStyle(node, '::after').width)).toBe('2px');
    await pause.focus();
    await page.keyboard.press('Tab');
    await expect(slider).toBeFocused();
    await expect(slider).toHaveCSS('outline', `${panelTheme.color.focus} solid 2px`);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await slider.press('Home'); await slider.press('ArrowRight');
    await expect.poll(() => player.evaluate(node => (node as HTMLAudioElement).currentTime)).toBeGreaterThan(0);
    const bounds = (await slider.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * .2, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => player.evaluate(node => (node as HTMLAudioElement).currentTime)).toBeGreaterThan(.5);
    await page.locator(`[row-id="${b}"]`).getByRole('button', { name: '试听', exact: true }).press('Enter');
    await expect(player).toHaveAttribute('src', (await querySpeech(project.url)).audio.find(audio => audio.segmentId === b)!.url);
    await expect(page.getByRole('slider', { name: '配音进度', exact: true })).toHaveCount(1);
    await expect(slider).toHaveCount(0);
    await page.getByRole('slider', { name: '配音进度', exact: true }).press('Escape');
    await expect(page.getByRole('slider')).toHaveCount(0);
  });
});

test('结果未知错误可点击查看，重试提示可能计费且取消不提交', async ({ page, project, speechControl }) => {
  await project.seed(['A']); speechControl.mode = 'unknown';
  await page.goto(project.url);
  await page.route('**/api/speech/submit', async route => { await route.fetch(); await route.abort('failed'); });
  await page.getByRole('button', { name: '生成配音', exact: true }).click();
  await expect(page.getByLabel('操作异常')).toContainText('提交未确认');
  await page.unroute('**/api/speech/submit');
  await expect.poll(async () => (await querySpeech(project.url)).tasks[0]?.state).toBe('unknown');
  await page.getByRole('button', { name: '结果未知，查看错误说明', exact: true }).press('Enter');
  await expect(page.getByRole('dialog', { name: '配音详情与保留音频', exact: true })).toContainText('可能已计费');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '配音详情与保留音频', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '结果未知，查看错误说明' })).toBeFocused();
  await page.getByRole('button', { name: '任务详情' }).click();
  const tasks = page.getByRole('dialog', { name: '任务记录' });
  const retry = tasks.getByRole('button', { name: '重试配音' });
  await expect(tasks.getByRole('region', { name: '待处理问题' })).toContainText('可能已计费');
  await retry.press('Enter');
  const confirmation = page.getByRole('alertdialog'); await expect(confirmation).toContainText('可能已计费');
  await confirmation.getByRole('button', { name: '取消', exact: true }).press('Enter');
  await expect(retry).toBeFocused();
  expect(speechControl.requests).toHaveLength(1);
  await page.route('**/api/speech/submit', route => route.fulfill({ status: 500, json: { error: '本例重试失败' } }));
  await retry.press('Enter');
  await confirmation.getByRole('button', { name: '确认重试', exact: true }).press('Enter');
  await expect(tasks.getByRole('alert')).toContainText('本例重试失败');
  expect(speechControl.requests).toHaveLength(1);
  await page.unroute('**/api/speech/submit');
  speechControl.mode = 'success';
  await retry.press('Enter');
  await confirmation.getByRole('button', { name: '确认重试', exact: true }).press('Enter');
  await expect.poll(() => speechControl.requests.length).toBe(2);
  await expect(tasks).toContainText('暂无任务记录');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '试听', exact: true })).toBeVisible();
});

test('外部为正在试听的片段配音时仍可控制试听并从键盘退出', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['A']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.goto(project.url);
  await page.getByRole('button', { name: '试听', exact: true }).press('Enter');
  const pause = page.getByRole('button', { name: '暂停试听', exact: true });
  await expect(pause).toBeFocused();
  await page.keyboard.press('Enter');
  speechControl.mode = 'pending';
  try {
    await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
    await expect(page.getByRole('button', { name: '生成中…', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '继续试听', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('slider', { name: '配音进度' })).toHaveCount(0);
    await expect(page.locator('main > audio')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '片段 1 配音更多操作' })).toBeFocused();
  } finally { speechControl.release(); }
});

test('780px 下旧配音仍在试听时，失败说明和配音菜单均可点击', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['保留试听']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.setViewportSize({ width: 780, height: 579 }); await page.goto(project.url);
  await page.getByRole('button', { name: '试听', exact: true }).press('Enter');
  await page.getByRole('button', { name: '暂停试听', exact: true }).press('Enter');
  speechControl.mode = 'failure';
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect(page.getByRole('button', { name: '生成失败，查看错误说明' })).toBeVisible();
  await expect(page.getByRole('slider', { name: '配音进度' })).toBeVisible();
  const menu = page.getByRole('button', { name: '片段 1 配音更多操作' });
  expect(await menu.evaluate(button => {
    const r = button.getBoundingClientRect();
    return r.width >= 32 && button.contains(document.elementFromPoint(r.right - 1, r.top + r.height / 2));
  })).toBe(true);
  await menu.click();
  await expect(page.getByRole('menuitem', { name: '配音记录与保留音频' })).toBeVisible();
});
