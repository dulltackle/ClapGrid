import { createHash } from 'node:crypto';
import { cp, lstat, open, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pluginFingerprint } from './plugin-identity.mjs';

export const digest = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

export async function fingerprint(path) {
  let stat;
  try { stat = await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory()) throw Error('安装目录异常：' + path);
  return pluginFingerprint(path, { raw: true });
}

export function journal(record, report) {
  const path = join(record.backup, 'recovery.json');
  report.completed = [];
  return async (phase, result) => {
    const data = JSON.stringify({ ...record, phase, isolated: report.isolated, completed: report.completed, result }, null, 2);
    await writeFile(path + '.tmp', data, { flush: true });
    await rename(path + '.tmp', path);
    if (process.platform !== 'win32') {
      const directory = await open(record.backup, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
    if (await readFile(path, 'utf8') !== data) throw Error('恢复记录核验失败：' + path);
    report.phase = phase;
  };
}

export async function readRegularFile(path) {
  let stat;
  try { stat = await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.nlink !== 1) throw Error('文件不是独立普通文件：' + path);
  return readFile(path);
}

export function installation({ original, source, saved, staged, destination, targetFile, oldTarget, targetDigest, backup }, checkpoint, report) {
  const expected = { ...original, [saved]: null };
  async function check(path, value = expected[path]) {
    const current = path === targetFile ? digest(await readRegularFile(path)) : await fingerprint(path);
    if (current !== value) throw Error('内容变化或归属不明：' + path);
  }
  async function verify(state = expected) {
    for (const [path, value] of Object.entries(state)) await check(path, value);
  }
  async function discardStage() {
    if (expected[saved] === null && !report.completed.includes('source') && await fingerprint(staged) === targetDigest) {
      await rm(staged, { recursive: true });
    }
  }
  async function replace(install) {
    await checkpoint('replace-source');
    await verify();
    await check(staged, targetDigest);
    await check(source);
    await rename(source, saved);
    expected[saved] = original[source];
    expected[source] = null;
    await check(source);
    await rename(staged, source);
    expected[source] = targetDigest;
    report.completed.push('source');
    await checkpoint('install');
    await verify();
    await check(destination);
    try { await install(); }
    finally {
      if (original[destination] === null && await fingerprint(destination) === targetDigest) expected[destination] = targetDigest;
    }
    await check(destination, targetDigest);
    await verify();
    report.completed.push('install');
  }
  async function receipt(bytes, phase, guard) {
    await checkpoint(phase);
    const temporary = targetFile + '.' + report.requestId + '.tmp';
    if (bytes !== null) await writeFile(temporary, bytes, { flush: true });
    await guard?.();
    await verify();
    await check(targetFile);
    if (bytes === null) await rm(targetFile);
    else await rename(temporary, targetFile);
    expected[targetFile] = digest(bytes);
    await check(targetFile);
    report.completed.push(phase);
  }
  async function archive(path, name, guard) {
    const archived = expected[path];
    const isolated = path + '.isolated-' + report.requestId;
    const retained = join(backup, name);
    report.isolated = isolated;
    await checkpoint(name);
    await guard?.();
    await verify();
    await check(isolated, null);
    await check(path);
    await rename(path, isolated);
    expected[path] = null;
    await check(path);
    await check(isolated, archived);
    try { await rename(isolated, retained); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await cp(isolated, retained, { recursive: true, force: false, errorOnExist: true });
      await check(retained, archived);
      await check(isolated, archived);
      await rm(isolated, { recursive: true });
    }
    delete report.isolated;
    await check(retained, archived);
    report.completed.push(name);
  }
  async function restore(guard) {
    if (expected[saved]) {
      if (expected[source]) await archive(source, 'failed-source', guard);
      await checkpoint('restore-source');
      await guard?.();
      await verify();
      await check(source);
      await rename(saved, source);
      expected[source] = original[source];
      expected[saved] = null;
      await check(source);
      report.completed.push('restore-source');
    }
    if (expected[destination] !== original[destination]) await archive(destination, 'failed-cache', guard);
    if (expected[targetFile] !== original[targetFile]) await receipt(oldTarget, 'restore-receipt', guard);
    await guard?.();
    await verify(original);
  }
  async function reinstall(path, install) {
    await checkpoint('reinstall');
    await verify();
    await install();
    if (original[path] === null) {
      expected[path] = original[source];
      await archive(path, 'reinstalled-cache');
    }
    await verify(original);
  }
  return { replace, receipt, verify, restore, reinstall, discardStage };
}
