import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mediaProcess } from './media-process.js';
import { pageBrowserVersion } from './page-browser.js';
import { verifyMedia } from './video-media.js';
import { runPageWorker, type PageWorkerInput } from './page-worker-input.js';

let subtitleHash: string | undefined;
export function defaultSubtitleHash() {
  return subtitleHash ??= createHash('sha256').update(readFileSync(new URL('../business/default-subtitle.mjs', import.meta.url))).digest('hex');
}

let rgbEncoderAvailable: Promise<boolean> | undefined;

function supportsRgbEncoder() {
  return rgbEncoderAvailable ??= mediaProcess('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5000 })
    .then(({ stdout }) => /^[ \t]*V\S{5}[ \t]+libx264rgb(?:[ \t]|$)/m.test(stdout))
    .catch(() => { rgbEncoderAvailable = undefined; return false; });
}

function verifyDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw new Error('渲染缓存路径必须是普通目录');
  return !!stat;
}

function cachePaths(projectDirectory: string, taskId: string) {
  const cache = join(projectDirectory, '.cache');
  const directory = join(cache, 'rendered-layers');
  const staging = join(directory, `.work-${taskId}`);
  const exists = () => verifyDirectory(projectDirectory) && verifyDirectory(cache) && verifyDirectory(directory);
  return { directory, staging, exists };
}

export async function renderCachedPage(input: PageWorkerInput, assetsIdentity: Record<string, string>, config: string, taskId: string, signal: AbortSignal) {
  const { output, projectDirectory, assets, ...content } = input;
  signal.throwIfAborted();
  const encoder = !input.transparent && await supportsRgbEncoder() ? 'libx264rgb' : 'ffv1';
  signal.throwIfAborted();
  const builtin = input.subtitleText !== undefined && input.subtitle.mode === 'default' ? defaultSubtitleHash() : undefined;
  const key = createHash('sha256').update(JSON.stringify([2, pageBrowserVersion, encoder, content, assetsIdentity, builtin])).digest('hex');
  const { directory, staging, exists } = cachePaths(projectDirectory, taskId);
  const name = key + '.mkv';
  if (exists()) {
    const candidates = [join(directory, name)];
    if (verifyDirectory(staging)) candidates.push(join(staging, name));
    for (const file of candidates) {
      if (lstatSync(file, { throwIfNoEntry: false })) { verifyMedia(file); return file; }
    }
  }
  // 新缓存暂存到任务成功落盘，取消或中断时只撤销本次新增内容。
  await runPageWorker({ ...input, encoder }, config, signal);
  signal.throwIfAborted();
  exists();
  verifyDirectory(staging);
  mkdirSync(staging, { recursive: true });
  const file = join(staging, name);
  renameSync(output, file);
  return file;
}

export function discardRenderedLayers(projectDirectory: string, taskId: string) {
  const { staging, exists } = cachePaths(projectDirectory, taskId);
  let present: boolean;
  try { present = !!lstatSync(staging, { throwIfNoEntry: false }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return;
    throw error;
  }
  if (present && exists()) rmSync(staging, { recursive: true, force: true });
}

export function collectRenderedLayers(projectDirectory: string, taskId: string, keep: Set<string>) {
  const { directory, staging, exists } = cachePaths(projectDirectory, taskId);
  if (!exists()) return;
  if (verifyDirectory(staging)) {
    for (const name of readdirSync(staging)) {
      const source = join(staging, name);
      const target = join(directory, name);
      verifyMedia(source);
      if (lstatSync(target, { throwIfNoEntry: false })) verifyMedia(target);
      else renameSync(source, target);
    }
  }
  for (const name of readdirSync(directory)) {
    if (!keep.has(name)) rmSync(join(directory, name), { recursive: true, force: true });
  }
}
