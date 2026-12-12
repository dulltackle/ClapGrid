import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { test } from './helpers/resource-test.js';

const environment = readFileSync('.codex/environments/environment.toml', 'utf8');
const setup = environment.match(/^\[setup\]\s*script\s*=\s*'''([\s\S]*?)'''/m)?.[1];
if (!setup) throw new Error('未找到 Codex 工作树初始化脚本。');

test.for([
  ['22.23.4', '22.23.4', true],
  ['22.23.4', '22.23.10', true],
  ['22.23.4', '22.24.0', true],
  ['22.23.4', '22.23.3', false],
  ['22.23.4', '22.9.99', false],
  ['22.23.4', '21.99.99', false],
  ['22.23.4', '23.0.0', false],
  ['24.0.0', '24.0.0', true],
] as const)('工作树要求 %s 时，Node %s 是否执行锁定安装：%s', async ([minimum, actual, allowed], { createDirectory, command }) => {
  const cwd = createDirectory(join(tmpdir(), 'clapgrid-worktree-'));
  writeFileSync(join(cwd, '.node-version'), `${minimum}\n`);
  writeFileSync(join(cwd, 'version.cjs'), `Object.defineProperty(process.versions, 'node', { value: '${actual}' });`);
  const result = await command('sh', ['-c', `npm() { echo "npm $*"; }\n${setup}`], {
    cwd, env: { ...process.env, NODE_OPTIONS: '--require=./version.cjs' },
  });
  expect(result.status, result.stderr).toBe(allowed ? 0 : 1);
  expect(result.stdout.trim()).toBe(allowed ? 'npm ci --no-audit --no-fund' : '');
  if (!allowed) {
    expect(result.stderr).toContain('Node 版本不符');
    expect(result.stderr).toContain(minimum);
    expect(result.stderr).toContain(actual);
  }
});
