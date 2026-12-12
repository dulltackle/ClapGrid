import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import { billingServer } from '../src/billing/server.js';
import { billingProviders } from '../src/billing/providers.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(points = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'clapgrid-credits-'));
  const charged = new Set<string>();
  const state = { points, dropReceipt: false, failImage: false, owner: '', invalidAccess: false };
  const upstream = vi.fn<typeof fetch>(async (url, options) => {
    const input = JSON.parse(String(options?.body));
    if (String(url).endsWith('/access')) {
      state.owner = input.user_id;
      return Response.json({ access: state.invalidAccess ? 'unknown' : 'granted', entitlement: { type: 'quota', remaining: state.points } });
    }
    if (String(url).endsWith('/consume')) {
      expect(input.user_id).toBe(state.owner);
      if (!charged.has(input.idempotency_key)) {
        if (state.points < input.amount) return Response.json({ error: { code: 'insufficient_quota' } }, { status: 409 });
        charged.add(input.idempotency_key);
        state.points -= input.amount;
      }
      if (state.dropReceipt) { state.dropReceipt = false; throw new Error('模拟回执丢失'); }
      return Response.json({ consumed: input.amount, entitlement: { type: 'quota', remaining: state.points } });
    }
    if (String(url).endsWith('/images/generations')) {
      expect(input.model).toBe('seedream-5.0-flash');
      return Response.json({ data: state.failImage ? [] : [{ b64_json: Buffer.from([255,216,255,217]).toString('base64') }] });
    }
    expect(String(url)).toMatch(/\/tts\/unidirectional$/);
    return new Response('data: {"code":0,"data":"SUQz"}\n\ndata: {"code":20000000}\n\n');
  });
  const providers = billingProviders('sandbox', () => 'fixture', 'fixture', upstream);
  const path = join(dir, 'ledger.sqlite');
  let server = billingServer(path, providers);
  async function listen() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  async function stop() { const closed = once(server, 'close'); server.close(); await closed; }
  await listen();
  cleanup.push(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const token = randomBytes(32).toString('hex');
  function call(method: string, path: string, body?: unknown, credential = token) {
    return fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + path, {
      method, headers: { authorization: 'Bearer ' + credential }, body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const account = await (await call('POST', '/account')).json();
  const speech = (text: string, id = randomUUID()) => call('POST', '/jobs', { id, input: { kind: 'speech', text } });
  const image = (id = randomUUID()) => call('POST', '/jobs', { id, input: { kind: 'image', prompt: '灯塔' } });
  return { call, speech, image, state, charged, upstream, account, restart: async () => { await stop(); server = billingServer(path, providers); await listen(); } };
}

test('配音额度跨任务累计，500 字符边界、零积分时使用余量和单张配图分别结算', async () => {
  const f = await fixture(3);
  const first = await (await f.speech('猹'.repeat(80))).json();
  expect(first).toMatchObject({ points: 1, charactersLeft: 420 });
  expect(await (await f.image()).json()).toMatchObject({ points: 1, charactersLeft: 420 });
  expect(await (await f.speech('字'.repeat(421))).json()).toMatchObject({ points: 1, charactersLeft: 499 });
  expect(await (await f.speech('𠮷'.repeat(499))).json()).toMatchObject({ points: 0, charactersLeft: 0 });
  expect(f.state.points).toBe(0);
  expect((await f.image()).status).toBe(409);
  expect(await (await f.call('GET', '/jobs/' + first.id)).text()).toBe('ID3');
  expect(f.state.owner).toBe(f.account.userId);
});

test('扣分回执丢失时禁止交付与抢用余额；重启后恢复原任务且只扣一次', async () => {
  const f = await fixture();
  const id = randomUUID();
  f.state.dropReceipt = true;
  expect((await f.image(id)).status).toBe(502);
  expect((await f.call('GET', '/jobs/' + id)).status).toBe(404);
  expect((await f.speech('下一句')).status).toBe(409);
  await f.restart();
  expect((await f.call('POST', '/jobs/' + id)).status).toBe(200);
  expect((await f.image(id)).status).toBe(200);
  expect((await f.speech('篡改参数', id)).status).toBe(409);
  expect(f.charged.size).toBe(1);
  expect(f.state.points).toBe(9);
  expect(f.upstream.mock.calls.filter(([url]) => String(url).endsWith('/images/generations'))).toHaveLength(1);
});

test('生成失败、无效输入和不可识别权益均不会扣分，其他账户无法读取产物', async () => {
  const f = await fixture();
  const id = randomUUID();
  f.state.failImage = true;
  expect((await f.image(id)).status).toBe(502);
  expect((await f.call('POST', '/jobs/' + id)).status).toBe(409);
  expect((await f.speech(' ')).status).toBe(400);
  f.state.invalidAccess = true;
  expect((await f.speech('你好')).status).toBe(502);
  expect(f.charged.size).toBe(0);
  f.state.invalidAccess = false;
  const job = await (await f.speech('你好')).json();
  const other = randomBytes(32).toString('hex');
  expect((await f.call('GET', '/balance', undefined, other)).status).toBe(401);
  await f.call('POST', '/account', undefined, other);
  expect((await f.call('GET', '/jobs/' + job.id, undefined, other)).status).toBe(404);
});

test('两个并发请求共用一个积分时，成功交付和实际扣分各一次', async () => {
  const f = await fixture(1);
  const responses = await Promise.all([f.image(), f.image()]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  expect(f.state.points).toBe(0);
  expect(f.charged.size).toBe(1);
});

test('购买入口取自当次 access，已下架余额可读，其他不可用原因关闭访问', async () => {
  const next = vi.fn<typeof fetch>();
  const pay = billingProviders('sandbox', () => 'fixture', '', next);
  const entitlement = { type: 'quota', remaining: 0 };
  const purchase = { url: 'https://pay.watcha.cn/' };
  next.mockResolvedValueOnce(Response.json({ access: 'purchase_required', entitlement, purchase }));
  expect(await pay.balance('test-user')).toEqual({ points: 0, purchaseUrl: purchase.url });
  next.mockResolvedValueOnce(Response.json({ access: 'unavailable', reason: { code: 'purchasing_suspended' }, entitlement }));
  expect(await pay.balance('test-user')).toEqual({ points: 0, purchaseUrl: undefined });
  next.mockResolvedValueOnce(Response.json({ access: 'unavailable', reason: { code: 'invalid' }, entitlement }));
  await expect(pay.balance('test-user')).rejects.toThrow('权益暂不可用');
});
