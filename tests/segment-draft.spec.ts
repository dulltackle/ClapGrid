import { beginEdit } from '../src/shared/client.js';
import { test, expect } from './helpers/project.js';
import { holdRequest, holdResponse } from './helpers/response-gate.js';

for (const entry of ['单击', 'Enter', 'F2']) test(`${entry}后无需等修改权即可输入，显式保存才写入`, async ({ page, project }) => {
  const [a] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const writes = await holdResponse(page, '/api/segments/edit');
  try {
    await page.goto(project.url);
    const cell = page.locator(`[row-id="${a}"] [col-id="text"]`);
    if (entry === '单击') await cell.locator('[data-segment-script]').click();
    else await cell.press(entry);
    await grant.received;
    const input = page.getByLabel('文案全文', { exact: true });
    await expect(input).toBeFocused({ timeout: 3000 });
    await page.keyboard.type(' first');
    await input.press('Shift+ArrowLeft');
    await expect(page.getByText('正在取得修改权', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '导出全片' })).toHaveAccessibleDescription(/查找与勾选不改变范围.*正在取得修改权/);
    expect(writes.calls).toBe(0);
    await expect(page.locator('header').getByRole('status')).toBeEmpty();
    grant.release();
    await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('A first');
    expect(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([6, 7]);
    expect(writes.calls).toBe(0);
    await input.press('Alt+Enter');
    await writes.received;
    await expect(page.locator('header').getByRole('status')).toBeEmpty();
    writes.release();
    await expect(page.getByText('保存中…', { exact: true })).toHaveCount(0);
    expect(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([6, 7]);
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A first');
    expect(writes.calls).toBe(1);
  } finally { grant.release(); writes.release(); }
});

test('保存中 Esc 不撤销请求，新查找取消迟到导航但接收保存结果', async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']); await page.goto(project.url);
  await page.locator(`[row-id="${a}"] [col-id="text"]`).press('F2');
  const input = page.getByLabel('文案全文', { exact: true }); await input.fill('已接收的 A');
  const gate = await holdResponse(page, '/api/segments/edit');
  try {
    await page.locator(`[row-id="${b}"] [col-id="text"]`).press('F2'); await gate.received;
    await input.press('Escape'); await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await page.getByRole('button', { name: '查找', exact: true }).click();
  } finally { gate.release(); }
  await gate.delivered;
  expect((await project.status()).snapshot.segments[0]!.text).toBe('已接收的 A');
  await expect(page.getByLabel('查找文案', { exact: true })).toBeFocused();
  await expect(page.getByLabel('文案全文', { exact: true })).toHaveCount(0);
});

test('显式保存迟到时保留新查找焦点，接收保存结果', async ({ page, project }) => {
  const [a] = await project.seed(['A', 'B']); await page.goto(project.url);
  await page.locator(`[row-id="${a}"] [col-id="text"]`).press('F2');
  const input = page.getByLabel('文案全文', { exact: true }); await input.fill('A 已保存');
  const gate = await holdResponse(page, '/api/segments/edit');
  try {
    await input.press('Control+Enter'); await gate.received;
    await page.getByRole('button', { name: '查找', exact: true }).click();
    await page.getByLabel('查找文案', { exact: true }).fill('B');
  } finally { gate.release(); }
  await gate.delivered; await expect(input).toHaveCount(0);
  await expect(page.getByLabel('查找文案', { exact: true })).toBeFocused();
  expect((await project.status()).snapshot.segments[0]!.text).toBe('A 已保存');
});

test('申请修改权期间查找保留焦点和草稿，不写入项目', async ({ page, project }) => {
  const [a] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  let writes = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/segments/edit') writes++; });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    const input = page.getByLabel('文案全文', { exact: true });
    await input.fill('查找前的草稿');
    await page.getByRole('button', { name: '查找', exact: true }).click();
    const search = page.getByLabel('查找文案', { exact: true });
    await search.fill('B');
    expect(writes).toBe(0);
    grant.release();
    await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
    await expect(search).toBeFocused();
    await expect(input).toHaveValue('查找前的草稿');
    expect(writes).toBe(0);
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
  } finally { grant.release(); }
});

test('等待修改权时切行，点击返回时新行已能接收首个按键', async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    await expect(page.locator(`[row-id="${a}"] textarea`)).toBeFocused();
    const focused = await page.locator(`[row-id="${b}"] [data-segment-script]`).evaluate((element: HTMLElement) => {
      element.click();
      return document.querySelector('textarea:focus')?.closest('[row-id]')?.getAttribute('row-id');
    });
    expect(focused).toBe(b);
    await page.keyboard.type('1');
    await expect(page.locator(`[row-id="${b}"] textarea`)).toHaveValue('B1');
  } finally { grant.release(); }
});

for (const action of ['直接切换', '改回后切换', '放弃'] as const) test(`旧申请迟到时${action}仍可立即完成`, async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const release = await holdResponse(page, '/api/edit-session/release');
  const script = (id: string) => page.locator(`[row-id="${id}"] [data-segment-script]`);
  const input = page.getByLabel('文案全文', { exact: true });
  try {
    await page.goto(project.url);
    await script(a!).click();
    await grant.received;
    if (action === '改回后切换') { await input.fill('A 已改'); await input.fill('A'); }
    if (action === '放弃') {
      await input.fill('将丢弃');
      await input.press('Escape');
      await expect(input).toHaveCount(0);
    } else {
      await script(b!).click();
      await expect(page.locator(`[row-id="${b}"] textarea`)).toBeFocused();
      await page.keyboard.type(' first');
      await input.press('Shift+ArrowLeft');
    }
    grant.release();
    await release.received;
    release.release();
    await release.delivered;
    if (action === '放弃') await expect(input).toHaveCount(0);
    else {
      await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('B first');
      expect(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([6, 7]);
    }
    expect((await project.status()).snapshot.segments.map(segment => segment.text)).toEqual(['A', 'B']);
  } finally { grant.release(); release.release(); }
});

for (const [key, column, next, inline] of [
  ['Enter', 'text', true, false], ['Tab', 'speech', false, false], ['Shift+Tab', 'order', false, false],
  ['Control+Enter', 'text', true, true], ['Meta+Enter', 'text', true, true], ['空白单元格', 'order', false, false],
] as const) test(`等待中 ${key} 只写一次，获权后到指定位置`, async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  let writes = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/segments/edit') writes++; });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    await input.fill('A 草稿');
    await input.press('Shift+Enter');
    await page.keyboard.insertText('第二行');
    const destination = page.locator(`[row-id="${next ? b : a}"] [col-id="${column}"]`);
    if (key === '空白单元格') await destination.click({ position: { x: 2, y: 3 } });
    else await input.press(key);
    expect(writes).toBe(0);
    grant.release();
    if (inline) await expect(destination.getByRole('textbox')).toBeFocused();
    else {
      await expect(input).toHaveCount(0);
      if (key !== '空白单元格') await expect(destination).toBeFocused();
    }
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A 草稿\n第二行');
    expect(writes).toBe(1);
  } finally { grant.release(); }
});

test('等待修改权时点击另一行后立即按 Esc，延迟的点击不能重开编辑', async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  let requests = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/edit-session') requests++; });
  const input = page.getByLabel('文案全文', { exact: true });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    await input.fill('A 草稿');
    // 固定先收到 Esc、后派发 AG Grid 异步点击回调的顺序。
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.locator(`[row-id="${b}"] [data-segment-script]`).click();
    await input.press('Escape');
    await page.clock.runFor(100);
    await page.clock.resume();
  } finally { grant.release(); }
  await grant.answered;
  await expect(input).toHaveCount(0);
  await expect.poll(async () => (await project.status()).modification).toBeNull();
  expect(requests).toBe(1);
  expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
});

for (const action of ['最后目标', '补字撤销', 'Esc 放弃'] as const) test(`待保存的文案支持${action}`, async ({ page, project }) => {
  const [a, b, c] = await project.seed(['A', 'B', 'C']);
  const grant = await holdRequest(page, '/api/edit-session');
  const script = (id: string) => page.locator(`[row-id="${id}"] [data-segment-script]`);
  const input = page.getByLabel('文案全文', { exact: true });
  let writes = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/segments/edit') writes++; });
  try {
    await page.goto(project.url);
    await script(a!).click(); await grant.received;
    await input.fill('A 草稿');
    await script(b!).click(); await script(c!).click();
    if (action === '补字撤销') { await input.press('End'); await page.keyboard.insertText('补字'); }
    if (action === 'Esc 放弃') await input.press('Escape');
    expect(writes).toBe(0);
    grant.release();
    if (action === '最后目标') {
      await expect(page.locator(`[row-id="${c}"] textarea`)).toBeFocused();
      expect((await project.status()).snapshot.segments[0]!.text).toBe('A 草稿');
      expect(writes).toBe(1);
    } else {
      await grant.answered;
      await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
      if (action === '补字撤销') { await expect(input).toHaveValue('A 草稿补字'); await expect(input).toBeFocused(); }
      else { await expect(input).toHaveCount(0); await expect.poll(async () => (await project.status()).modification).toBeNull(); }
      expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
      expect(writes).toBe(0);
    }
  } finally { grant.release(); }
});

for (const confirm of [true, false]) test(`选词时申请被拒仍可${confirm ? '确认' : '取消'}候选`, async ({ page, project }) => {
  const [a] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    await expect(input).toBeFocused();
    await cdp.send('Input.imeSetComposition', { text: 'shou', selectionStart: 4, selectionEnd: 4 });
    await expect(input).toHaveValue('Ashou');
    await expect(page.locator('footer')).toContainText('正在输入法选词');
    await expect(page.locator('header').getByRole('status')).toBeEmpty();
    for (const key of ['Enter', 'Escape']) await input.dispatchEvent('keydown', { key, bubbles: true });
    await expect(input).toBeFocused();
    const busy = await beginEdit(project.url);
    try {
      grant.release();
      await expect(page.getByRole('alert').filter({ hasText: '用户正在编辑' })).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toBeEditable();
      if (confirm) {
        await cdp.send('Input.insertText', { text: '首' });
        await expect(input).toHaveValue('A首');
      } else {
        await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
        await expect(input).toHaveCount(0);
        await expect(page.locator('footer')).toContainText('用户正在编辑');
      }
    } finally { await busy.close(); }
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
    if (confirm) {
      await input.press('Alt+Enter');
      await expect.poll(async () => (await project.status()).snapshot.segments[0]!.text).toBe('A首');
    }
  } finally { grant.release(); await cdp.detach(); }
});

for (const surface of ['原句', '查找'] as const) test(`原句保存后目标已删除，保留${surface}焦点`, async ({ page, project }) => {
  const [a, b, c] = await project.seed(['A', 'B', 'C']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click(); await grant.received;
    await input.fill('已保存 A');
    await page.locator(`[row-id="${b}"] [data-segment-script]`).click();
    const expected = (await project.status()).snapshot.segments.find(segment => segment.id === b)!;
    await project.modify({ changes: [{ kind: 'delete', expected }] });
    const search = page.getByLabel('查找文案', { exact: true });
    if (surface === '查找') {
      await page.getByRole('button', { name: '查找', exact: true }).click();
      await search.fill('C');
    }
    grant.release();
    await expect(page.getByText('文案已保存，目标片段已删除', { exact: true })).toBeVisible();
    await expect(surface === '查找' ? search : input).toBeFocused();
    await expect(page.locator(`[row-id="${c}"] [data-segment-script]`)).toBeVisible();
    expect((await project.status()).snapshot.segments.map(segment => segment.text)).toEqual(['已保存 A', 'C']);
  } finally { grant.release(); }
});

for (const blocker of ['占用', '任务锁', '断线'] as const) test(`已知${blocker}时禁用文案编辑入口`, async ({ page, project }) => {
  const [a] = await project.seed(['A']);
  const session = blocker === '占用' ? await beginEdit(project.url) : undefined;
  try {
    await page.goto(project.url);
    const cell = page.locator(`[row-id="${a}"] [col-id="text"]`);
    const script = cell.locator('[data-segment-script]');
    if (blocker === '任务锁') {
      await page.route('**/api/status', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), taskLocked: true } });
      });
      await expect(script).toHaveAttribute('title', /制作任务进行中，暂不能新增或修改片段/);
    } else if (blocker === '断线') {
      await expect(script).not.toHaveAttribute('aria-disabled');
      await page.route('**/api/status', route => route.abort());
      await expect(script).toHaveAttribute('title', /服务连接已断开/);
    } else await expect(script).toHaveAttribute('title', /其他面板正在编辑项目/);
    await expect(script).toHaveAttribute('aria-disabled', 'true');
    await script.click({ force: true });
    await cell.press('Enter'); await cell.press('F2');
    await expect(page.getByLabel('文案全文', { exact: true })).toHaveCount(0);
  } finally { await session?.close(); }
});

for (const change of ['改文案', '删除', '只换行号'] as const) test(`授权时核对片段身份和基线：${change}`, async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await grant.received;
    await input.fill('保留的草稿');
    const expected = (await project.status()).snapshot.segments[0]!;
    if (change === '改文案') await project.modify({ changes: [{ kind: 'edit', expected, text: '并发新原文' }] });
    if (change === '删除') await project.modify({ changes: [{ kind: 'delete', expected }] });
    if (change === '只换行号') await project.modify({ changes: [{ kind: 'reorder', expectedIds: [a!, b!], ids: [b!, a!] }] });
    await input.press('Alt+Enter');
    grant.release();
    if (change === '只换行号') {
      await expect.poll(async () => (await project.status()).snapshot.segments.map(item => item.text)).toEqual(['B', '保留的草稿']);
      await expect(page.locator(`[row-id="${a}"] textarea`)).toHaveValue('保留的草稿');
    } else if (change === '删除') {
      await expect(page.locator('footer')).toContainText('口播片段已删除');
      await expect(input).toHaveCount(0);
      await page.getByRole('button', { name: '回到草稿' }).click();
      await expect(page.getByLabel('已删除片段的文案草稿')).toHaveValue('保留的草稿');
      await page.getByRole('button', { name: '放弃草稿' }).click();
      expect((await project.status()).snapshot.segments.map(item => item.text)).toEqual(['B']);
    } else {
      await expect(page.locator('footer')).toContainText('文案已被其他操作修改');
      await expect(input).toHaveValue('保留的草稿');
      await expect(input).not.toBeEditable();
      await input.press('Alt+Enter');
      expect((await project.status()).snapshot.segments[0]!.text).toBe('并发新原文');
    }
  } finally { grant.release(); }
});

test('等待中收到绑定失效，只允许复制或放弃草稿', async ({ page, project }) => {
  const [a] = await project.seed(['A']);
  let deny!: () => void;
  let request!: () => void;
  const denial = new Promise<void>(resolve => { deny = resolve; });
  const requested = new Promise<void>(resolve => { request = resolve; });
  await page.route('**/api/edit-session', async route => {
    request();
    await denial;
    await route.fulfill({ status: 409, json: { error: '当前工作空间已改变或无法核对，请关闭重开 ClapGrid。' } });
  });
  const input = page.getByLabel('文案全文', { exact: true });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
    await requested;
    await input.fill('保留的草稿');
    await input.press('Alt+Enter');
    deny();
    await expect(page.locator('footer')).toContainText('当前工作空间已改变');
    await expect(input).toHaveValue('保留的草稿');
    await expect(input).not.toBeEditable();
    await input.press('Alt+Enter');
    expect((await project.status()).snapshot.segments[0]!.text).toBe('A');
    await input.press('Escape');
    await expect(input).toHaveCount(0);
  } finally { deny(); }
});

for (const changed of [false, true]) test(`断线后保留草稿，人工重试${changed ? '拒绝已变化基线' : '才写入'}`, async ({ page, project }) => {
  const [a] = await project.seed(['A']);
  const input = page.getByLabel('文案全文', { exact: true });
  await page.goto(project.url);
  await page.locator(`[row-id="${a}"] [data-segment-script]`).click();
  await input.fill('断线草稿');
  await expect.poll(async () => (await project.status()).modification?.owner).toBe('user');
  await project.restart(async () => {
    await expect(page.locator('footer')).toContainText('编辑连接已断开');
    await expect(input).toBeEditable();
    await input.fill('断线期间继续修改');
  });
  if (changed) {
    const expected = (await project.status()).snapshot.segments[0]!;
    await project.modify({ changes: [{ kind: 'edit', expected, text: '项目恢复后的新文案' }] });
  }
  expect((await project.status()).snapshot.segments[0]!.text).toBe(changed ? '项目恢复后的新文案' : 'A');
  await input.press('Alt+Enter');
  if (changed) {
    await expect(page.locator('footer')).toContainText('文案已被其他操作修改');
    await expect(input).not.toBeEditable();
    await expect(input).toHaveValue('断线期间继续修改');
  } else await expect.poll(async () => (await project.status()).snapshot.segments[0]!.text).toBe('断线期间继续修改');
});

for (const save of [false, true]) test(`等待时勾选、菜单和虚拟滚动${save ? '保留已经要求的保存' : '保留焦点和未保存草稿'}`, async ({ page, project }) => {
  const ids = await project.seed(Array.from({ length: 45 }, (_, i) => `第 ${i + 1} 句`));
  const [a, b] = ids;
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  const viewport = page.locator('.ag-grid-viewport');
  let writes = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/segments/edit') writes++; });
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click(); await grant.received;
    await input.fill('A 草稿');
    const checkbox = page.locator(`[row-id="${b}"] input[type="checkbox"]`);
    await checkbox.check();
    await page.locator(`[row-id="${b}"] [col-id="order"]`).click({ button: 'right' });
    const remove = page.getByRole('menuitem', { name: '删除本片段', exact: true });
    await expect(remove).toBeDisabled();
    await expect(remove).toHaveAttribute('aria-description', '正在取得修改权');
    await expect(page.getByRole('button', { name: '拖动片段 2', exact: true })).toBeDisabled();
    await page.clock.install(); await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.keyboard.press('Escape');
    await input.focus();
    await page.clock.runFor(100);
    await page.clock.resume();
    await expect(input).toBeFocused();
    if (save) await input.press('Control+Enter');
    await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(page.locator(`[row-id="${ids.at(-1)}"] [data-segment-script]`)).toBeInViewport();
    const before = await viewport.evaluate(element => element.scrollTop);
    await expect(input).toBeFocused();
    expect(writes).toBe(0);
    grant.release();
    await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
    if (save) {
      await expect(input).toHaveCount(0);
      expect(writes).toBe(1);
    } else {
      await expect(input).toHaveValue('A 草稿');
      await expect(input).toBeFocused();
      expect(writes).toBe(0);
    }
    expect(await viewport.evaluate(element => element.scrollTop)).toBe(before);
    const segments = (await project.status()).snapshot.segments;
    expect(segments.map(segment => segment.id)).toEqual(ids);
    expect(segments[0]!.text).toBe(save ? 'A 草稿' : '第 1 句');
  } finally { grant.release(); }
});

for (const deleted of [false, true]) test(`选词时${deleted ? '发现片段删除' : '旧授权迟到并取得新目标修改权'}，候选留在原输入框`, async ({ page, project }) => {
  const [a, b] = await project.seed(['A', 'B']);
  const grant = await holdRequest(page, '/api/edit-session');
  const input = page.getByLabel('文案全文', { exact: true });
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(project.url);
    await page.locator(`[row-id="${a}"] [data-segment-script]`).click(); await grant.received;
    if (!deleted) await page.locator(`[row-id="${b}"] [data-segment-script]`).click();
    await expect(page.locator(`[row-id="${deleted ? a : b}"] textarea`)).toBeFocused();
    await cdp.send('Input.imeSetComposition', { text: 'shou', selectionStart: 4, selectionEnd: 4 });
    await expect(input).toHaveValue(deleted ? 'Ashou' : 'Bshou');
    if (deleted) {
      const expected = (await project.status()).snapshot.segments[0]!;
      await project.modify({ changes: [{ kind: 'delete', expected }] });
    }
    grant.release();
    await expect(page.getByText('正在取得修改权', { exact: true })).toHaveCount(0);
    const handle = page.locator(`[row-id="${b}"]`).getByRole('button', { name: /^拖动片段/ });
    await expect(handle).toHaveAttribute('aria-label', deleted ? '拖动片段 1' : '拖动片段 2');
    await expect(handle).toBeDisabled();
    await expect(input).toBeFocused();
    await cdp.send('Input.insertText', { text: '首' });
    if (deleted) {
      await expect(input).toHaveCount(0);
      await page.getByRole('button', { name: '回到草稿' }).click();
      await expect(page.getByLabel('已删除片段的文案草稿')).toHaveValue('A首');
    } else {
      await expect(input).toHaveValue('B首');
      expect((await project.status()).snapshot.segments.map(segment => segment.text)).toEqual(['A', 'B']);
      await input.press('Alt+Enter');
      await expect.poll(async () => (await project.status()).snapshot.segments.map(segment => segment.text)).toEqual(['A', 'B首']);
    }
  } finally { grant.release(); await cdp.detach(); }
});
