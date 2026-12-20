import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import {
  pageBrowserExecutable, pageBrowserRevision, pageBrowserVersion, readPageBrowserVersion, requirePageBrowserVersion,
} from '../../../src/business/page-browser.js';

export async function checkPageBrowser(root = '/ms-playwright') {
  const folder = process.arch === 'arm64' ? 'chrome-headless-shell-linux-arm64' : 'chrome-headless-shell-linux64';
  const expected = join(root, `chromium_headless_shell-${pageBrowserRevision}`, folder, 'chrome-headless-shell');
  console.log(`预期路径=${expected} 预期版本=${pageBrowserVersion}`);
  const selected = pageBrowserExecutable(chromium.executablePath());
  console.log(`选中路径=${selected}`);
  let stage = '解析真实路径';
  try {
    const real = realpathSync(selected);
    console.log(`真实路径=${real}`);
    if (selected !== expected || real !== expected) throw new Error('Headless Shell 与预装路径不符');
    stage = '--version';
    const version = readPageBrowserVersion(selected);
    console.log(`--version=${version}`);
    requirePageBrowserVersion(version);
    stage = '启动';
    const browser = await chromium.launch({ executablePath: selected });
    try {
      stage = 'browser.version()';
      const running = browser.version();
      console.log(`browser.version()=${running}`);
      requirePageBrowserVersion(running);
      stage = '关闭';
    } finally { await browser.close(); }
  } catch (cause) {
    throw new Error(`${stage}：${cause instanceof Error ? cause.message : cause}`, { cause });
  }
}

if (import.meta.main) await checkPageBrowser();
