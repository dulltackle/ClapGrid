import { z } from 'zod';
import { synthesize } from '../business/speech.js';
import { defaultVoice, voiceSchema } from '../shared/contracts.js';
import { billingEnvironments, type BillingEnvironment } from './environment.js';

export class BillingError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const text = z.string().min(1).max(10000).refine(value => value.trim().length > 0);
export const generation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('speech'), text, voice: voiceSchema.default(defaultVoice) }).strict(),
  z.object({ kind: z.literal('image'), prompt: text }).strict(),
]);
export type Generation = z.infer<typeof generation>;
const quota = z.object({ type: z.literal('quota'), remaining: z.number().int().nonnegative() });
const purchaseUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) ||
    (url.protocol === 'alipays:' && url.hostname === 'platformapi' && url.pathname === '/startapp');
});
const accessResponse = z.object({
  access: z.enum(['granted', 'purchase_required', 'unavailable']), entitlement: quota,
  reason: z.object({ code: z.string() }).optional(),
  purchase: z.object({ url: purchaseUrl, qr_code_url: z.url({ protocol: /^https$/ }).optional().catch(undefined) }).optional(),
});

export function billingProviders(environment: BillingEnvironment, watchaKey: () => string, modelKey: string, request = fetch) {
  async function payment(action: string, userId: string, fields = {}) {
    const key = watchaKey();
    if (!key) throw new BillingError(503, '当前环境尚未配置爱猹收服务端密钥');
    return request('https://pay.watcha.cn/v1/entitlements/' + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ entitlement_id: billingEnvironments[environment].entitlement, user_id: userId, ...fields }),
    });
  }
  return {
    async balance(userId: string) {
      const response = await payment('access', userId);
      const value = response.ok && accessResponse.safeParse(await response.json());
      if (!value || !value.success) throw new BillingError(502, '无法确认积分余额');
      const { access, entitlement, reason, purchase } = value.data;
      if (access === 'unavailable' && reason?.code !== 'purchasing_suspended') throw new BillingError(503, '权益暂不可用');
      return { points: entitlement.remaining, purchaseUrl: access === 'unavailable' ? undefined : purchase?.url,
        purchaseQrUrl: access === 'unavailable' ? undefined : purchase?.qr_code_url ?? undefined };
    },
    async consume(userId: string, points: number, key: string) {
      const response = await payment('consume', userId, { amount: points, idempotency_key: key });
      const value = await response.json();
      if (response.status === 409 && value?.error?.code === 'insufficient_quota') throw new BillingError(409, '积分不足，请补充后重试原任务');
      if (!response.ok || value?.consumed !== points || !quota.safeParse(value?.entitlement).success)
        throw new BillingError(502, '扣分结果待确认，请重试原任务');
    },
    async generate(input: Generation, job: string): Promise<Buffer> {
      if (!modelKey) throw new BillingError(503, '收费服务尚未配置模型凭据');
      if (input.kind === 'speech') {
        const result = await synthesize(input, modelKey, job, { key: () => modelKey, configPath: '', fetch: request }, AbortSignal.timeout(300000));
        return result.audio;
      }
      const response = await request('https://tokendance.space/gateway/ark/v3/images/generations', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300000),
        headers: { authorization: 'Bearer ' + modelKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'seedream-5.0-flash', prompt: input.prompt, size: '2K', response_format: 'b64_json', output_format: 'jpeg' }),
      });
      if (!response.ok) throw new BillingError(502, '标准配图生成失败');
      const value = z.object({ data: z.tuple([z.object({ b64_json: z.string().max(32 * 1024 * 1024).base64() })]) }).parse(await response.json());
      const image = Buffer.from(value.data[0].b64_json, 'base64');
      if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9)
        throw new BillingError(502, '生成服务未返回完整的 JPEG 配图');
      return image;
    },
  };
}
export type BillingProviders = ReturnType<typeof billingProviders>;
