import { randomUUID } from 'node:crypto';
import { afterEach, expect, expectTypeOf, test, vi } from 'vitest';
import { codexClient, contactSheet, panelClient } from '../src/shared/client.js';
import { defaultExportSettings, defaultVoice, type SetBackgroundMusic } from '../src/shared/contracts.js';

const url = 'http://127.0.0.1:48762/binding/current';
const segmentId = randomUUID();
const speech = { requestId: randomUUID(), segmentId };
const sampling = { times: [0] };
const panel = panelClient(url);
const codex = codexClient(url);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function captureRequests() {
  const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ error: '受控拒绝' }, { status: 409 }));
  vi.stubGlobal('fetch', request);
  return request;
}

for (const [source, client, prefix] of [['面板', panel, '/api/'], ['Codex', codex, '/api/codex/']] as const) {
  test(source + '发起配音、声音设置、导出和页面检查时，取消信号不改变路径', async () => {
    const request = captureRequests();
    const actions: Record<string, (signal?: AbortSignal) => Promise<unknown>> = {
      'speech/submit': signal => client.submitSpeech(speech, signal),
      'speech/voice': signal => client.setVoice(defaultVoice, signal),
      'speech/batch': signal => client.submitSpeechBatch({ requestId: speech.requestId, mode: 'generate', scope: { kind: 'all' } }, signal),
      'exports/submit': signal => client.submitExport(signal),
      'visual-previews/submit': signal => client.previewSegment(segmentId, signal),
      'page/check': signal => client.checkPage({ segmentId }, signal),
      'page/frames': signal => client.pageFrames({ segmentId, sampling }, signal),
    };
    for (const [path, run] of Object.entries(actions)) {
      for (const signal of [undefined, new AbortController().signal]) {
        await expect(run(signal)).rejects.toThrow('受控拒绝');
        expect(request).toHaveBeenLastCalledWith(url + prefix + path, expect.objectContaining(signal ? { signal } : { method: 'POST' }));
      }
    }
  });
}

test('接触印样始终读取已有产物', async () => {
  const request = captureRequests();
  for (const signal of [undefined, new AbortController().signal]) {
    await expect(contactSheet(url, { taskId: segmentId, sampling }, signal)).rejects.toThrow('受控拒绝');
    expect(request).toHaveBeenLastCalledWith(url + '/api/exports/contact-sheet', expect.anything());
  }
});

const settings = { expected: defaultExportSettings, settings: defaultExportSettings };
const music = { expected: null, sourcePath: null };
const rename = { assetId: segmentId, expectedName: '旧名', name: '新名' };
const writes = [
  ['video/import', 'import-video', (token: string, signal?: AbortSignal) => panel.importVideo('/clip.mp4', token, signal), (signal?: AbortSignal) => codex.importVideo('/clip.mp4', signal)],
  ['material/import', 'import-material', (token: string, signal?: AbortSignal) => panel.importMaterial('/image.png', token, signal), (signal?: AbortSignal) => codex.importMaterial('/image.png', signal)],
  ['material/rename', 'rename-material', (token: string, signal?: AbortSignal) => panel.renameMaterial(rename, token, signal), (signal?: AbortSignal) => codex.renameMaterial(rename, signal)],
  ['export-settings', 'export-settings', (token: string, signal?: AbortSignal) => panel.saveExportSettings(settings, token, signal), (signal?: AbortSignal) => codex.saveExportSettings(settings, signal)],
  ['background-music', 'background-music', (token: string, signal?: AbortSignal) => panel.setBackgroundMusic(music, token, signal), (signal?: AbortSignal) => codex.setBackgroundMusic(music, signal)],
] as const;

test('面板写入携带修改权凭据，Codex 写入不携带，取消信号不影响路径', async () => {
  const request = captureRequests();
  for (const [panelPath, codexPath, fromPanel, fromCodex] of writes) {
    for (const signal of [undefined, new AbortController().signal]) {
      await expect(fromPanel('current', signal)).rejects.toThrow('受控拒绝');
      await expect(fromCodex(signal)).rejects.toThrow('受控拒绝');
      expect(request).toHaveBeenCalledTimes(2);
      const [first, user] = request.mock.calls[0]!;
      const [second, chat] = request.mock.calls[1]!;
      expect(first).toBe(url + '/api/' + panelPath);
      expect(second).toBe(url + '/api/codex/' + codexPath);
      expect(new Headers(user.headers).get('X-Edit-Token')).toBe('current');
      expect(new Headers(chat.headers).has('X-Edit-Token')).toBe(false);
      expect(user.body).toEqual(chat.body);
      if (signal) {
        expect(user.signal).toBe(signal);
        expect(chat.signal).toBe(signal);
      }
      request.mockClear();
    }
  }
});

test('面板修改权凭据缺失或为空时不发出任何请求', async () => {
  const request = captureRequests();
  for (const token of [undefined, '', '   ']) {
    for (const [, , fromPanel] of writes) {
      await expect(fromPanel(token!)).rejects.toThrow('修改权凭据');
    }
    await expect(panel.setBackgroundMusic({ expected: null, file: new File([], 'sound.mp3') }, token!)).rejects.toThrow('修改权凭据');
  }
  expect(request).not.toHaveBeenCalled();
});

test('面板凭据在类型上必填，Codex 不接受背景乐文件上传', () => {
  type Write = 'importVideo' | 'importMaterial' | 'renameMaterial' | 'saveExportSettings' | 'setBackgroundMusic';
  expectTypeOf<Parameters<(typeof panel)[Write]>>().toExtend<[unknown, string, AbortSignal?]>();
  expectTypeOf(codex.setBackgroundMusic).parameter(0).toEqualTypeOf<SetBackgroundMusic>();
});

test('无外部信号时按操作设置限时，Codex 导出设置预留完整交接窗口', async () => {
  const request = captureRequests();
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    for (const client of [panel, codex]) {
      await Promise.allSettled([
        client.submitSpeech(speech), client.setVoice(defaultVoice),
        client.submitSpeechBatch({ requestId: speech.requestId, mode: 'generate', scope: { kind: 'all' } }),
        client.submitExport(), client.previewSegment(segmentId),
        client.pageFrames({ segmentId, sampling }), client.checkPage({ segmentId }),
      ]);
    }
    for (const [, , fromPanel, fromCodex] of writes) {
      await Promise.allSettled([fromPanel('current'), fromCodex()]);
    }
    expect(request).toHaveBeenCalledTimes(24);
    const limits = new Map([
      ['/api/speech/submit', 5000], ['/api/speech/voice', 5000],
      ['/api/codex/speech/submit', 30000], ['/api/codex/speech/voice', 30000],
      ['/api/material/rename', 30000], ['/api/codex/rename-material', 30000],
      ['/api/export-settings', 45000], ['/api/codex/export-settings', 61000],
    ]);
    for (const prefix of ['/api/', '/api/codex/']) {
      for (const action of ['speech/batch', 'exports/submit', 'visual-previews/submit']) limits.set(prefix + action, 30000);
    }
    const stopped = new Map<string, number>();
    const started = Date.now();
    for (const [path, init] of request.mock.calls) {
      const route = path.slice(url.length);
      if (!limits.has(route)) expect(init.signal, route).toBeUndefined();
      init.signal?.addEventListener('abort', () => stopped.set(route, Date.now() - started));
    }
    vi.runAllTimers();
    expect(stopped).toEqual(limits);
  } finally { vi.useRealTimers(); }
});

test('显式取消终止正在等待的请求', async () => {
  const controller = new AbortController();
  vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason));
  }));
  const pending = codex.setVoice(defaultVoice, controller.signal);
  controller.abort(new Error('停止等待'));
  await expect(pending).rejects.toThrow('停止等待');
});
