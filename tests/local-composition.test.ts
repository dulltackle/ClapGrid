import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createBusinessMcp } from '../src/mcp/server.js';
import { querySpeech, queryStatus, queryVisualPreviews } from '../src/shared/client.js';
import type { ExportTask, Segment, VisualPlan } from '../src/shared/contracts.js';
import { fullPage, pageProject } from './helpers/page-project.js';
import { test } from './helpers/resource-test.js';

test('MCP 编排单页与跨层混搭，逐段复用或关闭字幕，预览与成片一致', { timeout: 120000 }, async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.6, true, '第一段');
  const server = openConnection(() => createBusinessMcp(p.service.url));
  const client = openConnection(() => new Client({ name: '混搭审阅', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name: 'clapgrid_' + name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as Record<string, unknown>;
  }
  async function modify(change: object) {
    expect((await call('modify', { changes: [change] })).summary).toMatchObject({ applied: 1 });
  }
  const context = async (segmentId: string) => (await call('visual_context', { segmentId })).segment as Segment;
  await modify({ kind: 'add', text: '第二段' });
  const [first, second] = (await call('query_segments', { scope: { kind: 'all' } })).segments as [Segment, Segment];
  await call('submit_speech', { requestId: crypto.randomUUID(), segmentId: second.id });
  await expect.poll(async () => (await querySpeech(p.service.url)).audio.length).toBe(2);
  const speech = await querySpeech(p.service.url);
  await modify({ kind: 'subtitle', expected: second, subtitle: first.subtitle });

  async function page(name: string, html: string) {
    const sourceDirectory = join(p.root, name);
    mkdirSync(sourceDirectory);
    writeFileSync(join(sourceDirectory, 'index.html'), `<style>body{margin:0}</style>${html}<script>window.DUR=${p.duration};window.READY=true</script>`);
    const result = await call('import_page', { sourceDirectory });
    return fullPage((result.page as { pageId: string }).pageId, p.duration);
  }
  const blue = await page('blue', '<script>window.render=()=>document.body.style.background="blue"</script>');
  const annotation = (extra = '') => `<svg width="600" height="400"><path d="M0 100 Q100 80 300 100" stroke="lime" stroke-width="40"/>${extra}</svg><script>window.render=()=>{}</script>`;
  const overlay = await page('overlay', annotation());
  const mixed = await page('mixed', `<canvas width="1920" height="1080"></canvas>
    <strong style="position:absolute;top:920px;left:800px;color:white;font-size:54px">ABC</strong>
    <script>window.render=()=>{
      const ctx=document.querySelector('canvas').getContext('2d');
      ctx.fillStyle='red';ctx.fillRect(0,0,1920,1080);
      ctx.fillStyle='lime';ctx.beginPath();ctx.arc(100,100,40,0,7);ctx.fill()
    };window.TEXTS=()=>[{text:'ABC',x:800,y:920,width:120,height:60,incidental:true}]</script>`);
  async function compose(id: string, layers: VisualPlan['layers']) {
    await modify({ kind: 'materials', expected: await context(id), assetIds: [] });
    await modify({ kind: 'composition', expected: await context(id), plan: { duration: p.duration, layers } });
  }
  await compose(first.id, [blue, { ...overlay, role: 'overlay', z: 1 }]);
  await compose(second.id, [mixed]);
  const check = () => call('check_page', { segmentId: second.id });
  expect(JSON.stringify(await check())).toContain('subtitle-overlap');
  async function render(segmentId?: string) {
    const { id } = segmentId ? await call('preview_segment', { segmentId }) : await call('submit_export');
    let task: ExportTask | undefined;
    await expect.poll(async () => {
      const { tasks, locked } = await call(segmentId ? 'visual_previews' : 'export_status');
      task = (tasks as ExportTask[]).find(t => t.id === id);
      return !locked && task;
    }, { timeout: 45000, interval: 150 }).toBeTruthy();
    expect(task, JSON.stringify(task)).toMatchObject({ state: 'succeeded', ...(segmentId && { current: true }) });
    return task!.output!.path;
  }
  async function frame(path: string, time: number, background: 'red' | 'blue', caption: boolean, marker = false) {
    const rgb = await execBytes('ffmpeg', ['-v', 'error', '-ss', String(time), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const channel = (x: number, y: number, c: number) => rgb[(y * 1920 + x) * 3 + c]!;
    expect(channel(100, 100, 1)).toBeGreaterThan(220);
    expect(channel(400, 100, 1) > 220).toBe(marker);
    expect(channel(600, 100, background === 'blue' ? 2 : 0)).toBeGreaterThan(220);
    expect(channel(90, 950, background === 'blue' ? 0 : 2) > 220).toBe(caption);
    if (background === 'red') {
      let white = 0;
      for (let y = 920; y < 990; y++) for (let x = 800; x < 920; x++) if (channel(x, y, 1) > 220) white++;
      expect(white).toBeGreaterThan(100);
    }
  }
  await frame(await render(first.id), 0.2, 'blue', true);
  await frame(await render(second.id), 0.2, 'red', true);
  const current = async (url: string) => (await queryVisualPreviews(url)).tasks.filter(t => t.current).map(t => t.preview!.segmentId);
  const marked = await page('marked', annotation('<circle cx="400" cy="100" r="32" fill="lime"/>'));
  await modify({ kind: 'composition', expected: await context(first.id),
    plan: { duration: p.duration, layers: [blue, { ...marked, role: 'overlay', z: 1 }] } });
  expect(await current(p.service.url)).toEqual([second.id]);
  expect((await querySpeech(p.service.url)).audio).toEqual(speech.audio);
  await frame(await render(first.id), 0.2, 'blue', true, true);
  const full = await render();
  await frame(full, 0.2, 'blue', true, true);
  await frame(full, 0.8, 'red', true);
  await modify({ kind: 'subtitle', expected: await context(second.id), subtitle: { mode: 'off' } });
  const disabled = await check();
  expect(disabled.subtitle).toEqual({ status: 'off' });
  expect(JSON.stringify(disabled)).not.toContain('subtitle-overlap');
  expect(await current(p.service.url)).toEqual([first.id]);
  expect((await querySpeech(p.service.url)).audio).toEqual(speech.audio);
  await frame(await render(second.id), 0.2, 'red', false);
  await call('process_segments', { scope: { kind: 'all' }, expected: (await queryStatus(p.service.url)).snapshot.segments,
    action: { kind: 'subtitle', subtitle: { mode: 'off' } } });
  const uncaptioned = await render();
  await frame(uncaptioned, 0.2, 'blue', false, true);
  await frame(uncaptioned, 0.8, 'red', false);
  await p.service.close();
  const reopened = await startService(p.options);
  expect(await current(reopened.url)).toEqual([second.id]);
  expect((await querySpeech(reopened.url)).audio).toEqual(speech.audio);
});
