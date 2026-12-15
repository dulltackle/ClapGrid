import { test } from './helpers/resource-test.js';
import { beginEdit, connectTable } from '../src/shared/client.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBusinessMcp } from '../src/mcp/server.js';
import type { Segment } from '../src/shared/contracts.js';

test('MCP 设置开口前停顿，拒绝越界、超精度、旧快照和无修改权', async ({ createDirectory, openConnection, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-mcp-pause-'));
  writeFileSync(join(root, 'index.html'), 'ClapGrid');
  const service = await startService({ projectDirectory: root, panelDirectory: root, port: 0 });
  const mcp = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: '停顿测试', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  const modify = (change: object) => client.callTool({ name: 'clapgrid_modify', arguments: { changes: [change] } });
  const query = async () => {
    const result = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'all' } } });
    return (result.structuredContent as { segments: Segment[] }).segments[0]!;
  };

  assert.notEqual((await modify({ kind: 'add', text: '准备开口' })).isError, true);
  const original = await query();
  assert.equal(original.pause, 0);
  assert.notEqual((await modify({ kind: 'pause', expected: original, seconds: 5 })).isError, true);
  const expected = await query();
  assert.equal(expected.pause, 5);

  for (const seconds of [-0.01, 5.01, 1.001]) {
    const rejected = await modify({ kind: 'pause', expected, seconds });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected.content), /最多两位小数/);
  }
  const stale = await modify({ kind: 'pause', expected: original, seconds: 1.29 });
  assert.equal((stale.structuredContent as { summary: { changed: number } }).summary.changed, 1);
  const session = await beginEdit(service.url);
  const occupied = await modify({ kind: 'pause', expected, seconds: 1.29 });
  assert.equal(occupied.isError, true);
  assert.match(JSON.stringify(occupied.content), /用户正在编辑/);
  await session.close();
  assert.equal((await query()).pause, 5);

  assert.notEqual((await modify({ kind: 'pause', expected, seconds: 1.29 })).isError, true);
  assert.equal((await query()).pause, 1.29);
});

test('MCP 修改和查询与面板 HTTP 读取同一服务，服务离线时明确失败', async ({ createDirectory, openConnection, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-mcp-'));
  const panelDirectory = join(root, 'panel');
  mkdirSync(panelDirectory);
  writeFileSync(join(panelDirectory, 'index.html'), 'ClapGrid');
  const service = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0 });
  const mcp = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: 'clapgrid-test', version: '0.1.0' }));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['clapgrid_host_context', 'clapgrid_prepare_panel', 'clapgrid_status', 'clapgrid_modify', 'clapgrid_query_segments', 'clapgrid_prepare_edit', 'clapgrid_process_segments', 'clapgrid_import_subtitle', 'clapgrid_import_page', 'clapgrid_check_page', 'clapgrid_page_frames', 'clapgrid_contact_sheet', 'clapgrid_import_material', 'clapgrid_visual_context', 'clapgrid_preview_segment', 'clapgrid_visual_previews', 'clapgrid_import_video', 'clapgrid_submit_speech', 'clapgrid_submit_speech_batch', 'clapgrid_speech_status', 'clapgrid_set_voice', 'clapgrid_export_settings', 'clapgrid_set_export_settings', 'clapgrid_set_background_music', 'clapgrid_submit_export', 'clapgrid_export_status', 'clapgrid_cancel_export']);
  const saved = await client.callTool({ name: 'clapgrid_modify', arguments: {
    changes: [{ kind: 'add', text: 'MCP 读取已保存文案' }],
  } });
  assert.notEqual(saved.isError, true);
  const status = (saved.structuredContent as { status: unknown }).status;
  const result = await client.callTool({ name: 'clapgrid_status', arguments: {} });
  assert.deepEqual(result.structuredContent, status);
  assert.doesNotMatch(JSON.stringify(status), /projectStyle/);
  assert.deepEqual(await (await fetch(`${service.url}/api/status`)).json(), status);
  const queried = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'query', textContains: 'MCP' } } });
  assert.notEqual(queried.isError, true);
  const segments = (queried.structuredContent as { segments: { id: string }[] }).segments;
  assert.equal(segments.length, 1);
  const noSelection = await client.callTool({ name: 'clapgrid_process_segments', arguments: {
    scope: { kind: 'selected' }, expected: segments, action: { kind: 'delete' },
  } });
  assert.equal(noSelection.isError, true);
  assert.match(JSON.stringify(noSelection.content), /无可用选择/);
  assert.doesNotMatch(JSON.stringify(tools), /visualNote|画面说明/);
  assert.doesNotMatch(JSON.stringify(queried.structuredContent), /visualNote/);
  for (const change of [
    { kind: 'add', text: '新增', visualNote: '已退役' },
    { kind: 'edit', expected: segments[0], text: '新文案', visualNote: '已退役' },
    { kind: 'delete', expected: { ...segments[0], visualNote: '已退役' } },
  ]) {
    const rejected = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [change] } });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected.content), /visualNote/);
  }
  const rejectedScope = await client.callTool({ name: 'clapgrid_process_segments', arguments: {
    scope: { kind: 'ids', ids: [segments[0]!.id] }, expected: segments,
    action: { kind: 'edit', text: '新文案', visualNote: '已退役' },
  } });
  assert.equal(rejectedScope.isError, true);
  const edited = await client.callTool({ name: 'clapgrid_process_segments', arguments: {
    scope: { kind: 'ids', ids: [segments[0]!.id] }, expected: segments, action: { kind: 'edit', text: '按明确身份修改' },
  } });
  assert.notEqual(edited.isError, true);
  const stale = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [{ kind: 'edit', expected: segments[0], text: '过时文案' }] } });
  assert.equal((stale.structuredContent as any).results[0].outcome, 'changed');
  const table = await connectTable(service.url);
  await table.select([segments[0]!.id]);
  const selected = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'selected' } } });
  const selection = selected.structuredContent as { segments: { id: string }[]; availability: string };
  assert.equal(selection.availability, 'available');
  assert.deepEqual(selection.segments.map(s => s.id), [segments[0]!.id]);
  const processed = await client.callTool({ name: 'clapgrid_process_segments', arguments: {
    scope: { kind: 'selected' }, expected: selection.segments, action: { kind: 'edit', text: 'MCP 当前勾选' },
  } });
  assert.notEqual(processed.isError, true);
  await table.close();
  const disconnected = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'selected' } } });
  assert.equal((disconnected.structuredContent as { availability: string }).availability, 'unavailable');
  const pasted = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [{ kind: 'paste', text: '\n新增乙\n \n新增丙\n' }] } });
  assert.notEqual(pasted.isError, true);
  const all = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'all' } } });
  const before = (all.structuredContent as { segments: { id: string; text: string }[] }).segments;
  assert.deepEqual(before.map(s => s.text), ['MCP 当前勾选', '新增乙', '新增丙']);
  const ids = before.map(s => s.id);
  const reordered = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [{ kind: 'reorder', expectedIds: ids, ids: [...ids].reverse() }] } });
  assert.notEqual(reordered.isError, true);
  const afterReorder = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'all' } } });
  const after = (afterReorder.structuredContent as { segments: { id: string; text: string; order: number }[] }).segments;
  assert.deepEqual(after.map(s => [s.text, s.order]), [['新增丙', 1], ['新增乙', 2], ['MCP 当前勾选', 3]]);
  const deleted = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [{ kind: 'delete', expected: after[0] }] } });
  assert.notEqual(deleted.isError, true);
  const remaining = await client.callTool({ name: 'clapgrid_query_segments', arguments: { scope: { kind: 'all' } } });
  assert.deepEqual((remaining.structuredContent as { segments: { text: string }[] }).segments.map(s => s.text), ['新增乙', 'MCP 当前勾选']);
  const session = await beginEdit(service.url);
  const duringEdit = await client.callTool({ name: 'clapgrid_status', arguments: {} });
  assert.deepEqual((duringEdit.structuredContent as { modification: unknown }).modification, { owner: 'user' });
  const rejected = await client.callTool({ name: 'clapgrid_modify', arguments: { changes: [{ kind: 'add', text: '冲突' }] } });
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected.content), /用户正在编辑/);
  await session.close();
  await service.close(); const offline = await client.callTool({ name: 'clapgrid_status', arguments: {} });
  assert.equal(offline.isError, true);
  assert.match(JSON.stringify(offline.content), /服务不可用/);
});

test('宿主诊断在未声明 roots 时明确未知，不把 MCP 工作目录当作工作空间', async ({ openConnection }) => {
  const mcp = openConnection(() => createBusinessMcp('http://127.0.0.1:1'));
  const client = openConnection(() => new Client({ name: 'host-without-roots', version: '1.0.0', description: '不得回显', websiteUrl: 'https://example.com/?secret=不得回显' }));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport); await client.connect(clientTransport);
  const result = await client.callTool({ name: 'clapgrid_host_context', arguments: {}, _meta: { secret: '不得回显' } });
  assert.notEqual(result.isError, true);
  const context = result.structuredContent as Record<string, any>;
  assert.equal(context.roots.state, 'unsupported');
  assert.equal(context.workspace, null);
  assert.deepEqual(context.client, { name: 'host-without-roots', version: '1.0.0' });
  assert.equal(context.requestMetaKeys, undefined);
  assert.deepEqual(context.buildIdentity, { schemaVersion: 1, state: 'unknown' });
  assert.equal(JSON.stringify(result).includes('不得回显'), false);
  assert.equal(context.bindingReady, false);
});

test('宿主诊断查询 roots 并观测变更，但不把根列表推断为当前对话绑定', async ({ openConnection }) => {
  const { ListRootsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const mcp = openConnection(() => createBusinessMcp('http://127.0.0.1:1'));
  const client = openConnection(() => new Client({ name: 'host-with-roots', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } }));

  let roots = [{ uri: 'file:///workspace/first', name: '第一个工作空间', _meta: { secret: '不得回显' } }];
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport); await client.connect(clientTransport);
  const first = (await client.callTool({ name: 'clapgrid_host_context', arguments: {} })).structuredContent as Record<string, any>;
  assert.deepEqual(first.roots, {
    state: 'available', listChanged: true, changeNotifications: 0,
    entries: [{ uri: 'file:///workspace/first', name: '第一个工作空间' }],
  });
  assert.equal(first.workspace, null);
  roots = [];
  await client.sendRootsListChanged();
  const second = (await client.callTool({ name: 'clapgrid_host_context', arguments: {} })).structuredContent as Record<string, any>;
  assert.deepEqual(second.roots.entries, []);
  assert.equal(second.roots.changeNotifications, 1);
  assert.equal(second.bindingReady, false);
  client.setRequestHandler(ListRootsRequestSchema, async () => { throw new Error('secret'); });
  const failed = await client.callTool({ name: 'clapgrid_host_context', arguments: {} });
  const failedContext = failed.structuredContent as Record<string, any>;
  assert.equal(failedContext.roots.state, 'unavailable');
  assert.equal(failedContext.workspace, null);
  assert.equal(JSON.stringify(failed).includes('secret'), false);
});

test('MCP 导入保留两级派生来源、独立素材身份，并拒绝无效声明', async ({ createDirectory, execBytes, openConnection, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-derivation-'));
  const sourcePath = join(root, 'original.png');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32', '-frames:v', '1', sourcePath]);
  const panelDirectory = join(root, 'panel');
  mkdirSync(panelDirectory);
  writeFileSync(join(panelDirectory, 'index.html'), 'ClapGrid');
  const options = { projectDirectory: join(root, 'project'), panelDirectory, port: 0 };
  const service = await startService(options);
  const mcp = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: 'derivation-test', version: '1.0.0' }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);

  const importImage = (derivation?: Record<string, unknown>) => client.callTool({
    name: 'clapgrid_import_material', arguments: { sourcePath, ...(derivation && { derivation }) },
  });
  const readAsset = (result: Awaited<ReturnType<typeof importImage>>) => {
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.structuredContent as { asset: import('../src/shared/contracts.js').VideoAsset }).asset;
  };
  const original = readAsset(await importImage());
  assert.equal('derivation' in original, false);
  const matte = { inputs: [original.id], method: 'matte', executor: 'codex-imagegen', model: 'gpt-image-2', prompt: '提取主体' };
  const before = Date.now();
  const cutout = readAsset(await importImage(matte));
  const edit = { ...matte, inputs: [cutout.id], method: 'edit', prompt: '画成水彩插图' };
  const illustration = readAsset(await importImage(edit));
  assert.equal(new Set([original.id, cutout.id, illustration.id]).size, 3);

  for (const invalid of [{ ...matte, inputs: [crypto.randomUUID()] }, { ...matte, method: 'unknown' }]) {
    assert.equal((await importImage(invalid)).isError, true);
  }
  const status = await client.callTool({ name: 'clapgrid_status', arguments: {} });
  const { snapshot } = status.structuredContent as unknown as import('../src/shared/contracts.js').ServiceStatus;
  const verifyChain = (assets: typeof snapshot.assets) => {
    assert.equal(assets.length, 3);
    const byId = new Map(assets.map(asset => [asset.id, asset]));
    const last = byId.get(illustration.id)!;
    const middle = byId.get(last.derivation!.inputs[0]!)!;
    assert.deepEqual(byId.get(middle.derivation!.inputs[0]!), original);
    for (const [asset, declaration] of [[last, edit], [middle, matte]] as const) {
      const { createdAt, ...recorded } = asset.derivation!;
      assert.deepEqual(recorded, declaration);
      assert.ok(Date.parse(createdAt) >= before && Date.parse(createdAt) <= Date.now());
    }
  };
  verifyChain(snapshot.assets);
  await service.close();
  const reopened = await startService(options);
  const { queryStatus } = await import('../src/shared/client.js');
  verifyChain((await queryStatus(reopened.url)).snapshot.assets);
});

test('MCP 在勾选范围复用字幕模块，单段关闭、全片恢复默认，重开保留选择', async ({ createDirectory, openConnection, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-subtitles-'));
  const options = { projectDirectory: join(root, 'project'), panelDirectory: root, port: 0 };
  writeFileSync(join(root, 'index.html'), 'ClapGrid');
  const service = await startService(options);
  const mcp = openConnection(() => createBusinessMcp(service.url));
  const client = openConnection(() => new Client({ name: '字幕测试', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent as Record<string, unknown>;
  }
  const segments = async () => (await call('clapgrid_query_segments', { scope: { kind: 'all' } })).segments as Segment[];
  await call('clapgrid_modify', { changes: [{ kind: 'paste', text: '甲\n乙\n丙' }] });
  const initial = await segments();
  const defaults = { mode: 'default' };
  assert.deepEqual(initial.map(s => s.subtitle), [defaults, defaults, defaults]);
  const sourceDirectory = join(root, 'captions');
  mkdirSync(sourceDirectory);
  writeFileSync(join(sourceDirectory, 'subtitle.js'), 'export const subtitleRegion={x:0,y:900,width:1800,height:100}; export function drawSubtitle(){}');
  const { moduleId } = (await call('clapgrid_import_subtitle', { sourceDirectory })).subtitle as { moduleId: string };
  const custom = { mode: 'custom', moduleId };
  const table = await connectTable(service.url);
  await table.select([initial[0]!.id, initial[2]!.id]);
  await call('clapgrid_process_segments', { scope: { kind: 'selected' }, expected: initial, action: { kind: 'subtitle', subtitle: custom } });
  await table.close();
  assert.deepEqual((await segments()).map(s => s.subtitle), [custom, defaults, custom]);
  const disable = (expected: Segment) => call('clapgrid_modify', { changes: [{ kind: 'subtitle', expected, subtitle: { mode: 'off' } }] });
  assert.deepEqual((await disable(initial[0]!)).summary, { applied: 0, changed: 1, deleted: 0, failed: 0 });
  await call('clapgrid_process_segments', { scope: { kind: 'all' }, expected: await segments(), action: { kind: 'subtitle', subtitle: defaults } });
  assert.deepEqual(await segments(), initial);
  await disable(initial[1]!);
  await service.close();
  const reopened = await startService(options);
  const { snapshot } = await fetch(reopened.url + '/api/status').then(r => r.json());
  assert.deepEqual(snapshot.segments.map((s: Segment) => s.subtitle), [defaults, { mode: 'off' }, defaults]);
});
