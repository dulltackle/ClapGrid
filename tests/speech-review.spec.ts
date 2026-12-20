import { test, expect } from './helpers/media-project.js';
import { holdResponse } from './helpers/response-gate.js';
import { panelClient, querySpeech } from '../src/shared/client.js';

test('确认重试前重新核对最新任务，不能复用打开确认框之前的配音响应', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['重试前核对']);
  speechControl.mode = 'unknown';
  const submit = () => panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: id! });
  await submit();
  await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
  await page.goto(project.url);
  await page.getByRole('button', { name: '结果未知，查看错误说明' }).click();
  const gate = await holdResponse(page, '/api/speech');
  await gate.received;
  try {
    await page.getByRole('button', { name: '重试配音' }).click();
    speechControl.mode = 'success';
    await submit();
    await expect.poll(async () => (await querySpeech(project.url)).locked).toBe(false);
    await page.getByRole('button', { name: '确认重试' }).click();
  } finally { gate.release(); }
  await expect(page.locator('footer')).toContainText('配音任务已变化', { timeout: 3000 });
  expect(speechControl.requests).toHaveLength(2);
});

test('配音提交后，早于提交的查询不能重新开放生成入口', async ({ page, project, speechControl }) => {
  await project.seed(['提交后核对']);
  speechControl.mode = 'unknown';
  await page.goto(project.url);
  const generate = page.getByRole('button', { name: '生成配音', exact: true });
  await expect(generate).toBeEnabled();
  const gate = await holdResponse(page, '/api/speech');
  await gate.received;
  try {
    await generate.click();
    await expect.poll(async () => (await querySpeech(project.url)).tasks.at(-1)?.state).toBe('unknown');
    await page.route('**/api/speech', route => route.abort());
  } finally { gate.release(); }
  await gate.delivered;
  await page.waitForEvent('requestfailed', request => request.url().endsWith('/api/speech'));
  await expect(generate).toHaveCount(0, { timeout: 500 });
  await page.unroute('**/api/speech');
  await expect(page.getByRole('button', { name: '结果未知，查看错误说明' })).toBeVisible();
  expect(speechControl.requests).toHaveLength(1);
});

test('重连时拒绝其他项目的状态，断线前的迟到配音响应不恢复旧进度', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['原项目']);
  speechControl.mode = 'pending';
  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: id! });
  await page.goto(project.url);
  const notice = page.locator('header').getByRole('status');
  await expect(notice).toContainText('片段 1 配音中');
  const gate = await holdResponse(page, '/api/speech');
  await gate.received;
  try {
    await page.route('**/api/status', route => route.abort());
    await expect(notice).toContainText('服务连接已断开');
    await expect(page.getByRole('button', { name: '生成中…' })).toHaveCount(0);
    speechControl.release();
    await expect.poll(async () => (await project.status()).taskLocked).toBe(false);
    await page.route('**/api/status', async route => {
      const status = await project.status();
      status.snapshot.project.id = crypto.randomUUID();
      await route.fulfill({ json: status });
    });
    await expect(notice).toContainText('项目已改变');
    await page.unroute('**/api/status');
    await expect(notice).toBeEmpty();
    await page.route('**/api/speech', route => route.abort());
    gate.release();
    await gate.delivered;
    await page.waitForResponse('**/api/status');
    await expect(notice).toBeEmpty();
    await expect(page.getByRole('button', { name: '生成中…' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '新增口播片段' })).toBeEnabled();
  } finally { gate.release(); }
});

test('配音查询持续失败时按项目任务锁恢复编辑，已打开的声音设置等待重连', async ({ page, project, speechControl }) => {
  const [id] = await project.seed(['可继续编辑']);
  speechControl.mode = 'pending';
  await panelClient(project.url).submitSpeech({ requestId: crypto.randomUUID(), segmentId: id! });
  await page.goto(project.url);
  await expect(page.getByText(/配音中，暂不能新增或修改片段/)).toBeVisible();
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '声音设置', exact: true }).click();
  await page.route('**/api/speech', route => route.abort());
  await expect(page.locator('footer')).toContainText('配音核对失败');
  await expect(page.locator('header')).toContainText('制作任务进行中');
  speechControl.release();
  await expect.poll(async () => (await project.status()).taskLocked).toBe(false);
  await page.waitForResponse('**/api/status');
  await expect(page.getByLabel('统一语速')).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('配音核对失败', { timeout: 1500 });
  await page.keyboard.press('Escape');
  await expect(page.getByText(/配音中，暂不能新增或修改片段/)).toHaveCount(0);
  await page.getByText('可继续编辑', { exact: true }).click();
  await expect(page.getByRole('textbox', { name: '文案全文' })).toBeEditable();
});
