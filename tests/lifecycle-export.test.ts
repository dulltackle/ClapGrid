import { dependencyView } from './helpers/temporary-repository.js';
import { test } from './helpers/resource-test.js';
import { exportState } from './helpers/export-state.js';
import { vi, expect } from 'vitest';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { copyFileSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { serviceProcess, waitForServiceExit } from './helpers/service-exit.js';
import { panelClient, queryStatus, queryExports, modifyBatch, connectTable, querySpeech } from '../src/shared/client.js';

const { ownerAlive, processIdentity } = await import(new URL('./helpers/product-process.mjs', import.meta.url).href);

test('真实媒体导出跨客户端重开，服务崩溃后先停止旧媒体再清理，保留成片并从最新输入重新导出', { timeout: 120000 }, async ({ connectMcp: connectOwnedMcp, createDirectory, execBytes, execCommand, openBusiness, ownProcess, skip }) => {
  if (process.platform !== 'linux') skip('此验证需要 Linux 运行环境');
  const root = createDirectory(join(tmpdir(), 'clapgrid-crash-'));
  const workspace = join(root, 'workspace'); const otherWorkspace = join(root, 'other'); mkdirSync(otherWorkspace);
  const directory = join(workspace, 'clapgrid'); const video = join(root, 'video.mp4'); const audio = join(root, 'voice.mp3');
  (await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x96:d=1', '-c:v', 'libx264', video]));
  (await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-ar', '24000', audio]));
  const payload = readFileSync(audio).toString('base64');
  const business = openBusiness(directory, { key: () => 'test', configPath: 'test', fetch: (async () => new Response(`data: {"code":0,"data":"${payload}"}\n\ndata: {"code":20000000}\n\n`)) as typeof fetch });
  try {
    const token = business.acquire('codex');
    const segment = business.addSegment('崩溃恢复验证', token).segments[0]!;
    const asset = await business.importVideo(token, { sourcePath: video });
    await business.modifyBatch(token, { changes: [{ kind: 'video', expected: segment, assetId: asset.id, start: 0 }] });
    const expected = business.getSnapshot().exportSettings;
    await business.setExportSettings(token, { expected, settings: { ...expected } });
    business.release(token);
    business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await vi.waitFor(async () => { const value = await (async () => business.getSpeechStatus())(); assert.ok((value => !value.locked)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
    const context = await business.getVisualContext(segment.id);
    const compositionToken = business.acquire('codex');
    try { await business.modifyBatch(compositionToken, { changes: [{ kind: 'composition', expected: context.segment, plan: { duration: context.duration, layers: [{ assetId: asset.id, role: 'background', from: 0, to: context.duration, start: 0, x: 0, y: 0, width: 1, height: 1, z: 0 }] } }] }); }
    finally { business.release(compositionToken); }
  } finally { await business.close(); }
  dependencyView(root, resolve('node_modules'));
  const dist = join(root, 'dist'); mkdirSync(join(dist, 'panel'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}'); writeFileSync(join(dist, 'panel', 'index.html'), 'ClapGrid');
  await build({ entryPoints: ['src/runtime.ts', 'src/service/main.ts', 'src/business/media-worker.ts', 'src/business/page-render-worker.ts', 'src/mcp/main.ts'], outbase: 'src', outdir: dist,
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['vite', 'playwright-core'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
  copyFileSync('src/business/default-subtitle.mjs', join(dist, 'business/default-subtitle.mjs'));
  const thread = randomUUID(); const otherThread = randomUUID(); const hostState = join(root, 'host.json');
  const setWorkspace = (current: string) => writeFileSync(hostState, JSON.stringify({ [thread]: current, [otherThread]: workspace }));
  setWorkspace(workspace);
  const host = join(root, 'host.cjs');
  writeFileSync(host, `#!/usr/bin/env node\nconst fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.method==='initialize')console.log(JSON.stringify({id:r.id,result:{}}));if(r.method==='thread/read')console.log(JSON.stringify({id:r.id,result:{thread:{id:r.params.threadId,cwd:JSON.parse(fs.readFileSync(${JSON.stringify(hostState)},'utf8'))[r.params.threadId]}}}));});`, { mode: 0o700 });
  const env = { ...process.env, CLAPGRID_CODEX_BIN: host };
  const owners = new Map<number, ReturnType<typeof serviceProcess>>();
  const remember = (pid: number) => { const owner = serviceProcess(pid); owners.set(pid, owner); ownProcess(() => owner); };
  const signalOwned = (pid: number, signal: NodeJS.Signals) => {
    const owner = owners.get(pid);
    if (!owner) throw new Error(`进程 ${pid} 未登记，保留现场`);
    const state = ownerAlive(owner);
    if (state === false) return;
    if (state !== true) throw new Error(`进程 ${pid} 出生身份不明，保留现场`);
    process.kill(pid, signal);
  };
  const pids: number[] = []; const residualMedia: number[] = []; const clients: Client[] = [];
  let url = '';
  const start = async (id = thread) => {
    const status = JSON.parse((await execCommand(process.execPath, [join(dist, 'runtime.js'), 'open', '--workspace', workspace, '--thread', id], { env })).stdout);
    remember(status.pid); pids.push(status.pid); if (id === thread) url = status.url;
    return { status, url: status.url as string };
  };
  const connectMcp = async () => {
    const client = new Client({ name: 'lifecycle-regression', version: '1' }); clients.push(client);
    await connectOwnedMcp(client, new StdioClientTransport({ command: process.execPath, args: [join(dist, 'mcp/main.js')], env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) }));
    return client;
  };
  const mcpExports = async (client: Client, id = thread) => {
    const response = await client.callTool({ name: 'clapgrid_export_status', arguments: {}, _meta: { threadId: id } });
    assert.notEqual(response.isError, true);
    return response.structuredContent as import('../src/shared/contracts.js').ExportTasksStatus;
  };
  const kill = async (pid: number) => {
    signalOwned(pid, 'SIGKILL');
    await waitForServiceExit(owners.get(pid)!, { timeoutMs: 60000, intervalMs: 25 });
  };

  const first = await start();
  let client = await connectMcp();
  const panel = await connectTable(url);
  const accepted = await panelClient(url).submitExport();
  await panel.close(); await client.close();
  const reopened = await start(otherThread);
  assert.equal(reopened.status.instanceId, first.status.instanceId);
  client = await connectMcp();
  assert.equal((await mcpExports(client, otherThread)).tasks[0]!.id, accepted.id);
  assert.equal((await panelClient(url).submitExport()).id, accepted.id);
  assert.equal((await queryStatus(url)).taskLocked, true);
  const complete = await vi.waitFor(async () => { const value = await (() => queryExports(url))(); assert.ok((value => !value.locked)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
  const output = complete.tasks.find(task => task.id === accepted.id)!;
  assert.equal(output.state, 'succeeded', JSON.stringify(output));
  const original = readFileSync(output.output!.path);
  const shared = (await mcpExports(client, otherThread)).tasks.find(task => task.id === accepted.id)!;
  assert.equal(shared.state, 'succeeded');
  assert.equal(shared.output!.path, output.output!.path);
  assert.deepEqual(Buffer.from(await (await fetch(new URL(shared.output!.url, reopened.url))).arrayBuffer()), original);
  const speech = await querySpeech(url);
  const originalAudio = Buffer.from(await (await fetch(new URL(speech.audio[0]!.url, url))).arrayBuffer());
  const next = await panelClient(url).submitExport();
  await exportState(() => queryExports(url), next.id, 'rendering');
  // 从操作系统观察本次真实 FFmpeg，重开解锁时它必须已停止。
  const descendants = (pid: number): number[] => {
    const parent = owners.get(pid);
    if (ownerAlive(parent) !== true) return [];
    const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
    return children.flatMap(child => {
      // 只从本次活跃父进程的真实亲子边登记；marker裸PID不能建立拥有权。
      try {
        const identity = processIdentity(child);
        if (!identity) return [];
        const stat = readFileSync(`/proc/${child}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(fields[1]) !== pid || ownerAlive(parent) !== true || ownerAlive(identity) !== true) return [];
        owners.set(child, identity); ownProcess(() => identity);
        return [child, ...descendants(child)];
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    });
  };
  const mediaPids = await vi.waitFor(async () => { const value = await (async () => descendants(first.status.pid).filter(pid => {
    try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'ffmpeg'; } catch { return false; }
  }))(); assert.ok((value => value.length > 0)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
  residualMedia.push(...mediaPids);
  for (const pid of mediaPids) signalOwned(pid, 'SIGSTOP');
  const oldUrl = url;
  setWorkspace(otherWorkspace);
  assert.equal((await fetch(`${oldUrl}/api/status`)).status, 409);
  assert.equal((await queryStatus(reopened.url)).taskLocked, true);
  assert.equal((await mcpExports(client, otherThread)).tasks.find(task => task.id === next.id)!.state, 'rendering');
  setWorkspace(workspace);
  assert.equal((await fetch(`${oldUrl}/api/status`)).status, 409, '回到原目录不能复活旧绑定');
  const returned = await start();
  assert.equal(returned.status.instanceId, first.status.instanceId);
  assert.equal((await queryExports(url)).tasks.find(task => task.id === next.id)!.state, 'rendering');
  signalOwned(first.status.pid, 'SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await queryStatus(url)).instanceId, first.status.instanceId);
  assert.equal((await queryStatus(url)).taskLocked, true);
  for (const pid of mediaPids) signalOwned(pid, 'SIGCONT');
  const previousBinding = url;
  await kill(first.status.pid);
  const second = await start();
  assert.equal(second.status.snapshot.project.id, first.status.snapshot.project.id);
  assert.notEqual(second.status.instanceId, first.status.instanceId);
  assert.equal((await fetch(new URL(url).origin + new URL(previousBinding).pathname + '/api/status')).status, 409);
  const recovered = await vi.waitFor(async () => { const value = await (() => queryExports(url))(); assert.ok((value => !value.locked)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
  for (const pid of mediaPids) {
    let alive = false;
    try { alive = !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.startsWith('Z'); } catch { /* 已回收。 */ }
    assert.equal(alive, false, `重开解锁时旧媒体进程 ${pid} 仍存活`);
  }
  assert.equal(recovered.tasks.find(task => task.id === next.id)!.state, 'interrupted');
  assert.equal(recovered.tasks.length, 2, '恢复不能自动重新导出');
  assert.deepEqual((await mcpExports(client)).tasks, recovered.tasks);
  const savedSpeech = await querySpeech(url);
  assert.deepEqual(savedSpeech.tasks, speech.tasks);
  assert.deepEqual(Buffer.from(await (await fetch(new URL(savedSpeech.audio[0]!.url, url))).arrayBuffer()), originalAudio);
  assert.deepEqual(Buffer.from(await (await fetch(new URL(recovered.tasks[0]!.output!.url, url))).arrayBuffer()), original);
  assert.deepEqual(readFileSync(output.output!.path), original);
  assert.equal(existsSync(join(directory, 'exports', `.work-${next.id}`)), false);
  assert.deepEqual(readdirSync(join(directory, 'exports')), [output.output!.path.split('/').at(-1)]);
  const segment = second.status.snapshot.segments[0]!;
  await modifyBatch(url, { changes: [{ kind: 'edit', expected: segment, text: '最新输入需要更新配音' }] });
  const retry = await panelClient(url).submitExport();
  const retried = await vi.waitFor(async () => { const value = await (() => queryExports(url))(); assert.ok((value => !value.locked)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
  const failed = retried.tasks.find(task => task.id === retry.id)!;
  assert.equal(failed.state, 'failed');
  assert.ok(failed.issues.some(issue => /配音待更新/.test(issue.message)));
  assert.deepEqual(readFileSync(output.output!.path), original);
  const current = (await queryStatus(url)).snapshot.segments[0]!;
  await modifyBatch(url, { changes: [{ kind: 'edit', expected: current, text: segment.text }] });
  const guarded = await panelClient(url).submitExport();
  await exportState(() => queryExports(url), guarded.id, 'rendering');
  const active = await vi.waitFor(async () => { const value = await (async () => descendants(second.status.pid).filter(pid => {
    try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'ffmpeg'; } catch { return false; }
  }))(); assert.ok((value => value.length > 0)(value), JSON.stringify(value)); return value; }, { timeout: 60000, interval: 20 });
  residualMedia.push(...active);
  for (const pid of active) signalOwned(pid, 'SIGSTOP');
  const guardianPid = Number(readFileSync(join(directory, 'media-active.json'), 'utf8').match(/"guardianPid":(\d+)/)![1]);
  if (!owners.has(guardianPid)) throw new Error('媒体守护进程缺少原亲子拥有者登记，保留现场');
  signalOwned(guardianPid, 'SIGKILL');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await queryStatus(url)).taskLocked, true);
  assert.equal(existsSync(join(directory, 'exports', `.work-${guarded.id}`)), true);
  await kill(second.status.pid);
  await assert.rejects(start(), /服务启动未确认/);
  assert.match(readFileSync(join(directory, 'service.log'), 'utf8'), /尚未确认子进程终止/);
  assert.equal(existsSync(join(directory, 'exports', `.work-${guarded.id}`)), true);
  assert.deepEqual(readFileSync(output.output!.path), original);
});
