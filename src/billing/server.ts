import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';
import { openLedger } from './ledger.js';
import { BillingError, generation, type BillingProviders } from './providers.js';

async function readInput(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw new BillingError(413, '生成请求过大');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new BillingError(400, '请求需要 JSON'); }
}
const submission = z.object({ id: z.uuid(), input: generation }).strict();

export function billingServer(path: string, providers: BillingProviders, publicHost?: string) {
  const ledger = openLedger(path, providers);
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json; charset=utf-8');
    try {
      const host = publicHost ?? '127.0.0.1:' + req.socket.localPort;
      if (req.headers.host !== host || req.headers.origin)
        throw new BillingError(403, '请求来源无效');
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw new BillingError(401, '缺少本机账户凭据');
      const route = req.method + ' ' + req.url;
      const owner = ledger.account(token, route === 'POST /account');
      if (route === 'POST /account') return res.end(JSON.stringify({ userId: owner }));
      if (route === 'GET /balance') return res.end(JSON.stringify(await ledger.balance(owner)));
      if (route === 'POST /jobs') {
        const parsed = submission.safeParse(await readInput(req));
        if (!parsed.success) throw new BillingError(400, '任务编号或生成参数无效');
        return res.end(JSON.stringify(await ledger.run(owner, parsed.data.id, parsed.data.input)));
      }
      const id = req.url?.match(/^\/jobs\/([a-f0-9-]+)$/)?.[1];
      if (!id || !z.uuid().safeParse(id).success) throw new BillingError(404, '接口不存在');
      if (req.method === 'POST') return res.end(JSON.stringify(await ledger.run(owner, id)));
      if (req.method !== 'GET') throw new BillingError(405, '请求方式不支持');
      const media = ledger.media(owner, id);
      res.setHeader('content-type', media.type);
      res.end(media.bytes);
    } catch (error) {
      res.statusCode = error instanceof BillingError ? error.status : 502;
      res.end(JSON.stringify({ error: error instanceof BillingError ? error.message : '调用结果待确认，请稍后重试原操作' }));
    }
  });
  server.on('close', ledger.close);
  return server;
}
