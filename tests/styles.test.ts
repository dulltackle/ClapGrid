import { test } from './helpers/resource-test.js';
import { expect } from 'vitest';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBusinessMcp } from '../src/mcp/server.js';
import { fullPage, pageProject } from './helpers/page-project.js';

test('风格通过 HTTP 导入得到稳定身份，源文件变化产生新身份且项目副本独立', async ({ createDirectory, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-style-'));
  const sourceDirectory = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), sourceDirectory, { recursive: true });
  const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
  const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
  const post = async () => {
    const r = await fetch(service.url + '/api/codex/import-style', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceDirectory }) });
    expect(r.status, await r.clone().text()).toBe(200); return (await r.json()).style;
  };
  const description = readFileSync(join(sourceDirectory, 'STYLE.md'), 'utf8');
  for (const heading of ['本质与“它不是什么”', '材质与渲染', '配色逻辑', '字体与字幕', '运动质感', '镜头语法', '转场', '修改分级']) expect(description).toContain(`## ${heading}`);
  const metadata = 'summary: 用图示说明。\nuses: [讲清结构, "比较数量", \'解释因果\', 对照状态, 展示变化]';
  writeFileSync(join(sourceDirectory, 'STYLE.md'), description.replace(/^version:.*$/m, match => `${match}\n${metadata}`));
  const first = await post(); expect(first.styleId).toMatch(/^[a-f0-9]{64}$/);
  expect(readFileSync(join(root, 'project', 'styles', first.styleId, 'STYLE.md'), 'utf8')).toContain(metadata);
  expect(await post()).toEqual(first);
  writeFileSync(join(sourceDirectory, 'lib/color.js'), `export const color=t=>'blue';`);
  expect((await post()).styleId).not.toBe(first.styleId);
});

for (const scenario of ['symlink', 'hardlink', 'extension', 'files', 'bytes', 'outside', 'ancestor', 'missing-style', 'missing-lib', 'missing-example', 'missing-subtitle'] as const) {
  test(`风格导入拒绝不安全、超限或不完整目录：${scenario}`, async ({ createDirectory, startService }) => {
    const { symlinkSync, linkSync, truncateSync, rmSync, readdirSync, existsSync } = await import('node:fs');
    const root = createDirectory(join(tmpdir(), 'clapgrid-style-boundary-'));
    const outside = createDirectory(join(tmpdir(), 'clapgrid-style-outside-'));
    const source = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), source, { recursive: true });
    let sourceDirectory = source;
    if (scenario === 'symlink') symlinkSync(join(source, 'STYLE.md'), join(source, 'link.md'));
    if (scenario === 'hardlink') linkSync(join(source, 'STYLE.md'), join(source, 'link.md'));
    if (scenario === 'extension') writeFileSync(join(source, 'secret.env'), 'secret');
    if (scenario === 'files') for (let i = 0; i < 256; i++) writeFileSync(join(source, `${i}.js`), '');
    if (scenario === 'bytes') { writeFileSync(join(source, 'large.png'), ''); truncateSync(join(source, 'large.png'), 32 * 1024 * 1024); }
    if (scenario === 'outside') { cpSync(source, join(outside, 'style'), { recursive: true }); sourceDirectory = join(outside, 'style'); }
    if (scenario === 'ancestor') { symlinkSync(source, join(root, 'alias')); sourceDirectory = join(root, 'alias'); }
    if (scenario === 'missing-style') rmSync(join(source, 'STYLE.md'));
    if (scenario === 'missing-lib') rmSync(join(source, 'lib'), { recursive: true });
    if (scenario === 'missing-subtitle') rmSync(join(source, 'lib/subtitle.js'));
    if (scenario === 'missing-example') rmSync(join(source, 'example'), { recursive: true });
    const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
    const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
    const response = await fetch(service.url + '/api/codex/import-style', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceDirectory }) });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/链接|类型|上限|工作空间|STYLE.md|subtitle.js/);
    const styles = join(root, 'project', 'styles'); expect(existsSync(styles) ? readdirSync(styles) : []).toEqual([]);
  });
}

test('MCP 风格导入返回稳定身份，可设置和清空项目风格，页面拒绝旧风格声明', async ({ createDirectory, startService, openConnection }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-style-mcp-'));
  const sourceDirectory = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), sourceDirectory, { recursive: true });
  const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
  const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
  const server = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: '风格测试', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  const imported = await client.callTool({ name: 'clapgrid_import_style', arguments: { sourceDirectory } });
  expect(imported.isError).not.toBe(true); const style = (imported.structuredContent as any).style;
  expect(style.styleId).toMatch(/^[a-f0-9]{64}$/);
  const repeated = await client.callTool({ name: 'clapgrid_import_style', arguments: { sourceDirectory } });
  expect((repeated.structuredContent as any).style).toEqual(style);
  const set = (expected: string | null, styleId: string | null) => client.callTool({
    name: 'clapgrid_set_project_style', arguments: { expected, styleId },
  });
  expect((await set(null, 'a'.repeat(64))).isError).toBe(true);
  const { beginEdit } = await import('../src/shared/client.js');
  const editing = await beginEdit(service.url);
  try {
    const blocked = await set(null, style.styleId);
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain('用户正在编辑');
  } finally { await editing.close(); }
  const selected = await set(null, style.styleId);
  expect(selected.isError, JSON.stringify(selected)).not.toBe(true);
  expect((selected.structuredContent as any).status.snapshot.projectStyle).toEqual({
    styleId: style.styleId, id: 'test-color', version: '1', source: null, summary: null, uses: [],
  });
  expect((await set(null, null)).isError).toBe(true);
  const cleared = await set(style.styleId, null);
  expect((cleared.structuredContent as any).status.snapshot.projectStyle).toBeNull();
  const importedModule = join(root, 'project', 'styles', style.styleId, 'lib/color.js');
  chmodSync(importedModule, 0o644);
  writeFileSync(importedModule, 'export const color = () => "orange";');
  const tampered = await set(null, style.styleId);
  expect(tampered.isError).toBe(true);
  expect(JSON.stringify(tampered.content)).toContain('副本已改变');
  const pageDirectory = join(root, 'page'); mkdirSync(pageDirectory); writeFileSync(join(pageDirectory, 'index.html'), 'page');
  for (const [metadata, status] of [[{ style: 'a'.repeat(64) }, 400], [{ style: '../style' }, 400], [{}, 200], [{ style: style.styleId, extra: true }, 400], [{ style: style.styleId }, 400]] as const) {
    writeFileSync(join(pageDirectory, 'page.json'), JSON.stringify(metadata));
    const response = await fetch(service.url + '/api/codex/import-page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceDirectory: pageDirectory }) });
    expect(response.status, await response.clone().text()).toBe(status);
  }
});

test('旧项目风格重开后保留身份和当前预览，MCP 返回新旧风格的简介和用途', async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 1, true);
  const oldStyle = (await fetch(p.service.url + '/api/status').then(r => r.json())).snapshot.projectStyle;
  const pageId = await p.importPage('window.render = () => {}; window.READY = true;');
  await p.save([fullPage(pageId, p.duration)]);
  const preview = await p.task();
  expect(preview, JSON.stringify(preview)).toMatchObject({ state: 'succeeded', current: true });
  await p.service.close();
  const legacyStyle = { styleId: oldStyle.styleId, id: 'test-color', version: '1', source: null };
  const db = new DatabaseSync(join(p.options.projectDirectory, 'clapgrid.sqlite'));
  try { db.prepare('UPDATE project_style SET value = ? WHERE singleton = 1').run(JSON.stringify(legacyStyle)); }
  finally { db.close(); }

  const service = await startService(p.options);
  const server = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: '风格兼容测试', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  const status = () => client.callTool({ name: 'clapgrid_status', arguments: {} });
  const visual = () => client.callTool({ name: 'clapgrid_visual_context', arguments: { segmentId: p.segmentId } });
  const oldMetadata = { ...legacyStyle, summary: null, uses: [] };
  expect((await status()).structuredContent).toMatchObject({ snapshot: { projectStyle: oldMetadata } });
  expect((await visual()).structuredContent).toMatchObject({ projectStyle: oldMetadata });
  const previews = () => client.callTool({ name: 'clapgrid_visual_previews', arguments: {} });
  expect((await previews()).structuredContent).toMatchObject({ tasks: [{ id: preview.id, state: 'succeeded', current: true }] });

  const stylePath = join(p.styleDirectory, 'STYLE.md');
  writeFileSync(stylePath, readFileSync(stylePath, 'utf8').replace(/^version:.*$/m, '$&\nsummary: "用浅底图示展示数量。"\nuses: ["解释结构 [内部]", \'比较数量\']'));
  const imported = await client.callTool({ name: 'clapgrid_import_style', arguments: { sourceDirectory: p.styleDirectory } });
  expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
  const styleId = (imported.structuredContent as { style: { styleId: string } }).style.styleId;
  const selected = await client.callTool({ name: 'clapgrid_set_project_style', arguments: { expected: legacyStyle.styleId, styleId } });
  expect(selected.isError, JSON.stringify(selected)).not.toBe(true);
  const metadata = { ...legacyStyle, styleId, summary: '用浅底图示展示数量。', uses: ['解释结构 [内部]', '比较数量'] };
  expect((await status()).structuredContent).toMatchObject({ snapshot: { projectStyle: metadata } });
  expect((await visual()).structuredContent).toMatchObject({ projectStyle: metadata });
  expect((await previews()).structuredContent).toMatchObject({ tasks: [{ id: preview.id, current: false }] });
}, 75000);

test('风格导入拒绝无效的简介和用途并提示正确写法', async ({ createDirectory, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-style-metadata-'));
  const sourceDirectory = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), sourceDirectory, { recursive: true });
  const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
  const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
  const stylePath = join(sourceDirectory, 'STYLE.md');
  const original = readFileSync(stylePath, 'utf8');
  for (const declaration of [
    'summary:', 'summary: "  "', 'summary: >\n  多行文本', 'summary: 首行\n  第二行',
    'summary: 简介\nsummary: 重复简介', 'summary: [一组, 短语]',
    'uses: 比较数量', 'uses:\n  - 比较数量', 'uses: [比较数量, ]', 'uses: [" ", 比较数量]',
    'uses: [比较数量, "比较数量"]', 'uses: ["结构, 过程"]', 'uses: [比较数量]\nuses: []',
    'uses: [比较数量] 多余文本]', 'uses: [比较数量 [占比]]', 'uses: [分组: 比较数量]',
  ]) {
    writeFileSync(stylePath, original.replace(/^version:.*$/m, match => `${match}\n${declaration}`));
    const response = await fetch(service.url + '/api/codex/import-style', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceDirectory }) });
    expect(response.status, declaration).toBe(400);
    expect((await response.json()).error, declaration).toContain(declaration.startsWith('summary') ? '正确写法如 summary:' : '正确写法如 uses: [');
  }
});

test('海报接口只提供当前项目风格的完整副本中的海报', async ({ createDirectory, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-style-poster-'));
  const sourceDirectory = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), sourceDirectory, { recursive: true });
  const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
  const project = join(root, 'project');
  const service = await startService({ projectDirectory: project, panelDirectory, port: 0 });
  const { importStyle, setProjectStyle } = await import('../src/shared/client.js');
  const { style: legacy } = await importStyle(service.url, sourceDirectory);
  const bytes = Buffer.from('自定义海报只校验类型与大小');
  writeFileSync(join(sourceDirectory, 'poster.jpg'), bytes);
  const { style: withPoster } = await importStyle(service.url, sourceDirectory);
  const poster = (styleId: string) => fetch(`${service.url}/api/project-style/poster?styleId=${styleId}`);

  expect((await poster(withPoster.styleId)).status).toBe(404);
  await setProjectStyle(service.url, { expected: null, styleId: legacy.styleId });
  expect((await poster(legacy.styleId)).status).toBe(404);
  await setProjectStyle(service.url, { expected: legacy.styleId, styleId: withPoster.styleId });
  const response = await poster(withPoster.styleId);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/jpeg');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect((await poster(legacy.styleId)).status).toBe(404);
  expect((await poster('')).status).toBe(404);

  const modulePath = join(project, 'styles', withPoster.styleId, 'lib/color.js');
  chmodSync(modulePath, 0o644);
  writeFileSync(modulePath, 'export const color = () => "orange";');
  const tampered = await poster(withPoster.styleId);
  expect(tampered.status).toBe(404);
  expect(tampered.headers.get('content-type')).not.toContain('image/');
});

const needsCases = [
  ['needs: [image-generation]', true],
  ['needs: ["image-generation"]', true],
  ["needs: ['image-generation']", true],
  ['needs: []', true],
  ['needs: [webgl]', false],
  ['needs: [image-generation, image-generation]', false],
  ['needs:\n  - image-generation', false],
  ['needs: image-generation', false],
  ['needs: [image-generation', false],
  ['needs: [image-generation, ]', false],
] as const;
for (const [declaration, accepted] of needsCases) {
  test(`风格导入校验 needs 声明：${declaration.replace('\n', '⏎')}`, async ({ createDirectory, startService }) => {
    const { readdirSync, existsSync } = await import('node:fs');
    const root = createDirectory(join(tmpdir(), 'clapgrid-style-needs-'));
    const sourceDirectory = join(root, 'style'); cpSync(resolve('tests/fixtures/style'), sourceDirectory, { recursive: true });
    const stylePath = join(sourceDirectory, 'STYLE.md');
    writeFileSync(stylePath, readFileSync(stylePath, 'utf8').replace(/^version:.*$/m, match => `${match}\n${declaration}`));
    const panelDirectory = join(root, 'panel'); mkdirSync(panelDirectory); writeFileSync(join(panelDirectory, 'index.html'), 'panel');
    const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
    const response = await fetch(service.url + '/api/codex/import-style', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceDirectory }) });
    const styles = join(root, 'project', 'styles');
    if (!accepted) {
      expect(response.status).toBe(400);
      const { error } = await response.json();
      expect(error).toContain('needs');
      expect(error).toContain('image-generation');
      expect(error).toContain('needs: [image-generation]');
      if (declaration.includes('webgl')) expect(error).toContain('不支持的取值：webgl');
      if (declaration.includes('generation, image')) expect(error).toContain('重复');
      expect(existsSync(styles) ? readdirSync(styles) : []).toEqual([]);
      return;
    }
    expect(response.status, await response.clone().text()).toBe(200);
    const { style } = await response.json();
    expect(readFileSync(join(styles, style.styleId, 'STYLE.md'), 'utf8')).toContain(declaration);
  });
}
