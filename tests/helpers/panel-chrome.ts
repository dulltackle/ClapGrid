import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const image = readFileSync(new URL('../../scripts/ci/test-image/Dockerfile', import.meta.url), 'utf8');
const version = image.match(/^ARG CHROME_VERSION=(\d+\.\d+\.\d+\.\d+)$/m)?.[1];
const digest = image.match(/^ARG CHROME_SHA256=([a-f0-9]{64})$/m)?.[1];
if (!version || !digest) throw new Error('无法读取 CI 镜像的 Chrome 版本或 SHA-256。');

const cache = resolve(import.meta.dirname, '../../.cache');
const directory = join(cache, `chrome-${version}`);
const local = process.platform === 'linux' && process.arch === 'x64' && !process.env.CHROME_BIN;
export const executablePath = local ? join(directory, 'chrome-linux64', 'chrome') : process.env.CHROME_BIN || undefined;

// 仅在 Playwright 实际运行时准备浏览器，配置加载和 --list 保持离线。
export default function preparePanelChrome() {
  if (!executablePath) return;
  // 沙箱中的用户配置目录可能只读，Chrome 仍需为崩溃报告创建目录。
  if (process.platform === 'linux') process.env.CHROME_CONFIG_HOME ??= join(cache, 'panel-chrome-config');
  if (local && !existsSync(executablePath)) {
    mkdirSync(directory, { recursive: true });
    const staging = mkdtempSync(join(cache, 'chrome-'));
    try {
      console.log(`正在准备面板测试用 Chrome ${version}…`);
      const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/chrome-linux64.zip`;
      execFileSync('curl', ['-fsSL', '--retry', '3', '-o', 'chrome.zip', url], { cwd: staging, stdio: 'inherit' });
      execFileSync('sha256sum', ['-c', '-'], { cwd: staging, input: `${digest}  chrome.zip\n` });
      execFileSync('unzip', ['-q', 'chrome.zip'], { cwd: staging });
      try { renameSync(join(staging, 'chrome-linux64'), join(directory, 'chrome-linux64')); }
      catch (error) { if (!existsSync(executablePath)) throw error; }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  const actual = execFileSync(executablePath, ['--version'], { encoding: 'utf8' }).trim();
  if (actual.split(/\s+/).includes(version!)) return;
  if (local) throw new Error(`缓存的浏览器为 ${actual}，需要 Chrome ${version}。`);
  console.warn(`CHROME_BIN 指向 ${actual}，与 CI 的 Chrome ${version} 不同。`);
}
