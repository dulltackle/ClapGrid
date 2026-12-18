import { test } from './helpers/resource-test.js';
import { finished, ready } from './helpers/export-project.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { join } from 'node:path';

for (const { name, blackOrders, interval } of [
  { name: '中间恰好一秒', blackOrders: [2], interval: { start: 1, end: 2 } },
  { name: '跨两个片段至片尾', blackOrders: [2, 3], interval: { start: 1, end: 3 } },
  { name: '片尾恰好一秒', blackOrders: [3], interval: { start: 2, end: 3 } },
]) test(`黑场${name}时按全片时间定位且允许导出`, { timeout: 60000 }, async ({ createDirectory, execBytes, openBusiness }) => {
  const { business, root, asset, waitSpeech, compose } = await ready({ createDirectory, execBytes, openBusiness }, { duration: 1 });
  const black = join(root, 'black.mp4');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x96:r=25:d=1', '-c:v', 'libx264', black]);
  const token = business.acquire('codex');
  const blackAsset = await business.importVideo(token, { sourcePath: black });
  const segments = business.addSegment('第三句字幕', token).segments;
  const third = segments[2]!;
  await business.modifyBatch(token, { changes: segments.slice(1).map(segment => ({
    kind: 'video', expected: segment, assetId: blackOrders.includes(segment.order) ? blackAsset.id : asset.id, start: 0,
  })) });
  business.release(token);
  business.submitSpeech({ requestId: randomUUID(), segmentId: third.id }); await waitSpeech();
  await compose();

  const result = await finished(business, business.submitExport().id);
  expect(result, JSON.stringify(result)).toMatchObject({ state: 'succeeded', technicalChecks: { blackIntervals: [interval] } });
  const blackWarnings = result.warnings.filter(warning => warning.message.includes('黑场'));
  expect(blackWarnings).toEqual(blackOrders.map(order => ({
    order, segmentId: segments[order - 1]!.id, field: 'video',
    message: `检测到黑场 ${interval.start.toFixed(1)}–${interval.end.toFixed(1)} 秒（全片时间），可能为有意设计`,
  })));
});
