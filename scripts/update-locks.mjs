import { mkdir, readFile, writeFile, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export function updateLocks(report) {
  const owned = [];
  async function acquire(paths, owner) {
    report.locks = paths;
    for (const path of paths) {
      const file = join(path, 'owner.json');
      try { await mkdir(path); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let previous;
        try { previous = JSON.parse(await readFile(file, 'utf8')); } catch { /* 仍须保留无法读取的锁。 */ }
        report.blockedBy = { path, backup: previous?.backup, requestId: previous?.requestId, pid: previous?.pid };
        throw Error('更新锁已存在，请先核对原进程与恢复记录：' + file);
      }
      try { await writeFile(file, JSON.stringify(owner), { flag: 'wx', flush: true }); }
      catch (error) {
        await rmdir(path).catch(() => { (report.warnings ??= []).push({ path, error: '锁初始化未完成' }); });
        throw error;
      }
      owned.push(path);
    }
  }
  async function release() {
    for (const path of owned.reverse()) {
      try {
        const file = join(path, 'owner.json');
        const owner = JSON.parse(await readFile(file, 'utf8'));
        if (owner.requestId !== report.requestId) throw Error('更新锁已被替换');
        await unlink(file);
        await rmdir(path);
      } catch (error) { (report.warnings ??= []).push({ path, error: error.message }); }
    }
  }
  return { acquire, release };
}
