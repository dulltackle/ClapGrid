import { expect } from 'vitest';
import type { SpeechStatus, SpeechTask } from '../../src/shared/contracts.js';

/** 在轮询外报告非预期终态，避免原始原因被重试吞掉。 */
export async function speechState(read: () => SpeechStatus | Promise<SpeechStatus>, id: string, expected: SpeechTask['state']) {
  let task: SpeechTask | undefined;
  await expect.poll(async () => {
    task = (await read()).tasks.find(task => task.id === id);
    return task?.state;
  }, { timeout: 5000, message: `配音任务 ${id} 未达到 ${expected}` }).toSatisfy(
    state => state === expected || state === 'failed' || state === 'succeeded' || state === 'unknown',
  );
  const observed = task!;
  if (observed.state !== expected) throw new Error(`配音任务 ${id} 预期 ${expected}，实际 ${observed.state}。${observed.message}`);
  return observed;
}
