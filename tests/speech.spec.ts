import { randomUUID } from 'node:crypto';
import { test, expect } from './helpers/media-project.js';
import { holdRequest, holdResponse } from './helpers/response-gate.js';
import { panelClient, beginEdit, querySpeech, queryExports } from '../src/shared/client.js';

for (const viewport of [{ width: 1600, height: 1000 }, { width: 420, height: 360 }]) test(`声音设置原生键盘、失败恢复和提交互斥 ${viewport.width}`, async ({ page, project }) => {
  await page.setViewportSize(viewport); await page.goto(project.url);
  await page.getByRole('button', { name: '更多', exact: true }).click(); await page.getByRole('button', { name: '声音设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '统一声音设置', exact: true });
  await expect(dialog).toBeFocused(); await expect(dialog).toContainText('已配置不代表服务已验证');
  const configuration = dialog.getByText(/配置说明/);
  const key = dialog.getByText('TOKENDANCE_KEY', { exact: true });
  await expect(key).toBeHidden();
  await configuration.click();
  await expect(key).toBeVisible();
  await configuration.click();
  const speaker = page.getByLabel('统一音色', { exact: true }); const rate = page.getByLabel('统一语速', { exact: true });
  await expect(speaker.locator('option')).toHaveCount(3); await expect(rate.locator('option')).toHaveCount(151);
  await speaker.focus(); await speaker.press('ArrowDown');
  await expect(speaker).toHaveValue('zh_female_santongyongns_saturn_bigtts');
  await expect.poll(async () => (await querySpeech(project.url)).voice.speaker).toBe('zh_female_santongyongns_saturn_bigtts');
  await expect(speaker).toBeFocused();
  await page.route('**/api/speech/voice', route => route.fulfill({ status: 500, json: { error: '本例声音保存失败' } }));
  await rate.selectOption('20'); await expect(dialog.getByRole('alert')).toContainText('本例声音保存失败'); await expect(rate).toHaveValue('0');
  await page.unroute('**/api/speech/voice');
  const gate = await holdResponse(page, '/api/speech/voice');
  try {
    await rate.selectOption('20'); await gate.received;
    await expect(rate).toBeDisabled(); await expect(speaker).toBeDisabled();
    await expect(page.getByRole('button', { name: '关闭声音设置', exact: true })).toBeDisabled();
    await configuration.focus();
    await page.keyboard.press('Escape'); await expect(dialog).toBeVisible();
  } finally { gate.release(); }
  await gate.delivered; await expect(rate).toHaveValue('20');
  await expect(configuration).toBeFocused();
  const close = page.getByRole('button', { name: '关闭声音设置', exact: true }); await close.scrollIntoViewIfNeeded(); await expect(close).toBeInViewport();
  await close.click(); await expect(page.getByRole('button', { name: '更多', exact: true })).toBeFocused();
});

test('声音加载期间入口禁用，外部修改权动态禁用仍可退出', async ({ page, project }) => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/speech', async route => { await ready; await route.continue(); });
  try {
    await page.goto(project.url);
    await page.getByRole('button', { name: '更多', exact: true }).click();
    await expect(page.getByRole('button', { name: '声音设置', exact: true })).toBeDisabled();
  } finally { release(); }
  await page.getByRole('button', { name: '声音设置', exact: true }).click();
  const edit = await beginEdit(project.url);
  try {
    await page.getByLabel('统一音色', { exact: true }).focus();
    await expect(page.getByLabel('统一音色', { exact: true })).toBeDisabled();
    await expect(page.getByRole('dialog', { name: '统一声音设置', exact: true })).toBeFocused();
    await expect(page.getByRole('button', { name: '关闭声音设置', exact: true })).toBeEnabled();
  } finally { await edit.close(); }
});

for (const viewport of [{ width: 1600, height: 1000 }, { width: 360, height: 320 }]) test(`真实配音试听与原生音频controls焦点范围 ${viewport.width}`, async ({ page, project, speechControl }) => {
  await page.setViewportSize(viewport);
  const [id] = await project.seed(['完整的配音文案\n第二行']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).audio.length).toBe(1);
  await page.goto(project.url);
  const row = page.locator(`[row-id="${id}"]`);
  await row.getByRole('button', { name: '试听', exact: true }).click();
  const player = page.locator('main > audio');
  await expect.poll(() => player.evaluate(node => !(node as HTMLAudioElement).paused && (node as HTMLAudioElement).readyState >= 1)).toBe(true);
  expect(await player.evaluate(node => (node as HTMLAudioElement).duration)).toBeGreaterThan(1.9);
  await page.getByRole('button', { name: '暂停试听', exact: true }).click();
  expect(await player.evaluate(node => (node as HTMLAudioElement).paused)).toBe(true);
  await page.getByRole('button', { name: '继续试听', exact: true }).click();
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).press('Enter');
  await page.getByRole('menuitem', { name: '配音记录与保留音频', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '配音详情与保留音频', exact: true });
  await expect(dialog).toContainText('完整的配音文案');
  const audio = dialog.locator('audio'); await audio.focus(); await page.keyboard.press('Space');
  await expect.poll(() => audio.evaluate(node => !(node as HTMLAudioElement).paused)).toBe(true);
  await expect(player).toHaveCount(0);
  await audio.focus(); await page.keyboard.press('ArrowDown');
  expect(await audio.evaluate(node => (node as HTMLAudioElement).volume)).toBeLessThan(1);
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key); expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
  }
  const close = dialog.getByRole('button', { name: '关闭', exact: true });
  await close.scrollIntoViewIfNeeded(); await expect(close).toBeInViewport(); await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0); expect(speechControl.requests).toHaveLength(1);
  expect((await project.status()).modification).toBeNull();
});

test('最新失败由主按钮打开，保留音频与完整历史保持新到旧顺序', async ({ page, project, speechControl }, testInfo) => {
  const [id] = await project.seed(['旧文案']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).audio.length).toBe(1);
  let segment = (await project.status()).snapshot.segments[0]!;
  const fullText = '当前长文案\n' + '完整'.repeat(100) + '\n完整尾部标记';
  await project.modify({ changes: [{ kind: 'edit', expected: segment, text: fullText }] });
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).audio.length).toBe(2);
  speechControl.mode = 'failure'; await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).tasks.at(-1)!.state).toBe('failed');
  await page.setViewportSize({ width: 420, height: 360 });
  await page.goto(project.url); const row = page.locator(`[row-id="${id}"]`);
  await row.getByRole('button', { name: '生成失败，查看错误说明' }).press('Enter');
  await expect(row.getByRole('button', { name: '试听', exact: true })).toHaveCount(0);
  const history = page.getByRole('dialog', { name: '配音详情与保留音频', exact: true });
  const snapshot = history.locator('li').first().locator('p').nth(1);
  await expect(snapshot).toHaveText(fullText);
  // textContent 精确检查换行与尾部，避免原生文本匹配的空白归一化掩盖截断。
  expect(await snapshot.textContent()).toBe(fullText);
  const bounds = await history.evaluate(node => ({ content: node.scrollWidth, available: node.clientWidth }));
  expect(bounds.content).toBeLessThanOrEqual(bounds.available);
  await expect(history.locator('li').last()).toContainText('旧文案');
  await expect(history).toContainText('配音待更新'); await expect(history).toContainText('鉴权失败');
  await page.screenshot({ path: testInfo.outputPath('history-error.png') });
  const retry = history.getByRole('button', { name: '重试配音' });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await history.locator('audio').last().scrollIntoViewIfNeeded();
  await expect(history.locator('audio').last()).toBeInViewport({ ratio: 1 });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await expect(history.getByRole('button', { name: '关闭' })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('history-audio.png') });
  speechControl.mode = 'success';
  await retry.click();
  await expect.poll(() => speechControl.requests.at(-1)?.text).toBe(fullText);
  await expect(history.getByRole('button', { name: '重试配音' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  segment = (await project.status()).snapshot.segments[0]!;
  await project.modify({ changes: [{ kind: 'edit', expected: segment, text: '再次改文案' }] });
  speechControl.mode = 'success';
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  const current = (await project.status()).snapshot.segments[0]!;
  await project.modify({ changes: [{ kind: 'edit', expected: current, text: '音频生成后再改文案' }] });
  await row.getByRole('button', { name: '试听旧配音' }).click();
  await expect(row.getByRole('slider', { name: '配音进度' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await row.getByRole('slider').press('Escape');
  await row.getByRole('button', { name: '待更新' }).click();
  await expect.poll(() => speechControl.requests.at(-1)?.text).toBe('音频生成后再改文案');
  await expect(row.getByRole('button', { name: '试听', exact: true })).toBeVisible();
});

test('未知提交复用原请求标识且不重复付费', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['A']); await page.goto(project.url);
  const ids: string[] = []; let calls = 0;
  await page.route('**/api/speech/submit', async route => {
    ids.push((route.request().postDataJSON() as { requestId: string }).requestId);
    if (++calls === 1) { await route.fetch(); await route.abort('failed'); } else await route.continue();
  });
  await page.locator(`[row-id="${id}"]`).getByRole('button', { name: '生成配音', exact: true }).click();
  await expect(page.getByLabel('操作异常', { exact: true })).toContainText('提交未确认');
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).press('Enter');
  await page.locator('[data-speech-generate]').click();
  await expect.poll(() => ids.length).toBe(2); expect(ids[0]).toBe(ids[1]);
  expect(speechControl.requests).toHaveLength(1);
});

for (const kind of ['配音', '导出'] as const) test(`${kind}已受理，轮询尚未确认时保持项目受限`, async ({ page, project, speechControl }) => {
  await project.seed(['第一句']);
  speechControl.mode = 'pending';
  await page.goto(project.url);
  const add = page.getByRole('button', { name: '新增口播片段' });
  const submit = page.getByRole('button', { name: '导出全片' });
  const generate = page.getByRole('button', { name: '生成配音', exact: true });
  await expect(submit).toBeEnabled();
  await expect(generate).toBeEnabled();
  const gate = await holdResponse(page, kind === '配音' ? '/api/speech' : '/api/exports');
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  await page.route('**/api/status', async route => { await promise; await route.continue(); });
  try {
    await gate.received;
    await (kind === '配音' ? generate : submit).click();
    await expect(page.locator('header')).toContainText(kind === '配音' ? '片段 1 配音中' : '全片导出中', { timeout: 3000 });
    await expect(add).toBeDisabled();
    await expect(submit).toBeDisabled();
  } finally { resolve(); gate.release(); speechControl.release(); }
  await expect(add).toBeEnabled();
});

test('亮色占用提示与查找完整可见，操作关联原因，轮询不重复播报', async ({ page, project, speechControl }, testInfo) => {
  const [id] = await project.seed(['口播第一句', '下一句', '等待配音']);
  speechControl.mode = 'pending';
  await page.goto(project.url);
  const add = page.getByRole('button', { name: '新增口播片段' });
  await expect(add).toBeEnabled();
  const first = page.locator(`[row-id="${id}"]`);
  await first.getByRole('checkbox').check();
  await page.getByRole('button', { name: '查找', exact: true }).click();
  const search = page.getByRole('dialog', { name: '查找口播片段' });
  const input = search.getByRole('textbox');
  await input.fill('第一句');
  await panelClient(project.url).submitSpeechBatch({ requestId: randomUUID(), mode: 'generate', scope: { kind: 'all' } });
  const notice = page.locator('header').getByRole('status').filter({ hasText: '批量配音中' });
  await expect(notice).toContainText('已处理 0/3');
  await expect(input).toBeFocused();
  const mutations = await notice.evaluateHandle(element => {
    const changes: string[] = [];
    new MutationObserver(() => changes.push(element.textContent!)).observe(element, { subtree: true, childList: true, characterData: true });
    return changes;
  });
  for (const [width, height] of [[1280, 800], [780, 579], [420, 360], [280, 540]] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: width === 1280 ? 'light' : 'dark' });
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
    for (const item of [notice, search, ...await page.locator('header').getByRole('button').all()]) {
      await expect(item).toBeInViewport({ ratio: 1 });
    }
    const statusBox = (await notice.boundingBox())!;
    const searchBox = (await search.boundingBox())!;
    expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(searchBox.y);
    expect(searchBox.y + searchBox.height).toBeLessThanOrEqual((await first.boundingBox())!.y);
    await page.screenshot({ path: testInfo.outputPath(`restriction-${width}.png`) });
  }
  await page.waitForResponse('**/api/speech');
  expect(await mutations.jsonValue()).toEqual([]);
  await expect(first.getByRole('checkbox')).toBeChecked();
  for (const button of [add, page.getByRole('button', { name: '删除已勾选' }), first.getByRole('button', { name: '拖动片段 1' }), first.getByRole('button', { name: '生成中…' })]) {
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute('aria-describedby', await notice.getAttribute('id') ?? '');
    await expect(button).toHaveAccessibleDescription(/批量配音中/);
  }
  speechControl.mode = 'success';
  speechControl.release();
  await expect(add).toBeEnabled();
  await expect(input).toBeFocused();
  await expect(first.getByRole('checkbox')).toBeChecked();
});

test('批量配音按原批次统计并提前禁用导出，改选、重复请求和查找不影响进度', async ({ page, project, speechControl }) => {
  const ids = await project.seed([...Array.from({ length: 10 }, (_, i) => '第' + i + '句'), '']);
  const provider = speechControl.runtime.fetch!;
  speechControl.runtime.fetch = (...args) => {
    const index = speechControl.requests.length;
    speechControl.mode = index === 2 ? 'failure' : index === 4 ? 'unknown' : [3, 5].includes(index) ? 'pending' : 'success';
    return provider(...args);
  };
  const client = panelClient(project.url);
  const batch = await client.submitSpeechBatch({ requestId: randomUUID(), mode: 'generate', scope: { kind: 'ids', ids: [...ids, randomUUID()] } });
  expect(batch.summary).toMatchObject({ accepted: 10, skipped: 1, rejected: 1 });
  await expect.poll(() => speechControl.requests.length).toBe(4);
  await client.submitSpeechBatch(batch.request);
  await client.submitSpeechBatch({ requestId: randomUUID(), mode: 'generate', scope: { kind: 'ids', ids: [ids[3]!] } });
  await page.goto(project.url);
  const notice = page.locator('header');
  await expect(notice).toContainText('批量配音中，已处理 3/10，1 项失败。整批结束前暂不能新增或修改片段，可继续阅读和试听。');
  await page.getByRole('row').nth(1).getByRole('checkbox').check();
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await page.getByLabel('查找文案', { exact: true }).fill('未匹配');
  await expect(notice).toContainText('已处理 3/10');
  await expect(page.locator('footer')).not.toContainText('3/10');
  const add = page.getByRole('button', { name: '新增口播片段' });
  await expect(add).toBeDisabled();
  const submit = page.getByRole('button', { name: '导出全片' });
  let submissions = 0;
  page.on('request', request => { if (request.url().endsWith('/api/exports/submit')) submissions++; });
  await expect(submit).toBeDisabled();
  await submit.click({ force: true });
  await submit.press('Enter');
  speechControl.release();
  await expect(notice).toContainText('已处理 5/10，1 项失败，1 项中断');
  await expect(page.locator('footer')).toContainText('1 项失败，1 项中断');
  await expect(add).toBeDisabled();
  await expect(page.locator('footer')).toContainText('结果未知，可能已计费');
  expect(submissions).toBe(0);
  expect((await queryExports(project.url)).tasks).toEqual([]);
  await page.getByRole('button', { name: '任务详情', exact: true }).click();
  const tasks = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(tasks.getByRole('region', { name: '进行中' })).toContainText('已处理 5/10');
  await expect(tasks).not.toContainText(batch.request.requestId);
  await expect(tasks).not.toContainText(batch.id);
  speechControl.release();
  await expect(tasks.getByRole('region', { name: '待处理问题' })).toContainText('鉴权失败');
  await expect(tasks.getByRole('region', { name: '进行中' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(add).toBeEnabled();
  await expect(page.locator('footer')).toContainText('结果未知，可能已计费');
  expect(speechControl.requests).toHaveLength(10);
});

test('配音更多操作设置开口前停顿，锁定时禁用且试听仍播放原配音', async ({ page, project, speechControl }) => {
  await page.setViewportSize({ width: 420, height: 360 });
  const [id] = await project.seed(['本句配音', '用来锁定项目']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.goto(project.url);
  const menu = page.getByRole('button', { name: '片段 1 配音更多操作', exact: true });
  await menu.press('Enter');
  const setting = page.getByRole('menuitem', { name: '开口前停顿…', exact: true });
  await setting.click();
  const dialog = page.getByRole('dialog', { name: '开口前停顿', exact: true });
  const seconds = dialog.getByLabel('停顿秒数', { exact: true });
  await expect(seconds).toHaveValue('0');
  await expect(seconds).toBeFocused();
  await page.keyboard.type('1.5');
  await expect(seconds).toHaveValue('1.5');
  await page.setViewportSize({ width: 320, height: 260 });
  for (const invalid of ['-0.01', '5.01', '1.000', '1.001', '0.30000000000000001']) {
    await seconds.fill(invalid);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog.getByRole('alert')).toContainText('最多两位小数');
    await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(seconds).toBeInViewport({ ratio: 1 });
    await expect(seconds).toBeFocused();
    expect((await project.status()).snapshot.segments[0]?.pause).toBe(0);
  }
  await page.setViewportSize({ width: 420, height: 360 });
  await seconds.fill('1.31');
  await seconds.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(menu).toBeFocused();
  const row = page.locator(`[row-id="${id}"]`);
  await expect(row.getByText('停顿 1.31 秒', { exact: true })).toBeVisible();
  expect((await project.status()).snapshot.segments[0]?.pause).toBe(1.31);
  await row.getByRole('button', { name: '试听', exact: true }).click();
  const player = page.locator('main > audio');
  await expect.poll(() => player.evaluate(node => (node as HTMLAudioElement).duration)).toBeLessThan(2.5);
  expect((await querySpeech(project.url)).audio[0]?.valid).toBe(true);

  speechControl.mode = 'pending';
  const second = (await project.status()).snapshot.segments[1]!;
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: second.id });
  try {
    await menu.press('Enter');
    await expect(setting).toBeDisabled();
    const rejected = await fetch(`${project.url}/api/codex/modify`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changes: [{ kind: 'pause', expected: second, seconds: 1 }] }) });
    expect(rejected.ok).toBe(false);
    expect(await rejected.json()).toMatchObject({ error: expect.stringContaining('项目已锁定') });
  } finally { speechControl.release(); }
});

for (const mode of ['failure', 'unknown'] as const) test(`重新生成${mode === 'failure' ? '失败' : '中断'}后恢复新增，主动重试前不重复提交`, async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['已有有效配音']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  speechControl.mode = mode;
  await page.goto(project.url);
  await page.getByRole('button', { name: '片段 1 配音更多操作' }).click();
  await page.getByRole('menuitem', { name: '重新生成' }).click();
  const add = page.getByRole('button', { name: '新增口播片段' });
  await expect(page.locator('footer')).toContainText(mode === 'unknown' ? '结果未知，可能已计费' : '1 项失败');
  await expect(add).toBeEnabled();
  const notice = page.locator('header').getByRole('status');
  await expect(notice).toBeEmpty();
  await page.getByRole('button', { name: '任务详情' }).click();
  expect(speechControl.requests).toHaveLength(2);
  speechControl.mode = 'pending';
  await page.getByRole('button', { name: '重试配音' }).click();
  if (mode === 'unknown') await page.getByRole('button', { name: '确认重试' }).click();
  await expect(page.getByRole('region', { name: '进行中' })).toContainText('片段 1 配音中');
  await page.keyboard.press('Escape');
  await expect(notice).toContainText('片段 1 配音中');
  await expect(add).toBeDisabled();
  speechControl.release();
  await expect(add).toBeEnabled();
  expect(speechControl.requests).toHaveLength(3);
});

test('配音生成期间主按钮显示进度且重复入口禁用，完成后恢复试听', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['A']); await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  speechControl.mode = 'pending'; await page.goto(project.url);
  const add = page.getByRole('button', { name: '新增口播片段' });
  const submit = page.getByRole('button', { name: '导出全片' });
  await expect(add).toBeEnabled();
  const size = await add.boundingBox();
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).press('Enter');
  await page.locator('[data-speech-generate]').click();
  await expect.poll(() => speechControl.requests.length).toBe(2);
  const reason = '片段 1 配音中，暂不能新增或修改片段，可继续阅读和试听。';
  const notice = page.locator('header').getByRole('status');
  await expect(notice).toHaveText(reason);
  await expect(add).toBeDisabled();
  await expect(add).toHaveAccessibleDescription(reason);
  await expect(add).toHaveAttribute('title', reason);
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(/查找与勾选不改变范围.*片段 1 配音中/);
  await expect(add).toHaveCSS('opacity', '1');
  await expect(add).toHaveCSS('background-color', 'rgb(244, 244, 245)');
  await add.hover();
  await expect(add).toHaveCSS('cursor', 'default');
  await expect(add).toHaveCSS('background-color', 'rgb(244, 244, 245)');
  expect(await add.boundingBox()).toEqual(size);
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).press('Enter');
  await expect(page.locator('[data-speech-generate]')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape'); await expect(page.locator(`[row-id="${id}"]`).getByRole('button', { name: '生成中…', exact: true })).toBeDisabled();
  speechControl.release(); await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await expect(add).toBeEnabled();
  await expect(notice).toBeEmpty();
  await expect(add).not.toHaveAttribute('aria-describedby');
  await expect(submit).toHaveAccessibleDescription('全片导出：查找与勾选不改变范围');
  expect(speechControl.requests).toHaveLength(2);
});

test('任务在修改权申请期间锁住项目，保留草稿并等待人工重试', async ({ page, project, speechControl }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  const script = (id: string) => page.locator(`[row-id="${id}"] [data-segment-script]`);
  try {
    await page.goto(project.url);
    await script(a!).click(); await grant.received;
    await input.fill('A 草稿');
    await script(b!).click();
    speechControl.mode = 'pending';
    await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: b! });
    grant.release();
    await expect(page.locator('footer')).toContainText('配音进行中，项目已锁定');
    await expect(input).toBeEditable();
    await expect(input).toBeFocused();
    await expect(script(b!)).toHaveAttribute('aria-disabled', 'true');
    speechControl.release();
    await expect.poll(async () => (await project.status()).taskLocked).toBe(false);
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
    await input.press('Alt+Enter');
    await expect.poll(async () => (await project.status()).snapshot.segments[0]!.text).toBe('A 草稿');
    await expect(input).toBeFocused();
  } finally { grant.release(); speechControl.release(); }
});

test.describe('未配置声音', () => {
  test.use({ speechRuntime: { key: () => '', configPath: '/controlled/unconfigured.env' } });
  test('未配置凭据仍可查看设置并给出本机配置说明', async ({ page, project }) => {
    await page.goto(project.url); await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('button', { name: '声音设置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '统一声音设置', exact: true });
    await expect(dialog).toContainText('TokenDance 凭据：未配置');
    await expect(dialog).toContainText('/controlled/unconfigured.env'); await expect(dialog).toContainText('TOKENDANCE_KEY');
    await expect(dialog.getByText('/controlled/unconfigured.env')).toBeVisible();
  });
});

test('保留上限移除正在试听的旧音频后停止并移除播放器', async ({ page, project }) => {
  const [id] = await project.seed(['A']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.goto(project.url); await page.locator(`[row-id="${id}"]`).getByRole('button', { name: '试听', exact: true }).click();
  await expect.poll(() => page.locator('main > audio').evaluate(node => !(node as HTMLAudioElement).paused)).toBe(true);
  for (let i = 0; i < 3; i++) {
    await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
    await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  }
  await expect(page.locator('main > audio')).toHaveCount(0);
  expect((await querySpeech(project.url)).audio).toHaveLength(3);
});

test('结果未知仍保留旧有效音频，完整计费警告可从历史访问', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['A']); await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  speechControl.mode = 'unknown'; await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).tasks.at(-1)!.state).toBe('unknown');
  await page.goto(project.url); const row = page.locator(`[row-id="${id}"]`);
  await expect(row.getByRole('button', { name: '结果未知，查看错误说明' })).toBeEnabled();
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).press('Enter');
  await page.getByRole('menuitem', { name: '配音记录与保留音频', exact: true }).click();
  const history = page.getByRole('dialog', { name: '配音详情与保留音频', exact: true });
  await expect(history).toContainText('可能已计费');
  await expect(history.getByLabel('试听 A')).toBeVisible();
  expect((await querySpeech(project.url)).audio).toHaveLength(1);
});

for (const entry of ['原位'] as const) test(`${entry}配音先保存草稿，失败不调用供应商，试听不结束编辑`, async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['原配音文案']);
  await panelClient(project.url).submitSpeech({ requestId: randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).audio.length).toBe(1);
  await page.goto(project.url);
  await page.locator(`[row-id="${id}"] [data-segment-script]`).dblclick();
  const input = page.getByLabel('文案全文', { exact: true });
  await input.fill('保存后用于配音的新文案');
  const area = page.locator(`[row-id="${id}"]`);
  await area.getByRole('button', { name: '试听', exact: true }).click();
  await expect(input).toHaveValue('保存后用于配音的新文案');
  expect((await project.status()).snapshot.segments[0]!.text).toBe('原配音文案');
  await page.getByRole('button', { name: '暂停试听', exact: true }).click();
  const generate = async () => {
    if (entry === '原位') {
      await area.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).click();
      await page.getByRole('menuitem', { name: '重新生成', exact: true }).click();
    } else await area.getByRole('button', { name: '重新生成', exact: true }).click();
  };
  await page.route('**/api/segments/edit', route => route.fulfill({ status: 500, json: { error: '配音前保存失败' } }));
  await generate();
  await expect(page.locator('footer')).toContainText('配音前保存失败');
  expect(speechControl.requests).toHaveLength(1);
  await expect(input).toHaveValue('保存后用于配音的新文案');
  await page.unroute('**/api/segments/edit');
  await generate();
  await expect.poll(() => speechControl.requests.map(request => request.text)).toEqual(['原配音文案', '保存后用于配音的新文案']);
  await expect.poll(async () => (await querySpeech(project.url)).audio.length).toBe(2);
  expect((await project.status()).snapshot.segments[0]!.text).toBe('保存后用于配音的新文案');
});

test('空文案的未保存输入也能从明确入口保存后生成配音', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['']); await page.goto(project.url);
  await page.locator(`[row-id="${id}"] [data-segment-script]`).dblclick();
  await page.getByLabel('文案全文', { exact: true }).fill('新输入的第一句');
  await page.locator(`[row-id="${id}"]`).getByRole('button', { name: '生成配音', exact: true }).click();
  await expect.poll(() => speechControl.requests.map(request => request.text)).toEqual(['新输入的第一句']);
  expect((await project.status()).snapshot.segments[0]!.text).toBe('新输入的第一句');
});

test('行尾配音菜单根据空文案的新草稿启用，保存后只生成一次', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['']); await page.goto(project.url);
  await page.locator(`[row-id="${id}"] [data-segment-script]`).dblclick();
  await page.getByLabel('文案全文', { exact: true }).fill('菜单发起的新配音');
  await page.getByRole('button', { name: '片段 1 配音更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '重新生成', exact: true }).click();
  await expect.poll(() => speechControl.requests.map(request => request.text)).toEqual(['菜单发起的新配音']);
});
