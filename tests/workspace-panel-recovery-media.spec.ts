import { randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { test, expect, editText, waitForProbe } from './helpers/bound-project.js';
import { codexClient, panelClient, modifyBatch, queryExports, querySpeech, queryStatus, queryVisualContext, queryVisualPreviews } from '../src/shared/client.js';
import { defaultVoice } from '../src/shared/contracts.js';
import { holdResponse } from './helpers/response-gate.js';

test('Codex 发起配音时原面板保留阅读位置和焦点，结束后恢复新增', async ({ page, boundProject, speechControl, callTool }) => {
  const { url } = boundProject;
  await modifyBatch(url, { changes: Array.from({ length: 40 }, (_, index) => ({ kind: 'add', text: '测试文案' + index })) });
  const segmentId = (await queryStatus(url)).snapshot.segments[0]!.id;
  await page.goto(url);
  const add = page.getByRole('button', { name: '新增口播片段' });
  await expect(add).toBeEnabled();
  const viewport = page.locator('.ag-grid-viewport');
  await viewport.evaluate(node => { node.scrollTop = 500; });
  const cell = page.locator('[row-index="12"] [col-id="text"]');
  await cell.focus();
  const before = await viewport.evaluate(node => node.scrollTop);
  expect(before).toBeGreaterThan(0);
  speechControl.mode = 'pending';
  try {
    const result = await callTool('clapgrid_submit_speech', { requestId: randomUUID(), segmentId });
    expect(result.isError).not.toBe(true);
    await expect(add).toHaveAccessibleDescription(/片段 1 配音中，暂不能新增或修改片段/);
    await expect(page.getByRole('button', { name: '导出全片' })).toBeDisabled();
    await expect(cell).toBeFocused();
    expect(await viewport.evaluate(node => node.scrollTop)).toBe(before);
  } finally { speechControl.release(); }
  await expect(add).toBeEnabled();
  await expect(cell).toBeFocused();
  expect(await viewport.evaluate(node => node.scrollTop)).toBe(before);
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
