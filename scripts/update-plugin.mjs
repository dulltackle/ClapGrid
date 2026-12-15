import { digest, fingerprint, journal, installation, readRegularFile } from './update-storage.mjs';
import { updateLocks } from './update-locks.mjs';
import { panelUpdate } from './panel-update.mjs';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, writeFile, rename, lstat, realpath, rm } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readPluginIdentity } from './plugin-identity.mjs';
const exec = promisify(execFile);
const delay = ms => new Promise(r => setTimeout(r, ms));
const run = async (command, args, options = {}) => (await exec(command, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, ...options })).stdout;
const exists = async path => { try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const plainDirectory = async path => { const st = await lstat(path); if (!st.isDirectory() || st.isSymbolicLink()) throw Error('更新目录必须是普通目录：' + path); };
const report = { complete: false, installed: 'pending', service: 'pending', host: 'reload-required' };
const locks = updateLocks(report);
const requestId = randomUUID();
report.requestId = requestId;
try {
  const { values: v } = parseArgs({ options: Object.fromEntries(['package', 'revision', 'marketplace-root', 'cache-root', 'workspace', 'thread', 'installer', 'backup-root'].map(k => [k, { type: 'string' }])) });
  for (const key of ['marketplace-root', 'cache-root', 'workspace', 'thread']) if (!v[key]) throw Error('缺少 --' + key);
  const market = await realpath(v['marketplace-root']);
  const catalog = JSON.parse(await readFile(join(market, '.agents/plugins/marketplace.json'), 'utf8'));
  const entries = catalog.plugins.filter(p => p.name === 'clapgrid');
  if (entries.length !== 1 || entries[0].source?.source !== 'local' || !/^[a-zA-Z0-9_-]+$/.test(catalog.name)) throw Error('需要唯一的本地 ClapGrid 市场条目');
  const source = resolve(market, entries[0].source.path);
  if (!relative(market, source) || relative(market, source).startsWith('..')) throw Error('插件源须位于指定市场中');
  const cache = resolve(v['cache-root']);
  const stateDir = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'clapgrid');
  await mkdir(stateDir, { recursive: true });
  const backupRoot = resolve(v['backup-root'] || join(stateDir, 'updates'));
  const backup = join(backupRoot, requestId);
  const owner = { requestId, pid: process.pid, startedAt: new Date().toISOString(), backup };
  const cacheDirectory = join(cache, catalog.name, 'clapgrid');
  await mkdir(cacheDirectory, { recursive: true });
  await locks.acquire([join(stateDir, 'plugin-update.lock'), source + '.update.lock', await realpath(cacheDirectory) + '.update.lock'], owner);
  await plainDirectory(source);
  if (await realpath(source) !== source) throw Error('插件源路径不能含符号链接');
  const oldManifest = JSON.parse(await readFile(join(source, '.codex-plugin/plugin.json'), 'utf8'));
  if (oldManifest.name !== 'clapgrid' || !/^[a-zA-Z0-9.+_-]+$/.test(oldManifest.version)) throw Error('插件源身份无效');
  const targetFile = join(stateDir, 'plugin-update.json');
  if (!v.package) {
    if (!v.revision) throw Error('从源码更新需要 --revision，且工作区必须干净');
    const head = (await run('git', ['rev-parse', 'HEAD'])).trim();
    const expected = (await run('git', ['rev-parse', v.revision + '^{commit}'])).trim();
    if (head !== expected || (await run('git', ['status', '--porcelain'])).trim()) throw Error('当前源码与指定提交不一致或存在未提交修改');
    await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'plugin:build']);
  }
  const pkg = await realpath(v.package || 'dist/plugin/clapgrid');
  const identity = await readPluginIdentity(pkg);
  if (identity.state !== 'known') throw Error('目标插件包未通过内容指纹验证');
  if (v.revision && identity.source.commit !== (await run('git', ['rev-parse', v.revision + '^{commit}'])).trim()) throw Error('目标包不属于指定提交');
  const destination = join(cache, catalog.name, 'clapgrid', identity.version);
  const previousInstalled = join(cache, catalog.name, 'clapgrid', oldManifest.version);
  const runtime = async (directory, action, allowOffline = false) => JSON.parse(await run(process.execPath, [join(directory, 'dist/runtime.js'), action, '--workspace', v.workspace, '--thread', v.thread, ...(allowOffline ? ['--allow-offline'] : []), ...(action === 'workspace-stop' ? ['--idle-only'] : [])]));
  // 先核对服务与任务；无发现记录才视作首次打开，其他错误保留现场。
  let before = null;
  if (await exists(join(v.workspace, 'clapgrid/service.json'))) {
    const current = await runtime(pkg, 'workspace-status', true);
    if (current.state !== 'offline') before = current;
  }
  const fastPanel = before?.buildIdentity?.schemaVersion === 2 && identity.schemaVersion === 2 && before.buildIdentity.protocolVersion === 1 && identity.protocolVersion === 1 && before.buildIdentity.runtimeFingerprint === identity.runtimeFingerprint;
  report.mode = fastPanel ? 'panel' : 'full';
  if (fastPanel && (!before.panelRecovery || !Number.isInteger(before.panelSequence) || !before.activePanelIdentity?.panelFingerprint)) {
    throw Error('当前服务缺少面板安全恢复能力，未修改安装内容，请先完整升级服务。');
  }
  if (before?.taskLocked || before?.modification) {
    if (!fastPanel) throw Error('项目有运行任务或正在编辑；等待结束后重新执行更新，不中断任务');
    Object.assign(report, { installed: 'unchanged', service: 'kept', host: 'kept', panel: 'pending', reason: '等待项目任务和编辑结束后重试', complete: false });
    throw Object.assign(Error('面板更新待应用'), { pending: true });
  }
  for (const directory of [source, pkg, cache, join(resolve(v.workspace), 'clapgrid')]) {
    const within = relative(directory, backupRoot);
    if (!within || (!within.startsWith('..') && !within.startsWith('/'))) throw Error('恢复包必须保存在插件和项目目录之外');
  }
  await mkdir(backup, { recursive: true }); report.backup = backup;
  const oldDigest = await fingerprint(source);
  const oldTarget = await readRegularFile(targetFile);
  const original = { [source]: oldDigest, [targetFile]: digest(oldTarget) };
  for (const path of new Set([previousInstalled, destination])) original[path] = await fingerprint(path);
  if (original[previousInstalled] && original[previousInstalled] !== oldDigest) throw Error('旧安装缓存与市场源不一致，需先核对恢复来源；更新未执行');
  await cp(source, join(backup, 'source'), { recursive: true });
  if (await fingerprint(join(backup, 'source')) !== oldDigest) throw Error('插件源备份验证失败');
  if (original[previousInstalled]) {
    await cp(previousInstalled, join(backup, 'installed'), { recursive: true });
    if (await fingerprint(join(backup, 'installed')) !== oldDigest) throw Error('旧安装备份验证失败');
  }
  if (oldTarget) {
    const path = join(backup, 'plugin-update.json');
    await writeFile(path, oldTarget, { flush: true });
    if (!(await readFile(path)).equals(oldTarget)) throw Error('更新收据备份验证失败');
  }
  const staged = source + '.staged-' + requestId;
  const saved = source + '.previous-' + requestId;
  const targetDigest = await fingerprint(pkg);
  if (original[destination] !== null && original[destination] !== targetDigest) throw Error('目标缓存已存在且内容不一致，更新未执行');
  const checkpoint = journal({ ...owner, targetDigest, source, saved, staged, previousInstalled, destination, targetFile, original,
    target: identity, instanceId: before?.instanceId, projectId: before?.snapshot.project.id, thread: v.thread,
    workspace: v.workspace, activePanel: before?.activePanelIdentity, panelSequence: before?.panelSequence, locks: report.locks }, report);
  await checkpoint('stage');
  await cp(pkg, staged, { recursive: true });
  if ((await readPluginIdentity(staged)).contentFingerprint !== identity.contentFingerprint) throw Error('暂存安装包校验失败');
  let installStarted = false;
  const install = () => {
    installStarted = true;
    return run(v.installer || 'codex', ['plugin', 'add', `clapgrid@${catalog.name}`, '--json']);
  };
  const disk = installation({ original, source, saved, staged, destination, targetFile, oldTarget, targetDigest, backup }, checkpoint, report);
  const panels = fastPanel && panelUpdate(before, identity, requestId);
  function panelResult(outcome) {
    report.host = 'kept'; report.service = 'kept'; report.panel = outcome; report.instanceId = before.instanceId; report.url = new URL(before.url).origin;
    report.nextStep = outcome === 'pending' ? '等待项目和所有面板空闲后重试；当前页面和任务保持。' : '在实际面板确认刷新并重新采集宿主、服务和面板证据；无需重载 MCP。';
  }
  function attention(error, unconfirmed) {
    report.rollback = 'needs-attention';
    report.rollbackError = error.message;
    report.unconfirmed = unconfirmed;
    report.nextStep = '保留锁和恢复目录，人工核对 recovery.json 与实际状态后再处理。';
    process.exitCode = 1;
  }
  async function cleanup(path, action) {
    try { await action(); }
    catch (error) { (report.warnings ??= []).push({ path, error: error.message }); }
  }
  let openedNew = false, stopped = false, requested = false;
  try {
    // 停止操作本身再次核对任务；确认离线后才替换安装源。
    if (before && !fastPanel) {
      await checkpoint('stop');
      const stop = await runtime(pkg, 'workspace-stop');
      if (stop.outcome !== 'stopping') throw Error('服务仍有运行任务或编辑，更新未执行');
      for (let i = 0; i < 100; i++) {
        try { await fetch(new URL('/api/identity', before.url), { signal: AbortSignal.timeout(500), redirect: 'error' }); }
        catch (error) { if (error.cause?.code === 'ECONNREFUSED') { stopped = true; break; } }
        await delay(100);
      }
      if (!stopped) throw Error('旧服务离线未确认，更新停止');
    }
    await disk.replace(install);
    if ((await readPluginIdentity(destination)).contentFingerprint !== identity.contentFingerprint) throw Error('安装缓存与目标构建不一致');
    report.installed = 'verified'; report.identity = identity; report.installedPath = destination;
    const receipt = { schemaVersion: 2, identity, installedTarget: identity, loadedRuntime: fastPanel ? before.buildIdentity : null, activePanel: fastPanel ? before.activePanelIdentity : null, ...(v.revision ? { sourceRepository: await realpath('.') } : {}), installedPath: destination, workspace: v.workspace, observedAt: new Date().toISOString() };
    await disk.receipt(JSON.stringify(receipt, null, 2), 'receipt');
    if (fastPanel) {
      // 服务读取校验后的不可变副本；构建目录和市场目录后续可替换，不影响已发布快照。
      const releaseRoot = join(stateDir, 'panel-releases', identity.contentFingerprint.slice(7));
      if (!await exists(releaseRoot)) {
        const preparing = releaseRoot + '.staged-' + randomUUID();
        await mkdir(join(stateDir, 'panel-releases'), { recursive: true });
        await cp(destination, preparing, { recursive: true });
        if ((await readPluginIdentity(preparing)).contentFingerprint !== identity.contentFingerprint) throw Error('面板发布副本校验失败');
        await rename(preparing, releaseRoot);
      }
      if ((await readPluginIdentity(releaseRoot)).contentFingerprint !== identity.contentFingerprint) throw Error('已存在的面板发布副本无效');
      await disk.verify();
      await checkpoint('publish');
      requested = true;
      const applied = await panels.release({ packageDirectory: releaseRoot });
      if (!['pending', 'applied'].includes(applied.outcome)) throw Error('切换结果未确认');
      if (applied.outcome === 'applied') {
        await panels.confirm(applied);
        await disk.receipt(JSON.stringify({ ...receipt, activePanel: identity }, null, 2), 'active-receipt');
      }
      await panels.confirm(applied);
      await disk.verify();
      panelResult(applied.outcome);
      report.completed.push('panel-' + applied.outcome);
    } else {
      await checkpoint('open');
      openedNew = true;
      const opened = await runtime(destination, 'open');
      const status = await runtime(destination, 'workspace-status');
      const remote = await (await fetch(new URL('/api/identity', status.url), { redirect: 'error', signal: AbortSignal.timeout(3000) })).json();
      if (remote.buildIdentity?.contentFingerprint !== identity.contentFingerprint || opened.instanceId !== status.instanceId
        || (before && before.snapshot.project.id !== status.snapshot.project.id)) throw Error('更新后的服务身份或项目不一致');
      report.service = 'verified'; report.instanceId = status.instanceId; report.url = new URL(status.url).origin;
      report.nextStep = '重新加载宿主插件，并实际调用 clapgrid_host_context、clapgrid_status 和打开面板核对；安装成功不等于宿主已重载。';
      await disk.verify();
    }
  } catch (error) {
    report.error = error.message; report.installed = 'failed';
    // 新服务可能已经启动：先正常停机，无法确认时保留全部备份而不覆盖现场。
    try {
      let recovery;
      if (fastPanel) {
        if (requested) {
          recovery = await panels.recover(async () => {
            await checkpoint('recover-panel');
            await disk.verify();
          });
          report.completed.push('panel-' + recovery.outcome);
        } else await panels.verify(before.panelSequence, before.activePanelIdentity);
        await disk.verify();
      }
      if (recovery?.outcome === 'pending') {
        panelResult('pending');
        report.installed = 'verified';
        delete report.error;
      } else {
        if (openedNew) {
          try { const s = await runtime(destination, 'workspace-status');
            const stoppedNew = await runtime(destination, 'workspace-stop');
            if (stoppedNew.outcome !== 'stopping') throw Error('新服务仍忙');
            for (let i = 0; i < 100; i++) { try { await fetch(new URL('/api/identity', s.url), { signal: AbortSignal.timeout(500) }); } catch (e) { if (e.cause?.code === 'ECONNREFUSED') break; } await delay(100); if (i === 99) throw Error('新服务未离线'); }
          } catch (e) { if (!String(e.message).includes('服务身份已改变') && !String(e.message).includes('尚未打开') && !String(e.message).includes('Cannot find module')) throw e; }
        }
        const verifyPanel = fastPanel ? () => panels.verify(recovery?.panelSequence ?? before.panelSequence, before.activePanelIdentity) : undefined;
        await disk.restore(verifyPanel);
        if (!fastPanel && installStarted) await disk.reinstall(previousInstalled, install);
        if (before && stopped) {
          await checkpoint('reopen');
          const reopened = await runtime(original[previousInstalled] ? previousInstalled : source, 'open');
          if (reopened.snapshot.project.id !== before.snapshot.project.id) throw Error('原项目恢复未确认');
        }
        report.rollback = 'restored';
      }
    } catch (rollbackError) {
      attention(rollbackError, ['panel', source, previousInstalled, destination, targetFile]);
    }
    if (report.rollback) process.exitCode = 1;
  }
  if (report.rollback !== 'needs-attention') {
    try { await checkpoint('complete', report.rollback ?? report.panel ?? report.service); }
    catch (error) { attention(error, [join(backup, 'recovery.json')]); }
  }
  if (report.rollback !== 'needs-attention') {
    if (!report.rollback) await cleanup(saved, async () => {
      if (await fingerprint(saved) !== oldDigest) throw Error('旧版目录被改动，保留现场');
      await rm(saved, { recursive: true });
    });
    await cleanup(staged, disk.discardStage);
  }
  const resultFile = join(backup, 'result.json');
  await cleanup(resultFile, () => writeFile(resultFile, JSON.stringify(report, null, 2)));
} catch (error) {
  if (!error.pending) { report.error = error.message; process.exitCode = 1; }
} finally {
  if (report.rollback !== 'needs-attention') await locks.release();
}
if (report.error && !report.rollback) console.error(JSON.stringify(report));
else console.log(JSON.stringify(report, null, 2));
