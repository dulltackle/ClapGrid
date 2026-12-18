import { test } from './helpers/resource-test.js';
import { speechState } from './helpers/speech-state.js';
import { expect } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mediaScope } from '../src/business/media-guardian.js';
import { createBusinessMcp } from '../src/mcp/server.js';
import { modifyBatch, panelClient, queryExports, querySpeech, queryStatus } from '../src/shared/client.js';
import { defaultVoice } from '../src/shared/contracts.js';
import recording from './fixtures/tokendance-speech/captures.json' with { type: 'json' };

test('缺凭据时提交前拒绝且不发送付费请求', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-'));
  let calls = 0;
  const business = openBusiness(directory, { key: () => '', configPath: '/tmp/runtime/.env', fetch: async () => { calls++; throw new Error(); } });

  {
    const segment = business.addSegment('你好').segments[0]!;
    assert.throws(() => business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id }), /\/tmp\/runtime\/\.env.*TOKENDANCE_KEY/);
    assert.equal(calls, 0);
    assert.equal(business.getSpeechStatus().tasks.length, 0);
  }
});

test('受理后持续锁定、重发去重，完整成功音频及输入快照重开仍保留', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-'));
  let finish!: (response: Response) => void;
  let calls = 0;
  const runtime = { key: () => 'secret', configPath: '/tmp/runtime/.env', fetch: (async (url, options) => {
    calls++;
    assert.equal(url, 'https://tokendance.space/gateway/ark/v3/tts/unidirectional');
    assert.equal(new Headers(options?.headers).get('X-Api-Resource-Id'), 'seed-tts-2.0');
    assert.deepEqual(JSON.parse(String(options?.body)).req_params, { text: '你好', speaker: 'zh_female_vv_uranus_bigtts', audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: 0, enable_subtitle: true } });
    return await new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch };
  let business = openBusiness(directory, runtime);

  {
    const segment = business.addSegment('你好').segments[0]!;
    const input = { requestId: randomUUID(), segmentId: segment.id };
    const task = business.submitSpeech(input);
    assert.equal(task.state, 'accepted');
    assert.equal(business.submitSpeech(input).id, task.id);
    assert.throws(() => business.acquire('user'), /配音/);
    assert.throws(() => business.addSegment('不能写'), /配音/);
    assert.throws(() => business.submitSpeech({ ...input, requestId: randomUUID() }), /配音/);
    business.release(randomUUID());
    assert.equal(business.getSpeechStatus().locked, true);
    await new Promise(resolve => setImmediate(resolve));
    finish(new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n'));
    await expect.poll(() => business.getSpeechStatus().locked).toBeFalsy();
    assert.equal(business.getSpeechStatus().tasks[0]?.state, 'succeeded');
    assert.equal(calls, 1);
    assert.equal(business.getSpeechStatus().audio[0]?.valid, true);
    assert.equal(JSON.stringify(business.getSpeechStatus()).includes('secret'), false);
    await business.close();
    business = openBusiness(directory, { ...runtime, key: () => 'changed' });
    assert.equal(business.submitSpeech(input).id, task.id);
    assert.equal(business.getSpeechStatus().audio[0]?.valid, true);
    assert.equal(calls, 1);
  }
});

test('统一声音保存并校验范围，改变输入只改变配音有效性', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-'));
  const runtime = { key: () => 'secret', configPath: '/tmp/runtime/.env', fetch: (async () => new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n')) as typeof fetch };
  let business = openBusiness(directory, runtime);

  {
    const segment = business.addSegment('原文').segments[0]!;
    business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await expect.poll(() => business.getSpeechStatus().locked).toBe(false);
    assert.throws(() => business.setVoice({ speaker: 'zh_female_vv_uranus_bigtts', speechRate: 101 }));
    assert.throws(() => business.setVoice({ speaker: 'zh_female_vv_uranus_bigtts', speechRate: 0, loudness: 50 }));
    business.setVoice({ speaker: 'zh_male_ruyayichen_saturn_bigtts', speechRate: -50 });
    assert.equal(business.getSpeechStatus().audio[0]?.valid, false);
    await business.close(); business = openBusiness(directory, runtime);
    assert.equal(business.getSpeechStatus().voice.speechRate, -50);
    business.setVoice({ speaker: 'zh_female_vv_uranus_bigtts', speechRate: 0 });
    assert.equal(business.getSpeechStatus().audio[0]?.valid, true);
    business.editSegment(segment.id, '新文');
    assert.equal(business.getSpeechStatus().audio[0]?.valid, false);
    business.editSegment(segment.id, '原文');
    assert.equal(business.getSpeechStatus().audio[0]?.valid, true);
  }
});

test('字级时间戳随有效配音保存、恢复和更新，末字不超过解码时长', async ({ createDirectory, execBytes, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-timestamps-'));
  const path = join(directory, 'sample.mp3');
  await execBytes('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=sample_rate=24000:duration=0.6', '-c:a', 'libmp3lame', path]);
  const data = readFileSync(path).toString('base64');
  const { text, frames } = recording.captures.single;
  let nextFrames = frames;
  const runtime = { key: () => 'controlled', configPath: 'controlled', fetch: async () => new Response(
    [{ code: 0, data }, ...nextFrames, { code: 20000000 }].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
  ) };
  let business = openBusiness(join(directory, 'project'), runtime);
  const segment = business.addSegment(text).segments[0]!;
  const generate = async () => {
    const task = business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await expect.poll(() => business.getSpeechStatus().locked).toBe(false);
    return task.id;
  };
  const original = await generate();
  const current = () => business.getCurrentSpeech(segment.id);
  const timestamps = [
    { word: '风', startTime: 0.045, endTime: 0.235, confidence: 0.8117268 },
    { word: '起', startTime: 0.235, endTime: 0.465, confidence: 0.8936036 },
    { word: '了。', startTime: 0.465, endTime: 0.6, confidence: 0.93361443 },
  ];
  expect(current()).toEqual({ path: business.getSpeechAudio(original), timestamps });
  expect(business.getSpeechStatus().audio[0]).not.toHaveProperty('timestamps');

  await business.close();
  business = openBusiness(join(directory, 'project'), runtime);
  expect(current().timestamps).toEqual(timestamps);
  business.editSegment(segment.id, '风停了。');
  expect(current).toThrow('配音待更新');
  business.editSegment(segment.id, text);
  business.setVoice({ ...defaultVoice, speechRate: 10 });
  expect(current).toThrow('配音待更新');
  business.setVoice(defaultVoice);
  expect(current().timestamps).toEqual(timestamps);

  nextFrames = [];
  const regenerated = await generate();
  expect(current()).toEqual({ path: business.getSpeechAudio(regenerated), timestamps: undefined });
});

test('关闭时中断配音时长探测，重开后仍可读取已完整收到的音频', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-probe-close-'));
  const { text, frames } = recording.captures.single;
  const runtime = { key: () => 'controlled', configPath: 'controlled', fetch: async () => new Response(
    [{ code: 0, data: 'SUQz' }, ...frames, { code: 20000000 }].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
  ) };
  let business = openBusiness(directory, runtime);
  const segment = business.addSegment(text).segments[0]!;
  let probing = false;
  const task = mediaScope.run(async (_command, _args, { signal }) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    probing = true;
  }), () => business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id }));
  await expect.poll(() => probing).toBe(true);
  await business.close();

  business = openBusiness(directory, runtime);
  expect(business.getSpeechStatus().tasks[0]?.state).toBe('succeeded');
  const audio = business.getCurrentSpeech(segment.id);
  expect(audio).toEqual({ path: business.getSpeechAudio(task.id), timestamps: undefined });
  expect(readFileSync(audio.path, 'utf8')).toBe('ID3');
});

test('服务异常不重试，失败保留旧配音；中断任务重开标记未知且不重新请求', async ({ createDirectory, openBusiness }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-'));
  let calls = 0;
  const runtime = { key: () => 'key', configPath: '/tmp/runtime/.env', fetch: (async (_url, input) => {
    calls++;
    if (calls === 1) return new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n');
    if (calls === 2) return new Response('data: {"code":0,"data":"SUQz"}\n\n');
    return new Promise<Response>((_resolve, reject) => { input?.signal?.addEventListener('abort', () => reject(input.signal?.reason), { once: true }); });
  }) as typeof fetch };
  let business = openBusiness(directory, runtime);

  {
    const segment = business.addSegment('保留旧配音').segments[0]!;
    business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await expect.poll(() => business.getSpeechStatus().locked).toBe(false);
    business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await expect.poll(() => business.getSpeechStatus().locked).toBe(false);
    assert.equal(calls, 2);
    assert.equal(business.getSpeechStatus().audio.length, 1);
    assert.equal(business.getSpeechStatus().audio[0]?.valid, true);
    const failed = business.getSpeechStatus().tasks.at(-1)!;
    assert.equal(failed.state, 'unknown'); assert.match(failed.message, /结果未知，可能已计费/);
    assert.throws(() => business.getSpeechAudio(failed.id), /完整音频不存在/);
    const interrupted = { requestId: randomUUID(), segmentId: segment.id };
    business.submitSpeech(interrupted);
    await new Promise(resolve => setImmediate(resolve));
    await business.close(); business = openBusiness(directory, runtime);
    assert.equal(business.submitSpeech(interrupted).state, 'unknown');
    assert.equal(calls, 3); assert.equal(business.getSpeechStatus().locked, false);
  }
});

test('按任务 ID 等待配音，忽略同一片段的历史终态并等到新任务开始运行', async ({ createDirectory, openBusiness, openConnection }) => {
  const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-phase-'));
  let pending: Promise<void> | undefined;
  const business = openBusiness(directory, { key: () => 'controlled', configPath: 'controlled', fetch: async () => {
    await pending;
    return new Response('', { status: 401 });
  } });
  const segmentId = business.addSegment('再次配音').segments[0]!.id;
  const previous = business.submitSpeech({ requestId: randomUUID(), segmentId });
  await speechState(() => business.getSpeechStatus(), previous.id, 'failed');
  const before = business.getSpeechStatus();
  pending = new Promise<void>(resolve => { openConnection(() => ({ close: resolve })); });
  const task = business.submitSpeech({ requestId: randomUUID(), segmentId });
  const queued = business.getSpeechStatus();
  expect(queued.tasks.at(-1)?.state).toBe('accepted');
  const snapshots = [before, queued];
  const read = () => snapshots.shift() ?? business.getSpeechStatus();
  expect(await speechState(read, task.id, 'running')).toMatchObject({ id: task.id, state: 'running' });
});

for (const [status, state] of [[401, 'failed'], [500, 'unknown'], [200, 'succeeded']] as const) {
  test(`等待配音运行阶段时，${state} 任务立即报告原始消息且不泄露输入`, async ({ createDirectory, openBusiness }) => {
    const directory = createDirectory(join(tmpdir(), 'clapgrid-speech-phase-'));
    let requests = 0;
    const business = openBusiness(directory, { key: () => 'controlled', configPath: 'controlled', fetch: async () => {
      requests++;
      return new Response(status === 200 ? 'data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n' : '供应商响应正文', { status });
    } });
    const segment = business.addSegment('不应出现在诊断中的口播').segments[0]!;
    const task = business.submitSpeech({ requestId: randomUUID(), segmentId: segment.id });
    await expect.poll(() => business.getSpeechStatus().locked).toBe(false);
    const finished = business.getSpeechStatus().tasks.find(item => item.id === task.id)!;
    expect(finished.state).toBe(state);
    if (status === 500) expect(finished.message).toMatch(/服务错误（HTTP 500）.*结果未知，可能已计费/);

    let reads = 0;
    const started = performance.now();
    const error = await speechState(() => {
      reads++;
      return business.getSpeechStatus();
    }, task.id, 'running').then(() => undefined, error => error as Error);
    expect(performance.now() - started).toBeLessThan(4000);
    expect(reads).toBe(1);
    expect(requests).toBe(1);
    expect(error?.message).toContain(task.id);
    expect(error?.message).toContain('running');
    expect(error?.message).toContain(state);
    expect(error?.message).toContain(finished.message);
    expect(error?.message).not.toContain(finished.input.text);
    expect(error?.message).not.toContain(finished.input.voice.speaker);
    expect(error?.message).not.toContain('speechRate');
    expect(error?.message).not.toContain('供应商响应正文');
  });
}

test('批量配音首条结果未知时，第二条仍在运行且 HTTP 和 MCP 都拒绝导出', async ({ createDirectory, openConnection, startService }) => {
  const root = createDirectory(join(tmpdir(), 'clapgrid-speech-mixed-'));
  const panelDirectory = join(root, 'panel');
  mkdirSync(panelDirectory);
  writeFileSync(join(panelDirectory, 'index.html'), '测试');
  const requests: (string | null)[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const { url } = await startService({ projectDirectory: join(root, 'project'), panelDirectory, port: 0, speechRuntime: {
    key: () => 'controlled', configPath: 'controlled', fetch: async (_url, options) => {
      requests.push(new Headers(options?.headers).get('X-Api-Request-Id'));
      if (requests.length === 1) return new Response('', { status: 500 });
      await pending;
      return new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n');
    },
  } });
  openConnection(() => ({ close: finish }));
  const mcp = openConnection(() => createBusinessMcp(url));
  const client = openConnection(() => new Client({ name: '批量配音导出锁回归', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  await modifyBatch(url, { changes: [{ kind: 'add', text: '第一条' }, { kind: 'add', text: '第二条' }] });
  const exports = await queryExports(url);
  const panel = panelClient(url);
  const batch = await panel.submitSpeechBatch({ requestId: randomUUID(), mode: 'generate', scope: { kind: 'all' } });
  expect(batch.summary.accepted).toBe(2);
  const firstId = batch.results[0]!.taskId!;
  const secondId = batch.results[1]!.taskId!;
  const second = await speechState(() => querySpeech(url), secondId, 'running');
  expect(second.id).toBe(secondId);
  const first = await speechState(() => querySpeech(url), firstId, 'unknown');
  expect(first.message).toMatch(/服务错误（HTTP 500）/);
  let reads = 0;
  await expect(speechState(() => {
    reads++;
    return querySpeech(url);
  }, firstId, 'running')).rejects.toThrow(first.message);
  expect(reads).toBe(1);
  expect((await queryStatus(url)).taskLocked).toBe(true);
  await expect(panel.submitExport()).rejects.toThrow('配音任务尚未结束');
  const rejected = await client.callTool({ name: 'clapgrid_submit_export', arguments: {} });
  expect(rejected.isError).toBe(true);
  expect(JSON.stringify(rejected.content)).toContain('配音任务尚未结束');
  expect(await queryExports(url)).toEqual(exports);

  finish();
  await speechState(() => querySpeech(url), secondId, 'succeeded');
  await expect.poll(async () => (await queryStatus(url)).taskLocked).toBe(false);
  expect(requests).toEqual([first.requestId, second.requestId]);
  expect(await queryExports(url)).toEqual(exports);
});
