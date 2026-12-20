import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterEach, expect, vi } from 'vitest';
import { checkPageBrowser } from '../scripts/ci/test-image/check-page-browser.js';
import { pageBrowserRevision, pageBrowserVersion } from '../src/business/page-browser.js';
import { test as baseTest } from './helpers/resource-test.js';

const test = baseTest.skipIf(process.platform !== 'linux');
const folder = process.arch === 'arm64' ? 'chrome-headless-shell-linux-arm64' : 'chrome-headless-shell-linux64';
const shell = (root: string) => join(root, `chromium_headless_shell-${pageBrowserRevision}`, folder, 'chrome-headless-shell');

function install(path: string, version = pageBrowserVersion) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh
[ "$1" = --version ] || exit 1
echo "Google Chrome for Testing ${version}"
`, { mode: 0o755 });
}

function image(root: string, runningVersion = pageBrowserVersion) {
  vi.stubEnv('CLAPGRID_RUNTIME_HOME', join(root, 'runtime'));
  vi.stubEnv('CLAPGRID_HEADLESS_SHELL', undefined);
  vi.spyOn(chromium, 'executablePath').mockReturnValue(join(root, 'chromium-123', 'chrome-linux64', 'chrome'));
  const close = vi.fn();
  const launch = vi.spyOn(chromium, 'launch').mockResolvedValue({ version: () => runningVersion, close } as unknown as Browser);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  return { launch, close, output: () => log.mock.calls.flat().join('\n') };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('多份浏览器并存时仅启动预装目标，报告路径和两个版本并关闭', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch, close, output } = image(root);
  install(shell(root));
  install(shell(join(root, 'other')));
  await checkPageBrowser(root);
  expect(launch).toHaveBeenCalledExactlyOnceWith({ executablePath: shell(root) });
  expect(close).toHaveBeenCalledOnce();
  for (const field of ['预期路径', '选中路径', '真实路径']) expect(output()).toContain(`${field}=${shell(root)}`);
  for (const field of ['预期版本', '--version', 'browser.version()']) expect(output()).toContain(`${field}=${pageBrowserVersion}`);
});

test.for(['显式路径', '用户目录', '符号链接'])('%s 指向同版本副本时拒绝启动', async (source, { createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch, output } = image(root);
  const copy = join(root, source === '显式路径' ? 'override' : 'runtime/browser/chrome-headless-shell');
  install(copy);
  if (source === '符号链接') {
    vi.stubEnv('CLAPGRID_RUNTIME_HOME', join(root, 'empty'));
    mkdirSync(dirname(shell(root)), { recursive: true });
    symlinkSync(copy, shell(root));
  } else {
    install(shell(root));
    if (source === '显式路径') vi.stubEnv('CLAPGRID_HEADLESS_SHELL', copy);
  }
  await expect(checkPageBrowser(root)).rejects.toThrow('预装路径');
  expect(output()).toContain(`真实路径=${copy}`);
  expect(launch).not.toHaveBeenCalled();
});

test('显式路径即使通过符号链接指回预装文件，也拒绝使用别名', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch, output } = image(root);
  install(shell(root));
  const alias = join(root, 'alias');
  symlinkSync(shell(root), alias);
  vi.stubEnv('CLAPGRID_HEADLESS_SHELL', alias);
  await expect(checkPageBrowser(root)).rejects.toThrow('预装路径');
  expect(output()).toContain(`选中路径=${alias}`);
  expect(output()).toContain(`真实路径=${shell(root)}`);
  expect(launch).not.toHaveBeenCalled();
});

test('目标缺失时报告真实路径解析失败，不改用其他副本', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch, output } = image(root);
  install(shell(join(root, 'other')));
  await expect(checkPageBrowser(root)).rejects.toThrow(/真实路径.*ENOENT/);
  expect(output()).toContain(`选中路径=${shell(root)}`);
  expect(launch).not.toHaveBeenCalled();
});

const nextPatch = pageBrowserVersion.replace(/\d+$/, patch => String(Number(patch) + 1));
test.for([nextPatch, pageBrowserVersion + '0'])('启动前拒绝完整版本不符的 %s', async (version, { createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch, output } = image(root);
  install(shell(root), version);
  await expect(checkPageBrowser(root)).rejects.toThrow(`--version：页面浏览器版本必须为 ${pageBrowserVersion}，实际为 ${version}`);
  expect(output()).toContain(`--version=${version}`);
  expect(launch).not.toHaveBeenCalled();
});

test('启动后版本不符时报告实际版本并关闭浏览器', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { close, output } = image(root, nextPatch);
  install(shell(root));
  await expect(checkPageBrowser(root)).rejects.toThrow(`browser.version()：页面浏览器版本必须为 ${pageBrowserVersion}，实际为 ${nextPatch}`);
  expect(output()).toContain(`browser.version()=${nextPatch}`);
  expect(close).toHaveBeenCalledOnce();
});

test('仅输出裸版本号时沿用页面渲染的拒绝规则', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch } = image(root);
  install(shell(root));
  writeFileSync(shell(root), `#!/bin/sh\necho "${pageBrowserVersion}"\n`);
  await expect(checkPageBrowser(root)).rejects.toThrow('--version');
  expect(launch).not.toHaveBeenCalled();
});

test('版本正确但启动失败时保留原因，不回退', async ({ createDirectory }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  const { launch } = image(root);
  install(shell(root));
  launch.mockRejectedValueOnce(new Error('缺少共享库'));
  await expect(checkPageBrowser(root)).rejects.toThrow('启动：缺少共享库');
  expect(launch).toHaveBeenCalledExactlyOnceWith({ executablePath: shell(root) });
});

test('命令行修改 Playwright 缓存只能改变选中路径，不能改变预装根目录', async ({ createDirectory, command }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-image-'));
  install(shell(root));
  const result = await command(process.execPath, ['--import', 'tsx', 'scripts/ci/test-image/check-page-browser.ts'], {
    env: { ...process.env, CLAPGRID_RUNTIME_HOME: root, CLAPGRID_HEADLESS_SHELL: '', PLAYWRIGHT_BROWSERS_PATH: root },
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(`预期路径=${shell('/ms-playwright')}`);
  expect(result.stdout).toContain(`选中路径=${shell(root)}`);
  expect(result.stderr).toContain('预装路径不符');
});
