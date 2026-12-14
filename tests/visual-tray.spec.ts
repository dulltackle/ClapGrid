import { preparePreview } from './helpers/preview.js';
import { test, expect } from './helpers/media-project.js';
import { codexClient, panelClient, querySpeech, queryVisualContext, queryVisualPreviews } from '../src/shared/client.js';
import type { ExportTask } from '../src/shared/contracts.js';
import { execCommand } from './helpers/command.js';
import { join } from 'node:path';
import { panelTheme } from './helpers/theme-contract.js';

test('画面素材入口横排最多三张缩略图并显示总数', async ({ page, project }) => {
  await project.seed(['多份素材', '暂无素材']);
  const assetIds: string[] = [];
  for (const color of ['red', 'blue', 'green', 'purple']) {
    const image = join(project.directory, `${color}.png`);
    await execCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=64x64`, '-frames:v', '1', image]);
    assetIds.push((await codexClient(project.url).importMaterial(image)).asset.id);
  }
  await project.modify({ changes: [{ kind: 'materials', expected: (await project.status()).snapshot.segments[0]!, assetIds }] });
  await page.goto(project.url);
  const entry = page.getByRole('button', { name: '片段 1 画面素材（4）' });
  const count = entry.getByText('4', { exact: true });
  const empty = page.getByRole('button', { name: '片段 2 画面素材（0）' });
  const thumbnails = entry.locator('img');
  for (const viewport of [{ width: 1280, height: 800 }, { width: 780, height: 579 }]) {
    await page.setViewportSize(viewport);
    await expect(thumbnails).toHaveCount(3);
    await expect.poll(() => thumbnails.evaluateAll(images => images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
    const bounds = await Promise.all((await thumbnails.all()).map(image => image.boundingBox()));
    for (const [index, thumb] of bounds.entries()) {
      expect(thumb!.y).toBe(bounds[0]!.y);
      if (index > 0) expect(thumb!.x).toBeGreaterThanOrEqual(bounds[index - 1]!.x + bounds[index - 1]!.width);
    }
    expect((await count.boundingBox())!.x).toBeGreaterThanOrEqual(bounds[2]!.x + bounds[2]!.width);
    await expect(empty).toHaveText('素材');
    await expect(empty.locator('svg')).toBeVisible();
  }
  await page.route(`**/api/media/${assetIds[3]}/thumbnail`, route => route.fulfill({ status: 404 }));
  await entry.click();
  const originals = page.getByRole('dialog', { name: '片段 1 素材面板' }).getByRole('button', { name: /^查看原件/ });
  await expect(originals).toHaveCount(4);
  await expect(originals.first().getByText('暂无缩略图')).toBeHidden();
  await expect(originals.last().getByText('暂无缩略图')).toBeVisible();
});

for (const viewport of [{ width: 780, height: 579 }, { width: 420, height: 360 }]) test(`片段素材托盘只编辑本句归属并查看图片原件 ${viewport.width}`, async ({ page, project, mediaFiles }) => {
  await page.setViewportSize(viewport);
  await project.seed(['第一句', '第二句']);
  const image = join(project.directory, '透明角色.png');
  await execCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red@0.5:s=64x64,format=rgba', '-frames:v', '1', image]);
  await codexClient(project.url).importMaterial(mediaFiles.video);
  await page.goto(project.url);
  const tray = page.getByRole('button', { name: '片段 1 画面素材（0）', exact: true });
  const firstRow = page.locator('.ag-row[row-id]').first();
  const initialHeight = await firstRow.evaluate(e => e.getBoundingClientRect().height);
  await tray.press('Enter');
  await expect(page.getByRole('dialog', { name: '片段 1 素材面板', exact: true })).toBeVisible();
  expect(await firstRow.evaluate(e => e.getBoundingClientRect().height)).toBe(initialHeight);
  await page.locator('header h1').click();
  await expect(page.getByRole('dialog', { name: '片段 1 素材面板', exact: true })).toHaveCount(0);
  await tray.click();
  await page.getByRole('button', { name: '为片段 1 添加画面素材', exact: true }).click();
  await page.getByLabel('本地素材绝对路径', { exact: true }).fill(image);
  await page.getByRole('button', { name: '加入本句', exact: true }).click();
  await expect(page.getByText('透明角色.png', { exact: true })).toBeVisible();
  const materialPanel = page.getByRole('dialog', { name: '片段 1 素材面板', exact: true });
  await expect(materialPanel).not.toContainText('第一句');
  await expect.poll(async () => (await materialPanel.boundingBox())!.width).toBeLessThanOrEqual(Math.min(452, viewport.width - 24));
  const thumbnailEntry = page.getByRole('button', { name: '片段 1 画面素材（1）', exact: true });
  await expect(thumbnailEntry.locator('img')).toBeVisible();
  await expect.poll(() => thumbnailEntry.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '重命名素材 透明角色.png', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存名称' })).toBeDisabled();
  await page.keyboard.type('new');
  await expect(page.getByLabel('素材名称', { exact: true })).toHaveValue('new.png');
  await page.getByLabel('素材名称', { exact: true }).fill('');
  await expect(page.getByRole('button', { name: '保存名称', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '重命名素材 透明角色.png', exact: true }).click();
  await page.getByLabel('素材名称', { exact: true }).fill('清晨角色.png');
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '重命名素材', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重命名素材 清晨角色.png', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '查看原件 清晨角色.png', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '图片原件', exact: true });
  await expect(dialog.getByRole('img')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '移出本句 清晨角色.png', exact: true }).click();
  await expect(page.getByRole('button', { name: '片段 1 画面素材（0）', exact: true })).toBeVisible();
  expect((await project.status()).snapshot.assets).toHaveLength(2);
  expect((await project.status()).snapshot.segments[1]?.materials ?? []).toEqual([]);
  await expect(page.getByLabel('播放起点（秒）')).toHaveCount(0);
});

test('窄侧栏从行末播放片段合成预览，断线或待更新时保留可辨认的状态', async ({ page, project, mediaFiles }) => {
  const [id] = await project.seed(['本句合成效果', '等待编排']);
  const { asset } = await codexClient(project.url).importMaterial(mediaFiles.video);
  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: id! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await project.modify({ changes: [{ kind: 'materials', expected: (await project.status()).snapshot.segments[0]!, assetIds: [asset.id] }] });
  const context = await queryVisualContext(project.url, id!);
  await project.modify({ changes: [{ kind: 'composition', expected: context.segment, plan: { duration: context.duration, layers: [{ assetId: asset.id, role: 'background', from: 0, to: context.duration, start: 0, x: 0, y: 0, width: 1, height: 1, z: 0 }] } }] });
  await codexClient(project.url).saveExportSettings({ expected: (await project.status()).snapshot.exportSettings, settings: { codec: 'libx264', fps: 25 } });
  await page.setViewportSize({ width: 420, height: 540 });
  await page.goto(project.url);
  const preview = page.getByRole('button', { name: /^片段 1 的片段合成预览/ });
  await expect(preview).toHaveAccessibleName(/未生成，尚未生成合成预览/);
  await expect(preview).toBeDisabled();
  await panelClient(project.url).previewSegment(id!);
  await expect.poll(async () => (await queryVisualPreviews(project.url)).tasks[0]?.state, { timeout: 30000 }).toBe('succeeded');
  await expect(preview).toHaveAccessibleName(/已就绪，未设置项目风格，预览不含字幕/);
  await expect(preview).toHaveAttribute('title', /已就绪，未设置项目风格，预览不含字幕/);
  for (const width of [280, 360, 420, 601, 1280]) {
    await page.setViewportSize({ width, height: 540 });
    await expect(preview).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('columnheader', { name: '片段合成预览', exact: true })).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 420, height: 540 });
  const tray = page.getByRole('dialog', { name: '片段 1 素材面板', exact: true });
  await expect(tray).toHaveCount(0);
  await preview.press('Enter');
  const dialog = page.getByRole('dialog', { name: '片段合成预览', exact: true });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  await page.route('**/api/status', route => route.abort());
  await expect(preview).toHaveAccessibleName(/已就绪.*服务连接已断开/);
  await expect(preview).toBeDisabled();
  await preview.evaluate(button => (button as HTMLButtonElement).click());
  await expect(dialog).toHaveCount(0);
  await page.unroute('**/api/status');
  await expect(preview).toBeEnabled();
  await preview.click();
  await expect(dialog).not.toContainText('预览不含字幕');
  const previewTask = (await queryVisualPreviews(project.url)).tasks[0]!;
  await expect(dialog.locator('video')).toHaveAttribute('src', (previewTask.output?.previewUrl ?? previewTask.output?.url)!);
  await expect.poll(() => dialog.locator('video').evaluate(node => (node as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
  const video = dialog.locator('video');
  await video.evaluate(async (element: HTMLVideoElement) => { element.loop = true; await element.play(); });
  await project.modify({ changes: [{ kind: 'edit', expected: (await project.status()).snapshot.segments[0]!, text: '改为特写' }] });
  await expect(dialog).toContainText('此预览待更新');
  await expect(video).toHaveJSProperty('paused', true, { timeout: 1500 });
  await video.evaluate((element: HTMLVideoElement) => element.play());
  await page.waitForResponse('**/api/visual-previews');
  await expect(video).toHaveJSProperty('paused', false);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveAccessibleName(/待更新，相关输入已变化/);
  await expect(preview).toBeDisabled();
  await expect(page.locator(`[row-id="${id}"] [col-id="preview"]`)).toBeFocused();
  await page.getByRole('button', { name: /片段 1 画面素材/ }).press('Enter');
  await expect(tray.getByRole('button', { name: /播放原件/ })).toBeVisible();
  await expect(tray.getByRole('button', { name: /片段合成预览/ })).toHaveCount(0);
  await expect(tray.getByRole('status')).toHaveCount(0);
});

test('行末图标区分预览状态，取消任务保留底层状态', async ({ page, project, mediaFiles }, testInfo) => {
  const segments = await project.seed(['当前结果', '制作中', '最新失败', '任务中断', '文件已清理', '尚无编排']);
  const original = await preparePreview(project, mediaFiles.video, segments[0]!);
  const readyPreview = (await queryVisualPreviews(project.url)).tasks.find(task => task.id === original.id)!;
  const task = (row: number, state: ExportTask['state'], fields: Partial<ExportTask> = {}): ExportTask => ({
    id: crypto.randomUUID(), createdAt: new Date().toISOString(), state, message: state, completed: 0, total: 1,
    issues: [], warnings: [], preview: { segmentId: segments[row - 1]!, input: '' }, ...fields,
  });
  const ready = (row: number) => task(row, 'succeeded', { current: true, output: { path: 'preview.mp4', url: '/preview.mp4' } });
  let active: ExportTask['state'] = 'accepted';
  await page.route('**/api/visual-previews', route => route.fulfill({ json: { locked: true, tasks: [
    readyPreview, task(1, 'cancelled'), ready(2), task(2, active, { message: active }),
    ready(3), task(3, 'failed', { message: '合成编码失败', issues: [{ field: 'video', order: 3, message: '无法读取画面图层' }] }), task(3, 'cancelled'),
    task(4, 'interrupted', { message: '服务退出时中断' }),
    task(5, 'succeeded', { current: false, outputStatus: 'cleaned', outputMessage: '文件已清理' }), task(5, 'cancelled'),
    task(6, 'cancelled'),
  ] } }));
  await page.setViewportSize({ width: 420, height: 740 });
  await page.goto(project.url);
  const entry = (row: number) => page.getByRole('button', { name: new RegExp(`^片段 ${row} 的片段合成预览`) });
  const icons = new Set<string>();
  for (const [index, status] of ['已就绪', '制作中', '失败，合成编码失败', '失败，服务退出时中断', '待更新，文件已清理', '未生成，等待 agent 编排'].entries()) {
    const button = entry(index + 1);
    await expect(button).toBeInViewport({ ratio: 1 });
    await expect(button).toHaveAccessibleName(new RegExp(status));
    await expect(button).toHaveAttribute('title', new RegExp(status));
    await expect(button).toHaveText('');
    if (index === 0) await expect(button).toBeEnabled();
    else await expect(button).toBeDisabled();
    icons.add(await button.locator('svg').innerHTML());
  }
  expect(icons.size).toBe(5);
  for (const state of ['validating', 'rendering', 'cleaning'] as const) {
    active = state;
    await expect(entry(2)).toHaveAccessibleName(new RegExp(`制作中，${state}`));
    await expect(entry(2)).toBeDisabled();
  }
  await testInfo.attach('420px 窄侧栏预览状态', { body: await page.screenshot(), contentType: 'image/png' });
  await page.getByRole('button', { name: '任务详情', exact: true }).click();
  const problems = page.getByRole('region', { name: '待处理问题', exact: true });
  await expect(problems.getByRole('heading', { name: '片段 3 合成失败', exact: true })).toBeVisible();
  await expect(problems.getByText('片段 3：无法读取画面图层', { exact: true })).toBeVisible();
  const history = page.getByRole('region', { name: '已完成片段合成' });
  await expect(history.getByRole('heading', { name: /^片段 1 合成/ })).toHaveCSS('color', panelTheme.color.ok);
  await expect(history.getByRole('heading', { name: /^片段 5 合成/ })).toHaveCSS('color', panelTheme.color.warning);
});

test('派生素材显示来源标记，并可逐级查看未关联本句的输入素材', async ({ page, project }) => {
  const [segmentId] = await project.seed(['本句使用派生素材']);
  const sourcePath = join(project.directory, '原素材.png');
  await execCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32', '-frames:v', '1', sourcePath]);
  const { asset: original } = await codexClient(project.url).importMaterial(sourcePath);
  const declaration = { executor: 'codex-imagegen', model: 'gpt-image-2' };
  const { asset: cutout } = await codexClient(project.url).importMaterial({ sourcePath, derivation: {
    ...declaration, method: 'matte', prompt: '提取主体', inputs: [original.id],
  } });
  const { asset: illustration } = await codexClient(project.url).importMaterial({ sourcePath, derivation: {
    ...declaration, method: 'edit', prompt: '画成水彩插图', inputs: [cutout.id],
  } });
  await project.modify({ changes: [{ kind: 'materials', expected: (await project.status()).snapshot.segments[0]!, assetIds: [illustration.id] }] });

  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: segmentId! });
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  expect((await queryVisualContext(project.url, segmentId!)).assets).toEqual([illustration]);

  await page.goto(project.url);
  await page.getByRole('button', { name: '片段 1 画面素材（1）', exact: true }).click();
  const tray = page.getByRole('dialog', { name: '片段 1 素材面板', exact: true });
  await tray.getByText('编辑', { exact: true }).click();
  await expect(tray.getByText('画成水彩插图', { exact: true })).toBeVisible();
  await tray.getByRole('button', { name: '查看输入素材 原素材.png' }).click();
  const preview = page.getByRole('dialog', { name: '图片原件', exact: true });
  await expect(preview.getByRole('img')).toHaveAttribute('src', new RegExp(cutout.id));
  await preview.getByText('抠图', { exact: true }).click();
  await preview.getByRole('button', { name: '查看输入素材 原素材.png' }).click();
  await expect(preview.getByRole('img')).toHaveAttribute('src', new RegExp(original.id));
  await preview.getByRole('button', { name: '关闭预览' }).click();
  await expect(tray.getByRole('button', { name: '查看输入素材 原素材.png' })).toBeFocused();
});
