import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { test, expect, editText, waitForProbe } from './helpers/bound-project.js';
import { bindWorkspace } from '../src/workspace-service.js';
import { panelClient, beginEdit, connectTable, modifyBatch, querySpeech, queryStatus } from '../src/shared/client.js';
import { defaultVoice, type Segment, type SegmentQueryResult, type SpeechBatchResult } from '../src/shared/contracts.js';
import { holdRequest, holdResponse } from './helpers/response-gate.js';

test('临时断线后原页自动重连，保留草稿但不恢复已清空的勾选', async ({ page, boundProject, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '已保存' }] });
  const id = (await queryStatus(url)).snapshot.segments[0]!.id;
  await page.goto(url);
  const table = page.locator('main');
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  const synced = page.waitForResponse(r => r.url().endsWith('/api/table-selection'));
  await page.locator(`[row-id="${id}"] input[type="checkbox"]`).click();
  const { tableId } = (await synced).request().postDataJSON();
  await page.locator(`[row-id="${id}"] [col-id="text"]`).press('F2');
  const editor = page.getByLabel('文案全文', { exact: true });
  await editor.fill('尚未保存');
  await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
  const pending = await holdResponse(page, '/api/status');
  const saves: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/segments/edit')) saves.push(request.method());
  });
  await page.route('**/api/status', route => route.fulfill({ status: 503, json: { error: '临时不可用' } }), { times: 1 });
  try {
    const reconnected = page.waitForResponse(r => r.url().includes('/api/table-session?'));
    const released = await fetch(`${url}/api/table-session/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tableId }) });
    expect(released.ok).toBe(true);
    await expect(table).not.toHaveAttribute('data-clapgrid-table', 'rows');
    expect((await reconnected).ok()).toBe(true);
    await expect(table).toHaveAttribute('data-clapgrid-table', 'error');
    await expect.poll(() => pending.calls).toBe(1);
    await expect(table).toHaveAttribute('data-clapgrid-table', 'error');
    await editor.press('Alt+Enter');
  } finally { pending.release(); }
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  expect(saves).toEqual([]);
  await expect(page.locator('.ag-row[aria-selected="true"]')).toHaveCount(0);
  const result = await callTool('clapgrid_set_voice', { ...defaultVoice, speechRate: 20 });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('请在原面板完成编辑');
  await expect(editor).toHaveValue('尚未保存');
  expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe('已保存');
  await editor.press('Alt+Enter');
  await expect.poll(async () => (await queryStatus(url)).snapshot.segments[0]?.text).toBe('尚未保存');
  expect(saves).toEqual(['POST']);
});

test('已绑定表格仅在勾选连通且有可见行时就绪，失效页保留草稿', async ({ page, boundProject }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: Array.from({ length: 30 }, (_, i) => ({ kind: 'add' as const, text: `口播 ${i}` })) });
  const { instanceId, snapshot } = await queryStatus(url);
  const table = page.locator('main');
  const held = await holdRequest(page, '/api/table-session?*');
  try {
    await page.goto(url);
    await held.received;
    await expect(page.getByText('口播 0', { exact: true })).toBeInViewport();
    await expect(table).toHaveAttribute('data-clapgrid-table', 'connecting');
  } finally { held.release(); }
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  await expect(table).toHaveAttribute('data-project-id', snapshot.project.id);
  await expect(table).toHaveAttribute('data-instance-id', instanceId);
  await expect(table).toHaveAttribute('data-draft', 'false');
  const viewport = page.locator('.ag-grid-viewport');
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.getByText('口播 29', { exact: true })).toBeInViewport();
  await expect(page.getByText('口播 0', { exact: true })).not.toBeInViewport();
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  await viewport.evaluate(element => { element.style.display = 'none'; });
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rendering');
  await viewport.evaluate(element => { element.style.display = ''; });
  await expect(table).toHaveAttribute('data-clapgrid-table', 'rows');
  const editor = await editText(page, snapshot.segments.at(-1)!.id);
  await editor.fill('保留这份草稿');
  await expect(table).toHaveAttribute('data-draft', 'true');
  await boundProject.invalidateBinding();
  await expect(queryStatus(url)).rejects.toThrow(/关闭重开/);
  await expect(table).toHaveAttribute('data-clapgrid-table', 'error');
  await expect(editor).toHaveValue('保留这份草稿');
  await expect(editor).not.toBeEditable();
  await expect(table).toHaveAttribute('data-draft', 'true');
  await expect(page.getByRole('button', { name: '保存并退出' })).toHaveCount(0);
});

test('同一聊天提交九段配音时交接面板草稿并使用最后输入', async ({ page, context, boundProject, speechControl, callTool }) => {
  const { url } = boundProject;
  const texts = Array.from({ length: 9 }, (_, index) => `第 ${index + 1} 段口播`);
  await modifyBatch(url, { changes: texts.map(text => ({ kind: 'add', text })) });
  const ids = (await queryStatus(url)).snapshot.segments.map(segment => segment.id);
  await page.goto(url);
  const editor = await editText(page, ids[0]!);
  const latest = '第 1 段口播，加上最后补写的字';
  await editor.fill(latest);
  await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
  const chat = await context.newPage();
  await chat.setContent('<input aria-label="聊天输入">');
  await chat.bringToFront();
  const chatInput = chat.getByLabel('聊天输入');
  await chatInput.focus();
  await expect(chatInput).toBeFocused();
  // 无头 Chrome 131 切换页签后仍报告面板有焦点。模拟宿主失焦并保留真实的活动元素。
  await page.evaluate(() => { Object.defineProperty(document, 'hasFocus', { value: () => false }); });
  expect(await editor.evaluate(element => document.activeElement === element)).toBe(true);
  const args = { requestId: randomUUID(), mode: 'generate', scope: { kind: 'ids', ids } };
  const submit = () => callTool('clapgrid_submit_speech_batch', args);
  const result = await submit();
  expect(result.structuredContent).toMatchObject({ summary: { accepted: 9, rejected: 0 } });
  await expect(editor).toHaveCount(0);
  await expect.poll(() => speechControl.requests.map(request => request.text)).toEqual([latest, ...texts.slice(1)]);
  expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe(latest);
  await expect(chatInput).toBeFocused();
  expect((await submit()).structuredContent).toMatchObject({ id: (result.structuredContent as SpeechBatchResult).id, summary: { existing: 9 } });
  expect(speechControl.requests).toHaveLength(9);
});

test('选词期间等待并保留补写，选中范围固定，已有配音跳过', async ({ page, boundProject, speechControl, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: ['第一句', '已有配音', '未勾选'].map(text => ({ kind: 'add', text })) });
  const [a, b, c] = (await queryStatus(url)).snapshot.segments;
  await panelClient(url).submitSpeech({ requestId: randomUUID(), segmentId: b!.id });
  await expect.poll(async () => (await querySpeech(url)).locked).toBe(false);
  await page.goto(url);
  for (const segment of [a!, b!]) await page.locator(`[row-id="${segment.id}"] input[type="checkbox"]`).click();
  const selected = { kind: 'selected' };
  await expect.poll(async () => ((await callTool('clapgrid_query_segments', { scope: selected })).structuredContent as SegmentQueryResult).segments.map(segment => segment.id))
    .toEqual([a!.id, b!.id]);
  const editor = await editText(page, a!.id);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'shou', selectionStart: 4, selectionEnd: 4 });
  await expect(editor).toHaveValue('第一句shou');
  const probe = waitForProbe(page);
  const batch = callTool('clapgrid_submit_speech_batch', { requestId: randomUUID(), mode: 'generate', scope: selected });
  await probe;
  await expect(editor).toBeFocused();
  expect(speechControl.requests.map(request => request.text)).toEqual(['已有配音']);
  expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe('第一句');

  await cdp.send('Input.insertText', { text: '首' });
  await editor.press('End');
  await editor.pressSequentially('字');
  await expect(editor).toHaveValue('第一句首字');
  const before = await callTool('clapgrid_query_segments', { scope: { kind: 'ids', ids: [a!.id] } });
  expect(before.structuredContent).toMatchObject({ segments: [{ text: '第一句' }] });
  await expect(editor).toBeFocused();
  expect(speechControl.requests).toHaveLength(1);
  await page.locator(`[row-id="${c!.id}"] input[type="checkbox"]`).click();
  const result = await batch;
  expect(result.structuredContent).toMatchObject({ summary: { accepted: 1, skipped: 1 }, results: [
    { segmentId: a!.id, outcome: 'accepted' }, { segmentId: b!.id, outcome: 'skipped', message: '片段已有有效配音' },
  ] });
  await expect.poll(() => speechControl.requests.map(request => request.text)).toEqual(['已有配音', '第一句首字']);
  await expect(page.getByLabel('勾选范围')).toHaveText('已勾选 3 条');
  await expect(editor).toHaveCount(0);
});

test('多个草稿拒绝交接，旧回执和失效绑定不能启动项目操作', async ({ page, context, boundProject, speechControl, callTool }) => {
  const { url, directory, otherThreadId, invalidateBinding } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const id = (await queryStatus(url)).snapshot.segments[0]!.id;
  const otherPanel = await context.newPage();
  const first = await holdRequest(page, '/api/edit-session?*');
  const second = await holdRequest(otherPanel, '/api/edit-session?*');
  try {
    await page.goto(url);
    await (await editText(page, id)).fill('第一份本地草稿');
    await first.received;
    await otherPanel.goto(url);
    await (await editText(otherPanel, id)).fill('第二份本地草稿');
    await second.received;
    const ambiguous = await callTool('clapgrid_set_voice', { ...defaultVoice, speechRate: 20 });
    expect(ambiguous.isError).toBe(true);
    expect(JSON.stringify(ambiguous.content)).toContain('多个面板保留文案草稿');
    expect((await queryStatus(url)).modification).toBeNull();
    await otherPanel.getByLabel('文案全文', { exact: true }).press('Escape');
    second.release();
    await second.answered;
    await otherPanel.close();
    first.release();
    await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
    await page.bringToFront();
    const editor = page.getByLabel('文案全文', { exact: true });
    await editor.focus();
    const probe = waitForProbe(page);
    const pending = callTool('clapgrid_submit_speech', { requestId: randomUUID(), segmentId: id });
    const receipt = (await probe).request().postDataJSON();
    const competing = await callTool('clapgrid_set_voice', { ...defaultVoice, speechRate: 40 });
    expect(competing.isError).toBe(true);
    expect(JSON.stringify(competing.content)).toContain('另一条项目操作');
    const anotherChat = await bindWorkspace(dirname(directory), otherThreadId);
    const reply = (base: string) => fetch(`${base}/api/table-handoff`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(receipt),
    }).then(response => response.json());
    expect(await reply(anotherChat)).toEqual({ accepted: false });
    expect(await reply(url)).toEqual({ accepted: false });
    await invalidateBinding();
    await expect(queryStatus(url)).rejects.toThrow(/关闭重开/);
    expect((await pending).isError).toBe(true);
    await expect(editor).toHaveValue('第一份本地草稿');
    expect((await queryStatus(anotherChat)).snapshot.segments[0]?.text).toBe('原文');
    expect((await querySpeech(anotherChat)).voice.speechRate).toBe(0);
    expect(speechControl.requests).toEqual([]);
  } finally { first.release(); second.release(); }
});

test('改稿准备读到最新草稿，过时改稿逐项拒绝，另一行仍可修改', async ({ page, boundProject, callTool, context }) => {
  const { url, otherThreadId } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '本句原稿' }, { kind: 'add', text: '另一句' }] });
  const [a, b] = (await queryStatus(url)).snapshot.segments;
  const scope = { kind: 'ids', ids: [a!.id] };
  const modify = (expected: Segment, text: string, threadId?: string) => callTool('clapgrid_modify', { changes: [{ kind: 'edit', expected, text }] }, { threadId });
  const otherPanel = await context.newPage();
  await otherPanel.goto(url);
  await page.goto(url);
  const editor = await editText(page, a!.id);
  const editAfterHandoff = async (text: string) => {
    // 等面板主动发起新的查询，避免点中即将应用迟到修改锁的文案单元格。
    const refresh = await page.waitForRequest(request => request.url() === `${url}/api/status`);
    const response = await refresh.response();
    expect((await response?.json())?.modification).toBeNull();
    await (await editText(page, a!.id)).fill(text);
  };
  await editor.fill('改稿前的用户补充');
  await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
  expect((await modify(b!, '来自另一聊天', otherThreadId)).isError).toBe(true);
  await expect(editor).toHaveValue('改稿前的用户补充');
  const destination = page.getByRole('button', { name: '任务详情', exact: true });
  await destination.focus();
  const prepared = await callTool('clapgrid_prepare_edit', { scope });
  expect(prepared.structuredContent).toMatchObject({ segments: [{ id: a!.id, text: '改稿前的用户补充' }] });
  const latest = (prepared.structuredContent as SegmentQueryResult).segments[0]!;
  expect((await queryStatus(url)).modification).toBeNull();
  await expect(destination).toBeFocused();

  await editAfterHandoff('准备后补入的新事实');
  await destination.focus();
  expect((await modify(latest, '基于旧内容的改稿')).structuredContent).toMatchObject({
    summary: { applied: 0, changed: 1 },
    results: [{ outcome: 'changed', current: { id: a!.id, text: '准备后补入的新事实' } }],
  });
  await editAfterHandoff('继续编辑同一句');
  await destination.focus();
  expect((await modify(b!, '只改另一句')).structuredContent).toMatchObject({ summary: { applied: 1 } });
  expect((await queryStatus(url)).snapshot.segments.map(segment => segment.text)).toEqual(['继续编辑同一句', '只改另一句']);

  const phrase = { kind: 'query', textContains: '另一句' };
  const expected = (await callTool('clapgrid_query_segments', { scope: phrase })).structuredContent as SegmentQueryResult;
  await editAfterHandoff('手动补入另一句');
  await destination.focus();
  const changedSelection = await callTool('clapgrid_process_segments', { scope: phrase, expected: expected.segments, action: { kind: 'edit', text: '批量改稿' } });
  expect(changedSelection.isError).toBe(true);
  expect(JSON.stringify(changedSelection.content)).toContain('目标集合已变化');
  expect((await queryStatus(url)).snapshot.segments.map(segment => segment.text)).toEqual(['手动补入另一句', '只改另一句']);

  await editAfterHandoff('刚写进的关键词');
  await destination.focus();
  const preparedByQuery = await callTool('clapgrid_prepare_edit', { scope: { kind: 'query', textContains: '关键词' } });
  expect(preparedByQuery.structuredContent).toMatchObject({ segments: [{ id: a!.id, text: '刚写进的关键词' }] });

  const legacy = await connectTable(url);
  const legacyEdit = await beginEdit(url);
  try {
    const rejected = await callTool('clapgrid_set_voice', { ...defaultVoice, speechRate: 20 });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toContain('不支持文案交接');
  } finally { await legacyEdit.close(); await legacy.close(); }
});

test('处理申请、仅保存和手动释放，原文与改回原文都不写入', async ({ page, boundProject, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const id = (await queryStatus(url)).snapshot.segments[0]!.id;
  await page.goto(url);
  let writes = 0;
  page.on('request', request => { if (request.url().endsWith('/api/segments/edit')) writes++; });
  const destination = page.getByRole('button', { name: '任务详情', exact: true });
  const setRate = (speechRate: number) => callTool('clapgrid_set_voice', { ...defaultVoice, speechRate });
  const grant = await holdRequest(page, '/api/edit-session?*');
  try {
    const editor = await editText(page, id);
    await grant.received;
    await editor.fill('申请期间的新字');
    await destination.focus();
    const probe = waitForProbe(page);
    const save = setRate(10);
    await probe;
    expect((await queryStatus(url)).modification).toBeNull();
    expect((await querySpeech(url)).voice.speechRate).toBe(0);
    grant.release();
    expect((await save).isError).not.toBe(true);
    await expect(editor).toHaveCount(0);
    expect(writes).toBe(1);
  } finally { grant.release(); }

  for (const revert of [false, true]) {
    const editor = await editText(page, id);
    if (revert) { await editor.fill('临时改字'); await editor.fill('申请期间的新字'); }
    await destination.focus();
    expect((await setRate(revert ? 12 : 11)).isError).not.toBe(true);
    await expect(editor).toHaveCount(0);
    expect(writes).toBe(1);
  }

  const saving = await holdResponse(page, '/api/segments/edit');
  try {
    const editor = await editText(page, id);
    await editor.fill('仅保存后保留编辑');
    await editor.press('Alt+Enter');
    await saving.received;
    await destination.focus();
    const probe = waitForProbe(page);
    const next = setRate(13);
    await probe;
    expect((await querySpeech(url)).voice.speechRate).toBe(12);
    saving.release();
    expect((await next).isError).not.toBe(true);
    await expect(editor).toHaveCount(0);
    expect(writes).toBe(2);
  } finally { saving.release(); }

  const releasing = await holdResponse(page, '/api/edit-session/release');
  try {
    const editor = await editText(page, id);
    await editor.fill('手动保存并退出');
    await editor.press('Enter');
    await releasing.received;
    const next = setRate(14);
    await expect(editor).toHaveCount(0);
    releasing.release();
    expect((await next).isError).not.toBe(true);
    expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe('手动保存并退出');
    expect((await queryStatus(url)).modification).toBeNull();
    expect(writes).toBe(3);
  } finally { releasing.release(); }

  await modifyBatch(url, { changes: [{ kind: 'add', text: '新行原稿' }] });
  const otherId = (await queryStatus(url)).snapshot.segments[1]!.id;
  const handoffRelease = await holdResponse(page, '/api/edit-session/release');
  const otherGrant = await holdRequest(page, '/api/edit-session?*', 2);
  try {
    await (await editText(page, id)).fill('交接保存当前行');
    await destination.focus();
    const next = setRate(15);
    await handoffRelease.received;
    const otherEditor = await editText(page, otherId);
    await otherEditor.fill('归还旧修改权时仍可起草');
    handoffRelease.release();
    await otherGrant.received;
    expect((await next).isError).toBe(true);
    await expect(otherEditor).toHaveValue('归还旧修改权时仍可起草');
    expect((await querySpeech(url)).voice.speechRate).toBe(14);
    otherGrant.release();
    await otherGrant.answered;
    await destination.focus();
    const inspected = await callTool('clapgrid_check_page', { segmentId: otherId });
    expect(inspected.isError).toBe(true);
    expect(JSON.stringify(inspected.content)).toContain('画面编排缺失或待更新');
    expect((await queryStatus(url)).snapshot.segments[1]?.text).toBe('归还旧修改权时仍可起草');
  } finally { handoffRelease.release(); otherGrant.release(); }
});
