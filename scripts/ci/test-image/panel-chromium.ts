import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const core = import.meta.resolve('playwright-core/package.json');
const manifest = JSON.parse(readFileSync(new URL('browsers.json', core), 'utf8'));
const expected = manifest.browsers.find((entry: { name: string }) => entry.name === 'chromium')?.browserVersion;
if (typeof expected !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(expected)) {
  throw new Error('playwright-core/browsers.json 缺少 Chromium 完整版本号。');
}

async function installedVersion() {
  const browser = await chromium.launch({ channel: 'chromium' });
  try { return browser.version(); }
  finally { await browser.close(); }
}

export async function preparePanelChromium({ replaceMismatch = false } = {}) {
  const path = chromium.executablePath();
  let actual = existsSync(path) ? await installedVersion() : undefined;
  if (!actual || (replaceMismatch && actual !== expected)) {
    const cli = fileURLToPath(new URL('cli.js', core));
    // 同一修订号可能已有不同补丁，只允许在临时容器中覆盖已安装的浏览器。
    const args = ['install', '--no-remove', '--no-shell', 'chromium'];
    if (actual) {
      console.log(`CI 镜像中的 Chromium 为 ${actual}，重新安装 ${expected}。`);
      args.push('--force');
    }
    execFileSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
    actual = await installedVersion();
  }
  if (actual !== expected) {
    throw new Error(`面板 Chromium 为 ${actual}，playwright-core/browsers.json 要求 ${expected}（${path}）。请将 PLAYWRIGHT_BROWSERS_PATH 指向空目录后重试。`);
  }
  console.log(`Playwright Chromium ${actual} (${path})`);
}
