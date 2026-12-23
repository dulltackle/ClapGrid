import { test, type ResourceFixtures } from './helpers/resource-test.js';
import { expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, renameSync, unlinkSync, mkdirSync, cpSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectTable, beginEdit } from '../src/shared/client.js';
import { dependencyView } from './helpers/temporary-repository.js';
import { serviceProcess, waitForServiceExit } from './helpers/service-exit.js';

const repo = resolve('.');
const thread = '00000000-0000-4000-8000-000000000079';

async function setup({ createDirectory, execCommand, ownService }: Pick<ResourceFixtures, 'createDirectory' | 'execCommand' | 'ownService'>) {
  const root = createDirectory(join(tmpdir(), 'clapgrid-panel-release-'));
  let stopOwnedServices: (() => Promise<void>) | undefined;

  ownService(() => ({ close: () => stopOwnedServices?.() }));
  const source = join(root, 'source'), workspace = join(root, 'workspace');
  mkdirSync(source); mkdirSync(workspace);
  for (const name of ['src', 'plugins', 'LICENSE', 'package.json', 'package-lock.json']) cpSync(join(repo, name), join(source, name), { recursive: true });
  dependencyView(source, join(repo, 'node_modules'));
  mkdirSync(join(source, 'dist/panel/assets'), { recursive: true });
  mkdirSync(join(source, 'dist/panel/.vite'));
  writeFileSync(join(source, 'dist/panel/.vite/license.json'), '[]');
  const build = async (label: string, directoryName = label) => {
    writeFileSync(join(source, 'dist/panel/index.html'), `<html><script src="/assets/main.js"></script>${label}</html>`);
    writeFileSync(join(source, 'dist/panel/assets/main.js'), label);
    writeFileSync(join(source, 'dist/panel/assets/theme.css'), 'body{background:url(/assets/background.png)}');
    await execCommand(process.execPath, [join(repo, 'scripts/build-plugin.mjs')], { cwd: source });
    const directory = join(root, directoryName); cpSync(join(source, 'dist/plugin/clapgrid'), directory, { recursive: true });
    return { directory, identity: JSON.parse(readFileSync(join(directory, 'build-identity.json'), 'utf8')) };
  };
  const old = await build('old'), next = await build('next');
  assert.equal(old.identity.runtimeFingerprint, next.identity.runtimeFingerprint);
  const host = join(root, 'host.cjs');
  writeFileSync(host, `#!/usr/bin/env node\nrequire('node:readline').createInterface({input:process.stdin}).on('line',l=>{const r=JSON.parse(l);if(r.method==='initialize')console.log(JSON.stringify({id:r.id,result:{}}));if(r.method==='thread/read')console.log(JSON.stringify({id:r.id,result:{thread:{id:${JSON.stringify(thread)},cwd:${JSON.stringify(workspace)}}}}));});`, { mode: 0o700 });
  const env = { ...process.env, CLAPGRID_CODEX_BIN: host, XDG_DATA_HOME: join(root, 'data') };
  const ownedServices = new Map<string, ReturnType<typeof serviceProcess>>();
  const runtime = async (action: string, preload?: string) => { const result = JSON.parse((await execCommand(process.execPath, [join(old.directory, 'dist/runtime.js'), action, '--workspace', workspace, '--thread', thread], { env: preload ? { ...env, NODE_OPTIONS: '--require=' + preload } : env })).stdout); if (result.pid && result.pid !== process.pid && !ownedServices.has(result.instanceId)) ownedServices.set(result.instanceId, serviceProcess(result.pid)); return result; };
  stopOwnedServices = async () => {
    if (!ownedServices.size) return;
    await runtime('workspace-status'); await runtime('workspace-stop');
    await Promise.all([...ownedServices.values()].map(identity => waitForServiceExit(identity)));
  };
  const gate = join(root, 'gate.cjs');
  writeFileSync(gate, `
    const fs = require('node:fs'), read = fs.promises.readFile;
    fs.promises.readFile = async (file, ...args) => {
      if (file === ${JSON.stringify(join(next.directory, 'build-identity.json'))} && fs.existsSync(__dirname + '/pause')) {
        fs.writeFileSync(__dirname + '/reading', '');
        while (fs.existsSync(__dirname + '/pause')) await require('node:timers/promises').setTimeout(10);
      }
      return read(file, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const before = await runtime('open', gate);
  const status = () => fetch(`${before.url}/api/status`).then(response => response.json());
  const post = async (path: string, input: unknown) => {
    const response = await fetch(`${before.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    return { ok: response.ok, body: await response.json() };
  };
  const base = { instanceId: before.instanceId, projectId: before.snapshot.project.id, expectedPanelFingerprint: old.identity.panelFingerprint };
  const update = async (extra: object = {}) => post('/api/panel-release', { ...base, requestId: randomUUID(), expectedSequence: (await status()).panelSequence, packageDirectory: next.directory, ...extra });
  const recover = (requestId: string, expectedSequence: number) => post('/api/panel-release', { ...base, requestId, expectedSequence, recover: 'rollback' });
  const market = join(root, 'market'), cache = join(root, 'cache');
  const marketSource = join(market, 'plugins/clapgrid');
  mkdirSync(join(market, '.agents/plugins'), { recursive: true });
  cpSync(old.directory, marketSource, { recursive: true });
  cpSync(old.directory, join(cache, 'personal/clapgrid', old.identity.version), { recursive: true });
  writeFileSync(join(market, '.agents/plugins/marketplace.json'), JSON.stringify({ name: 'personal', plugins: [{ name: 'clapgrid', source: { source: 'local', path: './plugins/clapgrid' } }] }));
  const installer = join(root, 'installer.cjs');
  writeFileSync(installer, `#!/usr/bin/env node\nconst fs=require('node:fs'),p=require('node:path');const src=${JSON.stringify(marketSource)};const version=JSON.parse(fs.readFileSync(p.join(src,'.codex-plugin/plugin.json'))).version;const dst=p.join(${JSON.stringify(cache)},'personal/clapgrid',version);fs.mkdirSync(dst,{recursive:true});fs.cpSync(src,dst,{recursive:true});console.log('{}');`, { mode: 0o700 });
  const args = [join(repo, 'scripts/update-plugin.mjs'), '--package', next.directory, '--marketplace-root', market, '--cache-root', cache, '--workspace', workspace, '--thread', thread, '--installer', installer, '--backup-root', join(root, 'backups')];

  const receiptPath = join(root, 'data/clapgrid/plugin-update.json');
  const destination = join(cache, 'personal/clapgrid', next.identity.version);
  const inject = (code: string) => {
    const preload = join(root, randomUUID() + '.mjs');
    writeFileSync(preload, code);
    return ['--import', preload, ...args];
  };
  return { root, source, build, base, workspace, env, old, next, runtime, before, status, post, update, recover, marketSource, cache, args, inject, receiptPath, destination };
}

const truncate = `
  const send = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await send(url, options);
    if (!String(url).endsWith('/api/panel-release') || JSON.parse(options.body).recover) return response;
    return new Response((await response.text()).slice(0, -1));
  };
`;

test('面板已切换但响应截断时，命令失败并恢复原面板、市场源、缓存及收据', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, old, before, status, marketSource, destination, receiptPath } = await setup({ createDirectory, execCommand, ownService });
  const result = await command(process.execPath, inject(truncate), { env });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).rollback, 'restored');
  assert.deepEqual((await status()).activePanelIdentity, old.identity);
  assert.match(await (await fetch(before.url)).text(), /old/);
  assert.deepEqual(JSON.parse(readFileSync(join(marketSource, 'build-identity.json'), 'utf8')), old.identity);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(receiptPath), false);
});

test('纯面板发布保留服务实例、项目、绑定和旧资源，忙碌及未知面板阻止切换，失败可回滚', { timeout: 60000 }, async ({ connectMcp, createDirectory, execCommand, openConnection, ownService }) => {
  const { root, workspace, env, old, next, runtime, before, status, post, update, recover, cache, args } = await setup({ createDirectory, execCommand, ownService });
  const table = await openConnection(() => connectTable(before.url));

  assert.equal((await update()).body.outcome, 'pending', '未知客户端状态不能默认为空闲');
  await post('/api/panel-activity', { tableId: table.tableId, busy: true });
  assert.equal((await update()).body.outcome, 'pending', '播放或本地草稿阻止切换');
  await post('/api/panel-activity', { tableId: table.tableId, busy: false });
  const edit = await beginEdit(before.url);
  assert.equal((await update()).body.outcome, 'pending', '服务修改租约阻止切换');
  await edit.close(); await edit.closed;
  const escape = join(root, 'escape'); symlinkSync(next.directory, escape);
  assert.equal((await update({ packageDirectory: escape })).ok, false);
  assert.equal((await update({ packageDirectory: join(workspace, 'clapgrid') })).ok, false);
  const disguised = join(workspace, 'clapgrid/..release'); cpSync(next.directory, disguised, { recursive: true });
  assert.equal((await update({ packageDirectory: disguised })).ok, false, '以双点开头的普通子目录仍属于项目内部');
  assert.equal((await update({ instanceId: '00000000-0000-4000-8000-000000000099' })).ok, false);
  const applied = await update();
  assert.equal(applied.body.outcome, 'applied');
  const after = await status();
  assert.equal(after.instanceId, before.instanceId);
  assert.equal(after.snapshot.project.id, before.snapshot.project.id);
  assert.equal(after.buildIdentity.contentFingerprint, old.identity.contentFingerprint, '进程身份如实保持旧包');
  assert.equal(after.activePanelIdentity.contentFingerprint, next.identity.contentFingerprint);
  assert.match(await (await fetch(before.url)).text(), new RegExp(`/panel-release/${next.identity.panelFingerprint.slice(7)}/assets/main.js`));
  assert.equal(await (await fetch(`${before.url}/panel-release/${old.identity.panelFingerprint.slice(7)}/assets/main.js`)).text(), 'old');
  assert.equal(await (await fetch(`${before.url}/panel-release/${next.identity.panelFingerprint.slice(7)}/assets/main.js`)).text(), 'next');
  assert.match(await (await fetch(`${before.url}/panel-release/${old.identity.panelFingerprint.slice(7)}/assets/theme.css`)).text(), new RegExp(`/panel-release/${old.identity.panelFingerprint.slice(7)}/assets/background.png`), 'CSS内部资源也固定旧代次');
  const rollback = await recover(applied.body.requestId, before.panelSequence);
  assert.equal(rollback.body.outcome, 'restored');
  assert.equal((await status()).activePanelIdentity.contentFingerprint, old.identity.contentFingerprint);
  assert.equal((await update({ expectedPanelFingerprint: next.identity.panelFingerprint })).ok, false, '并发旧代次禁止覆盖');
  await table.close();
  const held = await beginEdit(before.url);
  const pending = JSON.parse((await execCommand(process.execPath, args, { env })).stdout);
  assert.equal(pending.panel, 'pending');
  assert.equal(pending.installed, 'unchanged');
  await held.close(); await held.closed;
  const updated = JSON.parse((await execCommand(process.execPath, args, { env })).stdout);
  assert.equal(updated.mode, 'panel'); assert.equal(updated.panel, 'applied');
  assert.equal(updated.host, 'kept'); assert.equal(updated.complete, false, '安装与应用不能冒充实际浏览器验收');
  assert.equal((await runtime('open')).instanceId, before.instanceId, '旧 runtime 仍可打开相容的新面板');
  // 以下 actual-* 标签仅覆盖交付证据格式，不宣称本测试是用户实际宿主。
  const hostEvidence = join(root, 'host-evidence.json'), panelEvidence = join(root, 'panel-evidence.json');
  writeFileSync(hostEvidence, JSON.stringify({ source: 'actual-host', observedAt: new Date().toISOString(), status: 'reachable', response: { workspace, buildIdentity: old.identity }, serviceStatus: await status() }));
  writeFileSync(panelEvidence, JSON.stringify({ source: 'actual-browser', observedAt: new Date().toISOString(), status: 'reachable', response: { workspace, buildIdentity: next.identity, instanceId: before.instanceId } }));
  const diagnostic = [join(repo, 'scripts/diagnose-identity.mjs'), '--require-current', '--build', next.directory, '--installed', join(cache, 'personal/clapgrid', next.identity.version), '--workspace', workspace, '--service-url', new URL(before.url).origin, '--mcp-evidence', hostEvidence, '--panel-evidence', panelEvidence];
  assert.equal(JSON.parse((await execCommand(process.execPath, diagnostic)).stdout).complete, true, '旧运行时与新面板按角色核对后可通过门槛');
  writeFileSync(panelEvidence, JSON.stringify({ source: 'actual-browser', observedAt: new Date().toISOString(), status: 'reachable', response: { workspace, buildIdentity: old.identity, instanceId: before.instanceId } }));
  await assert.rejects(execCommand(process.execPath, diagnostic), '旧页面未刷新不能通过交付');
  const receipt = JSON.parse(readFileSync(join(root, 'data/clapgrid/plugin-update.json'), 'utf8'));
  assert.equal(receipt.installedTarget.contentFingerprint, next.identity.contentFingerprint);
  assert.equal(receipt.loadedRuntime.contentFingerprint, old.identity.contentFingerprint);
  assert.equal(receipt.activePanel.contentFingerprint, next.identity.contentFingerprint);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(old.directory, 'dist/mcp/main.js')], env, stderr: 'pipe' });
  const client = new Client({ name: '面板更新测试', version: '1' }); await connectMcp(client, transport);
  try { const result = await client.callTool({ name: 'clapgrid_status', arguments: {}, _meta: { threadId: thread } }); assert.equal(result.isError, undefined); assert.equal((result.structuredContent as any).instanceId, before.instanceId); }
  finally { await client.close(); }
  await recover(updated.requestId, after.panelSequence + 1);
  const damaged = join(next.directory, 'dist/panel/assets/main.js'); writeFileSync(damaged, 'tampered');
  assert.equal((await update()).ok, false, '篡改资源不能发布');
  assert.equal((await status()).instanceId, before.instanceId);
  await table.close();
});

test('取消先于请求到达或发生在读包期间，迟到的切换不能生效', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService }) => {
  const { root, update, recover, before, status, post, next, base } = await setup({ createDirectory, execCommand, ownService });
  assert.equal((await post('/api/panel-release', { ...base, expectedSequence: 0, packageDirectory: next.directory })).ok, false);
  assert.equal((await post('/api/panel-release', { ...base, rollbackFingerprint: next.identity.panelFingerprint })).ok, false);
  const early = randomUUID();
  assert.equal((await recover(early, 0)).body.outcome, 'cancelled');
  assert.equal((await update({ requestId: early })).ok, false);
  const requestId = randomUUID();
  writeFileSync(join(root, 'pause'), '');
  const reading = update({ requestId });
  try {
    await expect.poll(() => existsSync(join(root, 'reading'))).toBe(true);
    assert.equal((await recover(requestId, 0)).body.outcome, 'cancelled');
  } finally { unlinkSync(join(root, 'pause')); }
  assert.equal((await reading).ok, false);
  const rejected = randomUUID();
  assert.equal((await update({ requestId: rejected, packageDirectory: root })).ok, false);
  assert.equal((await recover(rejected, 0)).body.outcome, 'cancelled');
  assert.equal((await status()).panelSequence, before.panelSequence);
});

test('恢复响应丢失时原 ID 只重试一次，同内容后发切换仍归后发请求', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { root, inject, env, old, next, status, update, recover, source, build } = await setup({ createDirectory, execCommand, ownService });
  const trace = join(root, 'requests');
  const result = await command(process.execPath, inject(`
    import fs from 'node:fs';
    const send = globalThis.fetch;
    let lost = true;
    globalThis.fetch = async (url, options) => {
      const response = await send(url, options);
      if (!String(url).endsWith('/api/panel-release')) return response;
      const request = JSON.parse(options.body);
      fs.appendFileSync(${JSON.stringify(trace)}, request.requestId + '\\n');
      if (!request.recover) return new Response('{');
      if (lost) { lost = false; await response.text(); throw Error('断线'); }
      return response;
    };
  `), { env });
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.equal(report.rollback, 'restored');
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), Array(3).fill(report.requestId));
  assert.equal((await status()).panelSequence, 2);
  const manifest = join(source, 'package.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '0.2.1' }));
  const same = await build('old', 'same');
  assert.equal(same.identity.panelFingerprint, old.identity.panelFingerprint);
  assert.notEqual(same.identity.contentFingerprint, old.identity.contentFingerprint);
  const changed = await update({ packageDirectory: same.directory });
  assert.equal(changed.body.outcome, 'applied');
  assert.equal((await recover(changed.body.requestId, 2)).body.outcome, 'restored');
  assert.deepEqual((await status()).activePanelIdentity, old.identity);
  const first = await update();
  const second = await update({ expectedPanelFingerprint: next.identity.panelFingerprint });
  assert.equal(second.body.outcome, 'applied');
  assert.equal((await recover(first.body.requestId, 4)).ok, false);
  assert.equal((await update({ expectedPanelFingerprint: next.identity.panelFingerprint, packageDirectory: old.directory })).body.outcome, 'applied');
  assert.equal((await update()).body.outcome, 'applied');
  assert.equal((await recover(second.body.requestId, 5)).ok, false);
  assert.equal((await status()).panelSequence, 8);
  assert.deepEqual((await status()).activePanelIdentity, next.identity);
});

test('待应用响应丢失保留已安装的新包，再次切换失败回到磁盘新版、面板旧版及原收据', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, openConnection, command }) => {
  const { inject, env, old, next, before, status, marketSource, receiptPath, destination, post } = await setup({ createDirectory, execCommand, ownService });
  const table = await openConnection(() => connectTable(before.url));
  await post('/api/panel-activity', { tableId: table.tableId, busy: true });
  const pending = await command(process.execPath, inject(truncate), { env });
  assert.equal(pending.status, 0, pending.stdout + pending.stderr);
  assert.equal(JSON.parse(pending.stdout).panel, 'pending');
  const receipt = readFileSync(receiptPath, 'utf8');
  assert.deepEqual(JSON.parse(receipt).activePanel, old.identity);
  assert.deepEqual(JSON.parse(receipt).installedTarget, next.identity);
  await table.close();
  const failed = await command(process.execPath, inject(truncate), { env });
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).rollback, 'restored');
  assert.deepEqual((await status()).activePanelIdentity, old.identity);
  for (const dir of [destination, marketSource]) assert.deepEqual(JSON.parse(readFileSync(join(dir, 'build-identity.json'), 'utf8')), next.identity);
  assert.equal(readFileSync(receiptPath, 'utf8'), receipt);
});

test('恢复连续失联只尝试两次，保留恢复记录和三处锁，跨数据目录也无法抢占', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { root, inject, env, args, destination, marketSource, receiptPath } = await setup({ createDirectory, execCommand, ownService });
  const trace = join(root, 'attempts');
  const failure = await command(process.execPath, inject(`
    import fs from 'node:fs';
    const send = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await send(url, options);
      if (!String(url).endsWith('/api/panel-release')) return response;
      fs.appendFileSync(${JSON.stringify(trace)}, '!');
      await response.text();
      return new Response('{');
    };
  `), { env });
  const report = JSON.parse(failure.stdout);
  assert.equal(report.rollback, 'needs-attention');
  assert.equal(readFileSync(trace, 'utf8'), '!!!');
  assert.equal(report.locks.length, 3);
  for (const lock of report.locks) assert.ok(existsSync(lock));
  assert.ok(report.unconfirmed.length > 0);
  assert.ok(existsSync(destination));
  assert.ok(existsSync(receiptPath));
  const market2 = join(root, 'market2');
  cpSync(join(root, 'market'), market2, { recursive: true, filter: path => !path.endsWith('.lock') });
  for (const shared of ['receipt', 'cache', 'source']) {
    const alternate = args.map(arg => arg === join(root, 'market') && shared !== 'source' ? market2 :
      arg === join(root, 'cache') && shared !== 'cache' ? join(root, 'other-cache') : arg);
    const retry = await command(process.execPath, alternate, { env: shared === 'receipt' ? env : { ...env, XDG_DATA_HOME: join(root, 'other') } });
    assert.equal(retry.status, 1);
    assert.equal(JSON.parse(retry.stderr).blockedBy.backup, report.backup);
    assert.ok(existsSync(marketSource));
  }
});

test('强制中断后可从锁定位原进程、切换阶段和四项基线，禁止自动续跑', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, args, old, before, destination } = await setup({ createDirectory, execCommand, ownService });
  const interrupted = command(process.execPath, inject(`
    const send = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (String(url).endsWith('/api/panel-release')) process.kill(process.pid, 'SIGKILL');
      return send(url, options);
    };
  `), { env });
  await interrupted;
  const retry = await command(process.execPath, args, { env });
  assert.equal(retry.status, 1);
  const { blockedBy } = JSON.parse(retry.stderr);
  assert.equal(blockedBy.pid, interrupted.child.pid);
  const record = JSON.parse(readFileSync(join(blockedBy.backup, 'recovery.json'), 'utf8'));
  assert.equal(record.requestId, blockedBy.requestId);
  assert.equal(record.instanceId, before.instanceId);
  assert.equal(record.phase, 'publish');
  assert.deepEqual(record.activePanel, old.identity);
  assert.equal(record.original[destination], null);
  assert.equal(record.original[record.targetFile], null);
  assert.ok(record.original[record.source]);
  assert.ok(existsSync(join(blockedBy.backup, 'source/build-identity.json')));
  assert.ok(existsSync(destination));
});

for (const object of ['marketSource', 'destination', 'receiptPath'] as const) {
  test(`恢复前 ${object} 被外部修改时仅取消，保留已生效面板和外部字节`, { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
    const fixture = await setup({ createDirectory, execCommand, ownService });
    const { inject, env, status, next, root } = fixture;
    const path = object === 'receiptPath' ? fixture[object] : join(fixture[object], 'external');
    const trace = join(root, 'mode');
    const result = await command(process.execPath, inject(`
      import fs from 'node:fs';
      const send = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        const response = await send(url, options);
        if (!String(url).endsWith('/api/panel-release')) return response;
        const { recover } = JSON.parse(options.body);
        if (recover) {
          fs.writeFileSync(${JSON.stringify(trace)}, recover);
          return response;
        }
        await response.text();
        fs.writeFileSync(${JSON.stringify(path)}, 'external');
        return new Response('{');
      };
    `), { env });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).rollback, 'needs-attention');
    assert.equal(readFileSync(trace, 'utf8'), 'cancel');
    assert.equal(readFileSync(path, 'utf8'), 'external');
    assert.deepEqual((await status()).activePanelIdentity, next.identity);
  });
}

const filesystem = `
  import fs from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  const { rename, cp, writeFile, rm } = fs;
`;

for (const failure of ['none', 'copy', 'verify']) {
  test(`跨文件系统恢复缓存，复制和校验完成前保留隔离副本（${failure}）`, { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
    const { root, env, inject, next, destination } = await setup({ createDirectory, execCommand, ownService });
    mkdirSync(join(repo, 'logs'), { recursive: true });
    const backups = createDirectory(join(repo, 'logs/cross-'));
    const args = inject(truncate + filesystem + `
      fs.rename = async (from, to) => {
        if (to.endsWith('/failed-cache') || to.endsWith('/failed-source')) throw Object.assign(Error('跨盘'), { code: 'EXDEV' });
        return rename(from, to);
      };
      fs.cp = async (from, to, options) => {
        if (to.endsWith('/failed-cache') && '${failure}' === 'copy') throw Error('复制失败');
        await cp(from, to, options);
        if (to.endsWith('/failed-cache') && '${failure}' === 'verify') await writeFile(to + '/corrupt', '外部数据');
      };
      syncBuiltinESMExports();
    `).map(arg => arg === join(root, 'backups') ? backups : arg);
    const result = await command(process.execPath, args, { env });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(report.rollback, failure === 'none' ? 'restored' : 'needs-attention');
    assert.equal(existsSync(destination), false);
    const retained = failure === 'none' ? join(report.backup, 'failed-cache') : report.isolated;
    assert.deepEqual(JSON.parse(readFileSync(join(retained, 'build-identity.json'), 'utf8')), next.identity);
    if (failure !== 'none') assert.ok(retained.startsWith(destination + '.'));
  });
}

for (const failure of ['complete', 'cleanup']) {
  test(`完成记录落盘前失败留锁，落盘后清理及报告失败只警告（${failure}）`, { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
    const { inject, env, status, next, destination } = await setup({ createDirectory, execCommand, ownService });
    const result = await command(process.execPath, inject(filesystem + `
      fs.writeFile = async (file, data, options) => {
        if ('${failure}' === 'complete' && file.includes('recovery.json') && JSON.parse(data).phase === 'complete') throw Error('完成记录失败');
        if ('${failure}' === 'cleanup' && file.endsWith('/result.json')) throw Error('附加报告失败');
        return writeFile(file, data, options);
      };
      fs.rm = async (path, options) => {
        if ('${failure}' === 'cleanup' && path.includes('.previous-')) throw Error('清理失败');
        return rm(path, options);
      };
      syncBuiltinESMExports();
    `), { env });
    assert.equal(result.status, failure === 'complete' ? 1 : 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.rollback, failure === 'complete' ? 'needs-attention' : undefined);
    for (const lock of report.locks) assert.equal(existsSync(lock), failure === 'complete');
    assert.ok(existsSync(destination));
    assert.deepEqual((await status()).activePanelIdentity, next.identity);
    if (failure === 'cleanup') {
      assert.equal(report.warnings.length, 2);
      assert.equal(JSON.parse(readFileSync(join(report.backup, 'recovery.json'), 'utf8')).phase, 'complete');
    }
  });
}

test('旧服务未声明恢复能力时拒绝快更新，保持安装内容和原实例', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { before, status, env, inject, args, marketSource, destination, receiptPath, old } = await setup({ createDirectory, execCommand, ownService });
  const preload = inject(`
    const send = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await send(url, options);
      if (!String(url).endsWith('/api/status')) return response;
      const body = await response.json();
      delete body.panelRecovery;
      return Response.json(body);
    };
  `)[1];
  const result = await command(process.execPath, args, { env: { ...env, NODE_OPTIONS: '--import=' + preload } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /安全恢复/);
  assert.equal((await status()).instanceId, before.instanceId);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(receiptPath), false);
  assert.deepEqual(JSON.parse(readFileSync(join(marketSource, 'build-identity.json'), 'utf8')), old.identity);
});

for (const object of ['marketSource', 'destination', 'receiptPath'] as const) {
  test(`恢复过程中外部修改 ${object}，本次操作停止并保留修改`, { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
    const fixture = await setup({ createDirectory, execCommand, ownService });
    const { env, inject, old, status } = fixture;
    const path = object === 'receiptPath' ? fixture[object] : join(fixture[object], 'external');
    const result = await command(process.execPath, inject(truncate + filesystem + `
      fs.rename = async (from, to) => {
        await rename(from, to);
        if (to.endsWith('/failed-source')) {
          const path = ${JSON.stringify(path)};
          if ('${object}' === 'marketSource') await fs.mkdir(${JSON.stringify(fixture.marketSource)});
          await writeFile(path, 'external');
        }
      };
      syncBuiltinESMExports();
    `), { env });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).rollback, 'needs-attention');
    assert.equal(readFileSync(path, 'utf8'), 'external');
    assert.deepEqual((await status()).activePanelIdentity, old.identity);
  });
}

for (const change of ['instanceId', 'projectId', 'binding', 'edit', 'unknown', 'playing']) {
  test(`切换后出现 ${change}，拒绝回滚并保留现场`, { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command, openConnection }) => {
    const { inject, root, workspace, env, before, runtime, next, post, destination } = await setup({ createDirectory, execCommand, ownService });
    const published = join(root, 'published'), attempts = join(root, 'attempts');
    const args = inject(`
      import fs from 'node:fs';
      const send = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        const response = await send(url, options);
        if (!String(url).endsWith('/api/panel-release')) return response;
        if (JSON.parse(options.body).recover) {
          fs.appendFileSync(${JSON.stringify(attempts)}, '!');
          return response;
        }
        if ((await response.json()).outcome !== 'applied') throw Error('预期已经切换');
        fs.writeFileSync(${JSON.stringify(published)}, '');
        while (fs.existsSync(${JSON.stringify(published)})) await new Promise(resolve => setTimeout(resolve, 10));
        return new Response('{');
      };
    `);
    const running = command(process.execPath, args, { env });
    await expect.poll(() => existsSync(published)).toBe(true);
    const file = change === 'binding' ? env.CLAPGRID_CODEX_BIN : join(workspace, 'clapgrid/service.json');
    const original = readFileSync(file, 'utf8');
    let session;
    try {
      if (change === 'edit') {
        const second = await command(process.execPath, args.slice(2), { env: { ...env, XDG_DATA_HOME: join(root, 'other') } });
        assert.equal(second.status, 1);
        assert.equal(JSON.parse(second.stderr).blockedBy.pid, running.child.pid);
        assert.deepEqual(JSON.parse(readFileSync(join(destination, 'build-identity.json'), 'utf8')), next.identity);
      }
      if (change === 'edit') session = await openConnection(() => beginEdit(before.url));
      else if (change === 'unknown' || change === 'playing') {
        const table = await openConnection(() => connectTable(before.url));
        if (change === 'playing') await post('/api/panel-activity', { tableId: table.tableId, busy: true });
        session = table;
      } else if (change === 'binding') writeFileSync(file, original.replace(workspace, root));
      else writeFileSync(file, JSON.stringify({ ...JSON.parse(original), [change]: randomUUID() }));
      unlinkSync(published);
      const failure = await running;
      assert.equal(failure.status, 1);
      const report = JSON.parse(failure.stdout);
      assert.equal(report.rollback, 'needs-attention');
      assert.ok(report.locks.every(existsSync));
      assert.equal(readFileSync(attempts, 'utf8'), '!', '明确拒绝后不再重试');
      assert.ok(existsSync(destination));
    } finally {
      if (!session) writeFileSync(file, original);
      await session?.close();
    }
    assert.deepEqual((await runtime('workspace-status')).activePanelIdentity, next.identity);
  });
}

test('切换请求未到达时确认取消，保留已有目标缓存，不补建缺失的旧缓存', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, cache, next, old, destination, status, post, root } = await setup({ createDirectory, execCommand, ownService });
  const previous = join(cache, 'personal/clapgrid', old.identity.version);
  renameSync(previous, join(root, 'away'));
  cpSync(next.directory, destination, { recursive: true });
  const delayed = join(root, 'delayed');
  const result = await command(process.execPath, inject(`
    import fs from 'node:fs';
    const send = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (String(url).endsWith('/api/panel-release') && !JSON.parse(options.body).recover) {
        fs.writeFileSync(${JSON.stringify(delayed)}, options.body);
        throw Error('未到达');
      }
      return send(url, options);
    };
  `), { env });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.rollback, 'restored');
  assert.equal((await post('/api/panel-release', JSON.parse(readFileSync(delayed, 'utf8')))).ok, false);
  assert.deepEqual((await status()).activePanelIdentity, old.identity);
  assert.equal(existsSync(previous), false);
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'build-identity.json'), 'utf8')), next.identity);
  assert.equal(existsSync(join(report.backup, 'failed-cache')), false);
});

test('首次恢复未送达且缓存被外部改动，重试只能取消，不能撤销已生效面板', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, next, status, destination } = await setup({ createDirectory, execCommand, ownService });
  const path = join(destination, 'external');
  const failure = await command(process.execPath, inject(filesystem + `
    const send = globalThis.fetch;
    let lost = true;
    globalThis.fetch = async (url, options) => {
      if (!String(url).endsWith('/api/panel-release')) return send(url, options);
      if (!JSON.parse(options.body).recover) {
        await (await send(url, options)).text();
        return new Response('{');
      }
      if (lost) {
        lost = false;
        await fs.mkdir(${JSON.stringify(path)});
        throw Error('未送达');
      }
      return send(url, options);
    };
  `), { env });
  assert.equal(JSON.parse(failure.stdout).rollback, 'needs-attention');
  assert.ok(existsSync(path));
  assert.deepEqual((await status()).activePanelIdentity, next.identity);
});

test('归档失败市场源后发现实例变化，不再写回源、移走缓存或删除收据', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, workspace, destination, marketSource, receiptPath } = await setup({ createDirectory, execCommand, ownService });
  const discovery = join(workspace, 'clapgrid/service.json');
  const original = readFileSync(discovery, 'utf8');
  try {
    const result = await command(process.execPath, inject(truncate + filesystem + `
      fs.rename = async (from, to) => {
        await rename(from, to);
        if (to.endsWith('/failed-source')) {
          const file = ${JSON.stringify(discovery)};
          const record = JSON.parse(await fs.readFile(file, 'utf8'));
          await writeFile(file, JSON.stringify({ ...record, instanceId: crypto.randomUUID() }));
        }
      };
      syncBuiltinESMExports();
    `), { env });
    assert.equal(JSON.parse(result.stdout).rollback, 'needs-attention');
    assert.equal(existsSync(marketSource), false);
    assert.ok(existsSync(destination));
    assert.ok(existsSync(receiptPath));
  } finally { writeFileSync(discovery, original); }
});

test('完成记录落盘后锁和暂存路径被替换，只清理本次持有的对象', { timeout: 60000 }, async ({ createDirectory, execCommand, ownService, command }) => {
  const { inject, env, marketSource } = await setup({ createDirectory, execCommand, ownService });
  const lock = join(env.XDG_DATA_HOME, 'clapgrid/plugin-update.lock');
  const result = await command(process.execPath, inject(filesystem + `
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (!to.endsWith('/recovery.json')) return;
      const record = JSON.parse(await fs.readFile(to, 'utf8'));
      if (record.phase !== 'complete') return;
      await rename(record.locks[0], record.locks[0] + '.old');
      await fs.mkdir(record.locks[0]);
      await writeFile(record.locks[0] + '/owner.json', JSON.stringify({ requestId: 'external' }));
      await fs.mkdir(record.staged);
      await writeFile(record.staged + '/external', '保留');
    };
    syncBuiltinESMExports();
  `), { env });
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).requestId, 'external');
  assert.ok(report.warnings.some((warning: { path: string }) => warning.path === lock));
  assert.ok(existsSync(marketSource + '.staged-' + report.requestId + '/external'));
});
