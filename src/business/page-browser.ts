import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const pageBrowserVersion = '156.0.8078.4';
export const pageBrowserRevision = '1248';

export function requirePageBrowserVersion(version: string) {
  if (version !== pageBrowserVersion) throw new Error(`页面浏览器版本必须为 ${pageBrowserVersion}，实际为 ${version}`);
}

export function readPageBrowserVersion(executable: string) {
  const output = execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
  const separator = output.lastIndexOf(' ');
  if (separator < 0) throw new Error(`页面浏览器版本输出格式错误（${output}）`);
  return output.slice(separator + 1);
}

export function pageBrowserExecutable(bundledExecutable: string) {
  if (process.platform !== 'linux') throw new Error('页面渲染目前仅支持 Linux');
  const installed = join(process.env.CLAPGRID_RUNTIME_HOME ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'clapgrid/runtime'), 'browser/chrome-headless-shell');
  if (process.env.CLAPGRID_HEADLESS_SHELL) return process.env.CLAPGRID_HEADLESS_SHELL;
  if (existsSync(installed)) return installed;
  return join(dirname(dirname(dirname(bundledExecutable))), `chromium_headless_shell-${pageBrowserRevision}`, process.arch === 'arm64' ? 'chrome-headless-shell-linux-arm64' : 'chrome-headless-shell-linux64', 'chrome-headless-shell');
}
