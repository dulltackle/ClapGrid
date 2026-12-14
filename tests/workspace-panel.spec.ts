import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Page } from '@playwright/test';
import { test as base, expect } from './helpers/media-project.js';
import { startService } from '../src/service/server.js';
import { bindWorkspace } from '../src/workspace-service.js';
import { codexClient, panelClient, beginEdit, connectTable, modifyBatch, queryExports, querySpeech, queryStatus, queryVisualContext, queryVisualPreviews } from '../src/shared/client.js';
import { createBusinessMcp } from '../src/mcp/server.js';
import { defaultVoice, type Segment, type SegmentQueryResult, type SpeechBatchResult } from '../src/shared/contracts.js';
import { holdRequest, holdResponse } from './helpers/response-gate.js';
import { selectTestStyle } from './helpers/project-style.js';

type BoundProject = { url: string; directory: string; threadId: string; otherThreadId: string; invalidateBinding: () => Promise<void> };
type CallTool = (name: string, args?: Record<string, unknown>, options?: { threadId?: string; signal?: AbortSignal }) => ReturnType<Client['callTool']>;

// 复用面板构建、真实媒体输入和受控配音供应商。
const test = base.extend<{ boundProject: BoundProject; callTool: CallTool }>({
  boundProject: async ({ panelDirectory, speechControl }, use) => {
    const workspace = await mkdtemp(join(tmpdir(), 'clapgrid-bound-panel-'));
    const directory = join(workspace, 'clapgrid');
    const threadId = randomUUID();
    const otherThreadId = randomUUID();
    const host = join(workspace, 'host.cjs');
    const invalidated = join(workspace, 'binding-invalidated');
    const previousHost = process.env.CLAPGRID_CODEX_BIN;
    let service: Awaited<ReturnType<typeof startService>> | undefined;
    try {
      // 只控制宿主工作空间查询；服务发现、绑定签发、HTTP、SQLite 和浏览器均真实运行。
      await writeFile(host, `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    console.log(JSON.stringify({ id: request.id, result: {} }));
  } else if (request.method === 'thread/read') {
    const invalid = request.params.threadId === ${JSON.stringify(threadId)} && require('node:fs').existsSync(${JSON.stringify(invalidated)});
    const result = !invalid && ${JSON.stringify([threadId, otherThreadId])}.includes(request.params.threadId)
      ? { thread: { id: request.params.threadId, cwd: ${JSON.stringify(workspace)} } }
      : null;
    console.log(JSON.stringify({ id: request.id, result }));
  }
});
`, { mode: 0o700 });
      process.env.CLAPGRID_CODEX_BIN = host;
      service = await startService({ projectDirectory: directory, workspaceDirectory: workspace, panelDirectory, port: 0, speechRuntime: speechControl.runtime });
      const url = await bindWorkspace(workspace, threadId);
      // 防止 fixture 退回无需绑定的服务，从而掩盖浏览器请求丢失绑定前缀。
      expect(new URL(url).pathname).toMatch(/^\/binding\/[^/]+$/);
      expect((await fetch(`${service.url}/api/status`)).status).toBe(409);
      expect((await queryStatus(url)).snapshot.project.directory).toBe(directory);
      await use({ url, directory, threadId, otherThreadId, invalidateBinding: () => writeFile(invalidated, '') });
    } finally {
      try {
        await service?.close();
        await rm(workspace, { recursive: true, force: true });
      } finally {
        if (previousHost === undefined) delete process.env.CLAPGRID_CODEX_BIN;
        else process.env.CLAPGRID_CODEX_BIN = previousHost;
      }
    }
  },
  callTool: async ({ boundProject }, use) => {
    const mcp = createBusinessMcp();
    const client = new Client({ name: '同一聊天交接', version: '1' });
    const [outgoing, incoming] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(incoming);
      await client.connect(outgoing);
      await use((name, args = {}, options) => client.callTool({
        name, arguments: args, _meta: { threadId: options?.threadId ?? boundProject.threadId },
      }, undefined, { signal: options?.signal }));
    } finally {
      await client.close();
      await mcp.close();
    }
  },
});

async function editText(page: Page, id: string) {
  await page.locator(`[row-id="${id}"] [data-segment-script]:not([aria-disabled="true"])`).click();
  const editor = page.getByLabel('文案全文', { exact: true });
  await expect(editor).toBeFocused();
  return editor;
}

function waitForProbe(page: Page) {
  return page.waitForResponse(response => response.url().endsWith('/api/table-handoff')
    && response.request().postDataJSON()?.result?.kind === 'probe' && response.ok());
}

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

test('失败保留草稿可恢复，等待超时或取消后不会启动配音', async ({ page, context, boundProject, speechControl, callTool }, testInfo) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const id = (await queryStatus(url)).snapshot.segments[0]!.id;
  const request = (signal?: AbortSignal) => callTool('clapgrid_submit_speech', { requestId: randomUUID(), segmentId: id }, { signal });
  await page.goto(url);
  const editor = await editText(page, id);
  await editor.fill('可恢复的草稿');
  const destination = page.getByRole('button', { name: '任务详情', exact: true });
  await page.route('**/api/segments/edit', route => route.fulfill({ status: 500, json: { error: '本例暂时无法保存' } }));
  await destination.focus();
  const failed = await request();
  expect(failed.isError).toBe(true);
  expect(JSON.stringify(failed.content)).toContain('片段 1');
  await expect(page.getByRole('alert').filter({ hasText: '本例暂时无法保存' })).toBeVisible();
  await expect(editor).toHaveValue('可恢复的草稿');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin });
  await page.getByRole('button', { name: '复制草稿', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('可恢复的草稿');
  await testInfo.attach('保存失败后的草稿恢复', { body: await page.screenshot(), contentType: 'image/png' });
  await page.unroute('**/api/segments/edit');
  await page.getByRole('button', { name: '保存并退出', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await queryStatus(url)).snapshot.segments[0]?.text).toBe('可恢复的草稿');

  await (await editText(page, id)).fill('超时后仍保留');
  const timedOut = await request();
  expect(timedOut.isError).toBe(true);
  expect(JSON.stringify(timedOut.content)).toContain('超时');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('超时后仍保留');
  const abort = new AbortController();
  const probe = waitForProbe(page);
  const cancelled = request(abort.signal);
  const rejected = expect(cancelled).rejects.toThrow();
  await probe;
  abort.abort();
  await rejected;
  await destination.focus();
  await expect(editor).toHaveValue('超时后仍保留');
  await page.getByRole('button', { name: '放弃草稿', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe('可恢复的草稿');
  expect((await querySpeech(url)).tasks).toEqual([]);
  expect(speechControl.requests).toEqual([]);
});

test('可取消的面板请求保留草稿，无信号的 Codex 声音设置和配音可等待超过 5 秒', async ({ page, boundProject, speechControl, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const segmentId = (await queryStatus(url)).snapshot.segments[0]!.id;
  await page.goto(url);
  const client = codexClient(url);
  const input = { requestId: randomUUID(), segmentId };
  const voice = { ...defaultVoice, speechRate: 8 };
  for (const [text, submit] of [
    ['换声音前', () => client.setVoice(voice)],
    ['配音前', () => client.submitSpeech(input)],
  ] as const) {
    const editor = await editText(page, segmentId);
    await editor.fill(text);
    await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
    const probe = waitForProbe(page);
    const result = expect(submit()).resolves.toBeDefined();
    await probe;
    await page.waitForTimeout(5100);
    await editor.press('End');
    await editor.pressSequentially('补字');
    await page.getByRole('button', { name: '任务详情', exact: true }).focus();
    await result;
    await expect(editor).toHaveCount(0);
    expect((await queryStatus(url)).snapshot.segments[0]?.text).toBe(text + '补字');
  }
  await expect.poll(async () => (await querySpeech(url)).locked).toBe(false);
  expect(speechControl.requests).toMatchObject([{ text: '配音前补字' }]);
  expect((await querySpeech(url)).tasks[0]?.input.voice).toEqual(voice);
  const editor = await editText(page, segmentId);
  await editor.fill('继续编辑');
  await page.getByRole('button', { name: '任务详情', exact: true }).focus();
  await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
  await expect(panelClient(url).setVoice(defaultVoice, new AbortController().signal)).rejects.toThrow();
  expect((await callTool('clapgrid_submit_speech', input)).structuredContent).toMatchObject({ requestId: input.requestId });
  await expect(editor).toHaveValue('继续编辑');
  expect((await queryStatus(url)).modification?.owner).toBe('user');
  expect(speechControl.requests).toHaveLength(1);
});

test('页面抽帧和片段合成预览先交接，再分别检查编排和受理任务', async ({ page, boundProject, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const segmentId = (await queryStatus(url)).snapshot.segments[0]!.id;
  await page.goto(url);
  for (const [tool, text, args] of [
    ['clapgrid_page_frames', '抽帧前修改', { segmentId, sampling: { times: [0] } }],
    ['clapgrid_preview_segment', '预览前修改', { segmentId }],
  ] as const) {
    const editor = await editText(page, segmentId);
    await editor.fill(text);
    await page.getByRole('button', { name: '任务详情', exact: true }).focus();
    const result = await callTool(tool, args);
    await expect(editor).toHaveCount(0);
    const status = await queryStatus(url);
    expect(status.snapshot.segments[0]?.text).toBe(text);
    expect(status.modification).toBeNull();
    if (tool === 'clapgrid_page_frames') {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('画面编排缺失或待更新');
    } else {
      expect(result.structuredContent).toMatchObject({ preview: { segmentId } });
      await expect.poll(async () => (await queryVisualPreviews(url)).tasks[0]).toMatchObject({
        id: (result.structuredContent as { id: string }).id, state: 'failed', issues: expect.arrayContaining([expect.objectContaining({ field: 'video' })]),
      });
    }
  }
});

test('导出在交接后核对配音待更新，配音有效后从编辑器正常受理并生成成片', async ({ page, boundProject, mediaFiles, speechControl, callTool }) => {
  test.slow();
  const { url } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '之前的口播' }] });
  const initial = (await queryStatus(url)).snapshot.segments[0]!;
  const { asset } = await codexClient(url).importVideo(mediaFiles.video);
  await modifyBatch(url, { changes: [{ kind: 'video', expected: initial, assetId: asset.id, start: 1 }] });
  await selectTestStyle(url);
  await panelClient(url).submitSpeech({ requestId: randomUUID(), segmentId: initial.id });
  await expect.poll(async () => (await querySpeech(url)).locked).toBe(false);
  await page.goto(url);
  const editor = await editText(page, initial.id);
  await editor.fill('导出前最新口播');
  const destination = page.getByRole('button', { name: '任务详情', exact: true });
  await destination.focus();
  const first = await callTool('clapgrid_submit_export');
  expect(first.structuredContent).toMatchObject({ total: 1 });
  await expect.poll(async () => (await queryExports(url)).tasks[0]?.state).toBe('failed');
  const status = await callTool('clapgrid_export_status');
  expect(status.structuredContent).toMatchObject({ tasks: [{ issues: expect.arrayContaining([
    { segmentId: initial.id, order: 1, field: 'speech', message: '配音待更新' },
  ]) }] });
  expect(speechControl.requests.map(request => request.text)).toEqual(['之前的口播']);
  await expect(editor).toHaveCount(0);
  const refreshed = await editText(page, initial.id);
  await refreshed.fill('补配前改完最后一个字');
  await destination.focus();
  const regeneration = await callTool('clapgrid_submit_speech', { requestId: randomUUID(), segmentId: initial.id });
  expect(regeneration.structuredContent).toMatchObject({ segmentId: initial.id, input: { text: '补配前改完最后一个字' } });
  await expect.poll(async () => (await querySpeech(url)).locked).toBe(false);
  const context = await queryVisualContext(url, initial.id);
  await modifyBatch(url, { changes: [{ kind: 'composition', expected: context.segment, plan: {
    duration: context.duration, layers: [{ assetId: asset.id, role: 'background', from: 0, to: context.duration, start: 1, x: 0, y: 0, width: 1, height: 1, z: 0 }],
  } }] });
  await expect(page.getByRole('button', { name: '导出全片', exact: true })).toBeEnabled();
  await editText(page, initial.id);
  await destination.focus();
  const second = await callTool('clapgrid_submit_export');
  expect(second.isError).not.toBe(true);
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await queryExports(url)).tasks.find(task => task.id === (second.structuredContent as { id: string }).id)?.state, { timeout: 30_000 }).toBe('succeeded');
  expect(speechControl.requests.map(request => request.text)).toEqual(['之前的口播', '补配前改完最后一个字']);

  const taskId = (second.structuredContent as { id: string }).id;
  const draft = await editText(page, initial.id);
  await draft.fill('对照成片继续编辑');
  await draft.press('ArrowLeft');
  const position = () => draft.evaluate(element => (element as HTMLTextAreaElement).selectionStart);
  const caret = await position();
  await expect.poll(async () => (await queryStatus(url)).modification?.owner).toBe('user');
  const probes: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/table-handoff')) probes.push(request.url()); });
  expect((await callTool('clapgrid_status')).isError).not.toBe(true);
  const audio = (await querySpeech(url)).audio.find(item => item.valid)!;
  const playback = await fetch(new URL(audio.url, url), { headers: { Range: 'bytes=0-15' } });
  expect(playback.status).toBe(206);
  expect((await playback.arrayBuffer()).byteLength).toBe(16);
  const sheet = await callTool('clapgrid_contact_sheet', { taskId, sampling: { times: [0] } });
  expect(sheet.structuredContent).toMatchObject({ frames: [{ segmentId: initial.id }] });
  expect((await callTool('clapgrid_cancel_export', { taskId })).structuredContent).toMatchObject({ id: taskId, state: 'succeeded' });
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('对照成片继续编辑');
  expect(await position()).toBe(caret);
  expect(probes).toEqual([]);
  const current = await queryStatus(url);
  expect(current.modification?.owner).toBe('user');
  expect(current.snapshot.segments[0]?.text).toBe('补配前改完最后一个字');
});

test('工作空间绑定面板完成文案保存、刷新和本地视频播放', async ({ page, boundProject, mediaFiles }) => {
  const { url, directory } = boundProject;
  await modifyBatch(url, { changes: [{ kind: 'add', text: '原文' }] });
  const segment = (await queryStatus(url)).snapshot.segments[0]!;
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(basename(dirname(directory)));

  await test.step('从绑定地址编辑文案，刷新后仍读取已保存内容', async () => {
    await page.locator(`[row-id="${segment.id}"] [data-segment-script]`).dblclick();
    const editor = page.getByLabel('文案全文', { exact: true });
    await editor.fill('工作空间项目中已保存的文案');
    // Ctrl+Enter 后先等本次保存响应，避免把上一次的“已保存”当成当前请求已完成。
    const saved = page.waitForResponse(response => response.url() === `${url}/api/segments/edit` && response.request().method() === 'POST');
    await editor.press('Control+Enter');
    expect((await saved).ok()).toBe(true);
    await expect(page.locator('[data-save-status]')).toHaveCount(0);
    await page.reload();
    await expect(page).toHaveURL(url);
    await expect(page.locator(`[row-id="${segment.id}"] .text-summary`)).toHaveText('工作空间项目中已保存的文案');
    const status = await queryStatus(url);
    expect(status.snapshot.project.directory).toBe(directory);
    expect(status.snapshot.segments[0]!.text).toBe('工作空间项目中已保存的文案');
  });

  await test.step('通过面板导入项目素材并关联到口播片段', async () => {
    await page.getByRole('button', { name: /片段 1 画面素材/ }).click();
    await page.getByRole('button', { name: '为片段 1 添加画面素材', exact: true }).click();
    await page.getByLabel('本地素材绝对路径', { exact: true }).fill(mediaFiles.video);
    await page.getByRole('button', { name: '加入本句', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '添加画面素材', exact: true })).toHaveCount(0);
    const { snapshot } = await queryStatus(url);
    expect(snapshot.segments[0]!.materials).toEqual([snapshot.assets[0]!.id]);
  });

  await test.step('绑定地址下的缩略图可解码，真实视频播放时间持续前进', async () => {
    const preview = page.getByRole('button', { name: '播放原件 实际素材.mp4', exact: true });
    const thumbnail = preview.locator('img');
    await expect.poll(() => thumbnail.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const thumbnailUrl = await thumbnail.evaluate(node => (node as HTMLImageElement).src);
    expect(thumbnailUrl.startsWith(`${url}/`)).toBe(true);
    await preview.click();
    const video = page.getByRole('dialog', { name: '视频原件', exact: true }).locator('video');
    await expect.poll(() => video.evaluate(node => {
      const media = node as HTMLVideoElement;
      return media.readyState >= 2 && !media.paused;
    })).toBe(true);
    const videoUrl = await video.evaluate(node => (node as HTMLVideoElement).currentSrc);
    expect(videoUrl.startsWith(`${url}/`)).toBe(true);
    expect(await video.evaluate(node => (node as HTMLVideoElement).duration)).toBeCloseTo(4, 1);
    const startedAt = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
    await expect.poll(() => video.evaluate(node => (node as HTMLVideoElement).currentTime)).toBeGreaterThan(startedAt + 0.2);
    await page.getByRole('button', { name: '关闭预览', exact: true }).click();
  });
});

test('配音和预览查询都未返回时仍能原位保存、切行并交接下一句', async ({ page, boundProject, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: ['第一句', '第二句'].map(text => ({ kind: 'add', text })) });
  const [first] = (await queryStatus(url)).snapshot.segments;
  await page.goto(url);
  const editor = await editText(page, first!.id);
  const speech = await holdResponse(page, '/api/speech');
  const preview = await holdResponse(page, '/api/visual-previews');
  await Promise.all([speech.received, preview.received]);
  try {
    await editor.fill('原位保存');
    await editor.press('Alt+Enter');
    await expect.poll(async () => (await queryStatus(url)).snapshot.segments[0]?.text).toBe('原位保存');
    await editor.fill('切行保存');
    await editor.press('Control+Enter');
    await expect(editor).toHaveValue('第二句');
    await editor.fill('交接保存');
    await page.getByRole('button', { name: '任务详情', exact: true }).focus();
    expect((await callTool('clapgrid_set_voice', { ...defaultVoice, speechRate: 10 })).isError).not.toBe(true);
    await expect(editor).toHaveCount(0);
    expect((await queryStatus(url)).snapshot.segments.map(segment => segment.text)).toEqual(['切行保存', '交接保存']);
    expect([speech.calls, preview.calls]).toEqual([1, 1]);
  } finally { speech.release(); preview.release(); }
});
