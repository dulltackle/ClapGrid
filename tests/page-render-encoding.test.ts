import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { pageBrowserVersion } from '../src/business/page-browser.js';
import { panelClient, queryExports, queryVisualPreviews } from '../src/shared/client.js';
import { fullPage, pageProject } from './helpers/page-project.js';
import { test } from './helpers/resource-test.js';

test('不透明页面使用无损 RGB 缓存，缺少编码器时预览和导出回退到 FFV1', { timeout: 90000 }, async ({ createDirectory, execBytes, execText, startService, command }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 0.64);
  writeFileSync(join(p.styleDirectory, 'lib/subtitle.js'), `
    export const subtitleRegion = { x: 0, y: 0, width: 10, height: 10 };
    export function drawSubtitle(ctx) { ctx.fillStyle = 'rgba(0,128,255,0.5)'; ctx.fillRect(2, 0, 2, 2); }
  `);
  const styleId = await p.setStyle(p.styleDirectory);
  const pageId = await p.importPage(`window.render=t=>{document.body.style.background='linear-gradient('+Math.round(t*500)+'deg,#143285,#f83b08,#ffc913)'};window.READY=true`);
  const overlayId = await p.importPage(`window.render=()=>{document.body.innerHTML='<div style="margin-left:2px;width:2px;height:2px;background:rgba(0,128,255,.5)"></div>'};window.READY=true`);
  await p.save([fullPage(pageId, p.duration), { ...fullPage(overlayId, p.duration), role: 'overlay', width: 0.25, height: 0.25, z: 1 }]);
  await p.service.close();

  const bin = join(p.root, 'bin'); mkdirSync(bin);
  const probes = join(bin, 'probes');
  writeFileSync(join(bin, 'ffmpeg'), `#!/bin/bash
set -o pipefail
for arg in "$@"; do
  case "$arg" in
    -encoders) echo encoders >> "$CLAPGRID_TEST_ENCODER_PROBES"; "$CLAPGRID_TEST_FFMPEG" "$@" | awk '$2 != "libx264rgb"'; exit $? ;;
    libx264rgb) echo "Unknown encoder 'libx264rgb'" >&2; exit 1 ;;
  esac
done
exec "$CLAPGRID_TEST_FFMPEG" "$@"
`, { mode: 0o700 });
  const ffmpeg = (await execText('which', ['ffmpeg'], { encoding: 'utf8' })).trim();
  const { speechRuntime, ...options } = p.options;
  const code = `import {startService} from ${JSON.stringify(new URL('../src/service/server.ts', import.meta.url).href)};
    const s = await startService(${JSON.stringify(options)});
    process.once('SIGTERM', async () => { await s.close(); });
    console.log(s.url);`;
  const running = command(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { timeout: 60000, env: {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAPGRID_TEST_FFMPEG: ffmpeg, CLAPGRID_TEST_ENCODER_PROBES: probes,
  } });
  const cache = join(options.projectDirectory, '.cache', 'rendered-layers');
  async function media(name: string) {
    const result = await execText('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt,width', '-of', 'json', join(cache, name)], { encoding: 'utf8' });
    return { name, ...JSON.parse(result).streams[0] as { codec_name: string; pix_fmt: string; width: number } };
  }
  async function frameHashes(name: string) {
    const frames = await execText(ffmpeg, ['-v', 'error', '-threads', '1', '-i', join(cache, name), '-pix_fmt', 'rgba', '-c:v', 'rawvideo', '-threads', '1', '-f', 'framehash', '-hash', 'sha256', '-'], { encoding: 'utf8' });
    return frames.trim().split('\n').filter(line => !line.startsWith('#')).map(line => line.split(',').at(-1)!.trim());
  }
  async function render(url: string, kind: 'preview' | 'export') {
    const task = kind === 'preview' ? await panelClient(url).previewSegment(p.segmentId) : await panelClient(url).submitExport();
    const query = kind === 'preview' ? queryVisualPreviews : queryExports;
    await expect.poll(async () => (await query(url)).locked, { timeout: 30000 }).toBe(false);
    const result = (await query(url)).tasks.find(item => item.id === task.id)!;
    expect(result, JSON.stringify(result)).toMatchObject({ state: 'succeeded' });
    return result.renderedCaches![p.segmentId]!;
  }
  let url = '';
  let fallbackKey: string;
  running.child.stdout!.on('data', chunk => { url += chunk.toString(); });
  try {
    await expect.poll(() => url.trim(), { timeout: 15000 }).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    url = url.trim();
    const fallbackKeys = await render(url, 'preview');
    expect(await render(url, 'export')).toEqual(fallbackKeys);

    const fallback = (await Promise.all(fallbackKeys.map(media))).find(layer => layer.pix_fmt === 'bgr0')!;
    expect(fallback).toMatchObject({ codec_name: 'ffv1', pix_fmt: 'bgr0' });
    fallbackKey = fallback.name;
  } finally {
    running.child.kill('SIGTERM');
    await running;
  }

  const fallbackFrames = await frameHashes(fallbackKey);
  expect(fallbackFrames).toHaveLength(Math.round(p.duration * 25));
  expect(new Set(fallbackFrames).size).toBeGreaterThan(1);
  const legacyKey = createHash('sha256').update(JSON.stringify([1, pageBrowserVersion, { styleId, pageId, width: 1920, height: 1080, duration: p.duration, fps: 25, transparent: false }, {}])).digest('hex') + '.mkv';
  expect(fallbackKey).not.toBe(legacyKey);
  copyFileSync(join(cache, fallbackKey), join(cache, legacyKey));

  const service = await startService(options);
  const layers = await Promise.all((await render(service.url, 'preview')).map(media));
  expect(layers).toHaveLength(3);
  const rgb = layers.find(layer => layer.codec_name === 'h264')!;
  expect(rgb).toMatchObject({ pix_fmt: 'gbrp', width: 1920 });
  expect(rgb.name).not.toBe(fallbackKey);
  expect(existsSync(join(cache, legacyKey))).toBe(false);
  expect(await frameHashes(rgb.name)).toEqual(fallbackFrames);
  expect(readFileSync(probes, 'utf8')).toBe('encoders\n');

  for (const [width, layer] of [[480, layers[1]], [1920, layers[2]]] as const) {
    expect(layer).toMatchObject({ codec_name: 'ffv1', pix_fmt: 'bgra', width });
    const pixels = await execBytes(ffmpeg, ['-v', 'error', '-i', join(cache, layer!.name), '-vf', 'crop=4:2:0:0,alphaextract', '-frames:v', '1', '-f', 'rawvideo', '-']);
    expect([...pixels]).toEqual([0, 0, 128, 128, 0, 0, 128, 128]);
  }
});
