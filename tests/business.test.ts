import { test } from './helpers/resource-test.js';
import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { fullPage, pageProject } from './helpers/page-project.js';

test('新建项目时写入忽略整个项目数据目录的 Git 规则', ({ createDirectory, openBusiness }) => {
  const workspace = createDirectory(join(tmpdir(), 'clapgrid-workspace-'));
  const project = join(workspace, 'clapgrid');
  const workspaceIgnore = join(workspace, '.gitignore');
  writeFileSync(workspaceIgnore, 'scratch/\n');

  openBusiness(project);

  assert.equal(readFileSync(join(project, '.gitignore'), 'utf8'), '*\n');
  assert.equal(readFileSync(workspaceIgnore, 'utf8'), 'scratch/\n');
});

test('重开缺少 Git 忽略规则的已有项目时补写文件', async ({ createDirectory, openBusiness }) => {
  const project = join(createDirectory(join(tmpdir(), 'clapgrid-workspace-')), 'clapgrid');
  const ignore = join(project, '.gitignore');
  const first = openBusiness(project);
  const saved = first.addSegment('已有文案');
  await first.close();
  unlinkSync(ignore);

  assert.deepEqual(openBusiness(project).getSnapshot(), saved);
  assert.equal(readFileSync(ignore, 'utf8'), '*\n');
});

test('重开时原样保留已有的 Git 忽略文件、目录和符号链接', async ({ createDirectory, openBusiness }) => {
  const workspace = createDirectory(join(tmpdir(), 'clapgrid-workspace-'));
  const project = join(workspace, 'clapgrid');
  const ignore = join(project, '.gitignore');
  const first = openBusiness(project);
  const saved = first.getSnapshot();
  await first.close();
  writeFileSync(ignore, 'media/\n');
  const reopen = async () => {
    const business = openBusiness(project);
    assert.deepEqual(business.getSnapshot(), saved);
    await business.close();
  };

  await reopen();
  assert.equal(readFileSync(ignore, 'utf8'), 'media/\n');
  unlinkSync(ignore);

  mkdirSync(ignore);
  await reopen();
  assert.ok(lstatSync(ignore).isDirectory());
  rmdirSync(ignore);

  const target = join(workspace, 'user-ignore');
  writeFileSync(target, 'local/\n');
  symlinkSync(target, ignore);
  await reopen();
  assert.equal(readlinkSync(ignore), target);
  assert.equal(readFileSync(target, 'utf8'), 'local/\n');

  unlinkSync(target);
  await reopen();
  assert.equal(readlinkSync(ignore), target);
  assert.equal(existsSync(target), false);
});

test('Git 忽略文件写入失败时项目仍可打开和编辑', ({ createDirectory, openBusiness }) => {
  const project = join(createDirectory(join(tmpdir(), 'clapgrid-workspace-')), 'clapgrid');
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  });
  syncBuiltinESMExports();
  try {
    const snapshot = openBusiness(project).addSegment('仍可保存文案');
    assert.equal(snapshot.segments[0]?.text, '仍可保存文案');
    assert.equal(existsSync(join(project, '.gitignore')), false);
  } finally {
    write.mockRestore();
    syncBuiltinESMExports();
  }
});

test('生成片段合成预览后 Git 仍只列出工作空间源文件', { timeout: 60000 }, async ({ createDirectory, execBytes, execText, startService }) => {
  const workspace = createDirectory(join(tmpdir(), 'clapgrid-workspace-'));
  const project = join(workspace, 'clapgrid');
  await execText('git', ['init', '--quiet', workspace], { encoding: 'utf8' });
  writeFileSync(join(workspace, 'script.md'), '工作空间文案\n');
  const p = await pageProject({
    createDirectory: () => workspace,
    execBytes,
    startService: options => startService({ ...options, projectDirectory: project }),
  });
  const page = await p.importPage("window.render=()=>{document.body.style.background='red'};window.READY=true");
  await p.save([fullPage(page, p.duration)]);
  const preview = await p.task();
  assert.equal(preview.state, 'succeeded', JSON.stringify(preview));
  assert.ok(preview.output);
  assert.ok(preview.output.path.startsWith(`${project}/`));
  assert.ok(existsSync(preview.output.path));

  const status = await execText('git', ['-C', workspace, '-c', 'core.excludesFile=', 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
  assert.match(status, /^\?\? script\.md$/m);
  assert.doesNotMatch(status, /clapgrid\//);
});

test('共享业务层初始化 SQLite，重开后保留项目标识与创建时间', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-business-'));
  const first = openBusiness(directory);
  const initial = first.getSnapshot();
  await first.close(); const reopened = openBusiness(directory);

  assert.match(initial.project.id, /^[0-9a-f-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(initial.project.createdAt)));
  assert.deepEqual(reopened.getSnapshot(), initial);
  assert.deepEqual(initial.segments, []);
  assert.equal(initial.storage.database, join(directory, 'clapgrid.sqlite'));
  assert.equal(initial.storage.mediaDirectory, join(directory, 'media'));
});

test('打开格式 2 的项目时原地升级，旧片段的开口前停顿为零', ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-pause-migration-'));
  const database = join(directory, 'clapgrid.sqlite');
  const id = randomUUID();
  const legacy = new DatabaseSync(database);
  try {
    legacy.exec(`PRAGMA user_version = 2; PRAGMA journal_mode = WAL;
      CREATE TABLE segments (id TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE, text TEXT NOT NULL)`);
    legacy.prepare('INSERT INTO segments VALUES (?, ?, ?)').run(id, 1, '原有片段');
  } finally { legacy.close(); }

  const business = openBusiness(directory);
  assert.deepEqual(business.getSnapshot().segments, [{ id, order: 1, text: '原有片段', video: null, pause: 0 }]);
  assert.equal(readFileSync(database).readUInt32BE(60), 3);
  assert.equal(business.addSegment('新片段').segments[1]?.pause, 0);
});

test('新增与编辑口播片段后重开，稳定身份、文案和项目顺序保留', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-edit-'));
  const first = openBusiness(directory);
  const added = first.addSegment('第一句');
  const id = added.segments[0]!.id;
  first.addSegment('第二句');
  const saved = first.editSegment(id, '修改后的第一句\n保留换行');
  assert.deepEqual(saved.segments.map(s => [s.order, s.text]), [[1, '修改后的第一句\n保留换行'], [2, '第二句']]);
  assert.equal(saved.segments[0]!.id, id);
  await first.close(); const reopened = openBusiness(directory);

  assert.deepEqual(reopened.getSnapshot(), saved);
});

for (const entry of ['clapgrid.sqlite', 'clapgrid.sqlite-wal', 'clapgrid.sqlite-shm', 'clapgrid.sqlite-journal', 'media', 'previews']) {
  test(`拒绝项目内 ${entry} 符号链接，不触碰项目外文件`, ({ createDirectory, openBusiness }) => {
    const root = createDirectory(join(tmpdir(), 'clapgrid-boundary-'));
    const directory = join(root, 'project');
    mkdirSync(directory);
    const outside = join(root, 'outside');
    const isDirectory = entry === 'media' || entry === 'previews';
    if (isDirectory) mkdirSync(outside);
    else writeFileSync(outside, '项目外原始内容');
    symlinkSync(outside, join(directory, entry));
    assert.throws(() => openBusiness(directory), /项目.*路径/);
    if (!isDirectory) assert.equal(readFileSync(outside, 'utf8'), '项目外原始内容');
  });
}

test('拒绝把普通文件用作片段合成预览目录', ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-boundary-'));
  const path = join(directory, 'previews');
  writeFileSync(path, '用户文件');
  assert.throws(() => openBusiness(directory), /项目存储路径不安全：previews/);
  assert.equal(readFileSync(path, 'utf8'), '用户文件');
});
