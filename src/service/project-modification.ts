import type { IncomingMessage, ServerResponse } from 'node:http';
import type { openBusiness } from '../business/index.js';
import type { ServiceStatus } from '../shared/contracts.js';
import type { InlineEdit } from './edit-handoff.js';

type Business = Pick<ReturnType<typeof openBusiness>, 'acquire' | 'release' | 'owns' | 'retainEdit' | 'getModification'>;
type Context = {
  request: IncomingMessage;
  response: ServerResponse;
  binding: string;
  verifyBinding: () => Promise<void>;
  acquireCodex?: (input: unknown, acquire: () => string) => Promise<string>;
  claimHandoffSave?: (inline: InlineEdit | undefined, id: string, input: unknown) => boolean;
};
type Result = { data?: Record<string, unknown> } | { status: 400 | 409; error: string };

async function readEditInput(request: IncomingMessage): Promise<{ input: unknown } | { status: number; error: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) return { status: 413, error: '请求内容过大。' };
    chunks.push(Buffer.from(chunk));
  }
  try { return { input: JSON.parse(Buffer.concat(chunks).toString('utf8')) }; }
  catch { return { status: 400, error: '编辑请求格式无效。' }; }
}

/** 请求负责协议与响应；业务仍在异步处理后、提交前核对修改权。 */
export function projectModification(business: Business, status: () => ServiceStatus) {
  const sessions = new Map<string, { binding: string; inline?: InlineEdit; close: () => void }>();
  // 一次会话可以有多个在途请求；每个请求独立登记，迟到完成不能移除另一请求。
  const pending = new Set<{ binding: string; cancel: () => void }>();
  const releaseSession = (token: string) => {
    business.release(token);
    const session = sessions.get(token);
    sessions.delete(token);
    session?.close();
  };
  const json = (response: ServerResponse, body: unknown, code = 200) => {
    const bytes = JSON.stringify(body);
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(bytes);
  };
  const reject = (response: ServerResponse, code: number, error: string) => json(response, { error }, code);
  const revoke = (binding?: string) => {
    const errors: unknown[] = [];
    const attempt = (run: () => void) => { try { run(); } catch (error) { errors.push(error); } };
    for (const [token, session] of sessions) if (binding === undefined || session.binding === binding) attempt(() => releaseSession(token));
    for (const operation of pending) if (binding === undefined || operation.binding === binding) attempt(operation.cancel);
    if (errors.length) throw new AggregateError(errors, '项目修改撤销失败');
  };
  return {
    revokeBinding: (binding: string) => revoke(binding),
    revokeAll: () => revoke(),
    userSession() { return [...sessions].find(([token]) => business.owns(token, 'user'))?.[1]; },
    openSession({ request, response, binding, verifyBinding }: Context, verifyHeartbeat: () => Promise<void>, inline?: InlineEdit) {
      if (request.method !== 'POST') { reject(response, 405, '请使用 POST 申请修改权。'); return; }
      let token: string;
      try { token = business.acquire('user', verifyBinding); }
      catch (error) { reject(response, 409, (error as Error).message); return; }
      try {
        const initial = { token, status: status() };
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        response.write(JSON.stringify(initial) + '\n');
        let checking = false;
        const timer = setInterval(() => {
          if (response.destroyed) { releaseSession(token); return; }
          if (checking) return;
          checking = true;
          void verifyHeartbeat().then(() => { if (!response.destroyed) response.write('\n'); }, () => releaseSession(token)).finally(() => { checking = false; });
        }, 1000);
        sessions.set(token, { binding, inline, close: () => { clearInterval(timer); response.end(); } });
        response.on('close', () => releaseSession(token));
      } catch {
        releaseSession(token);
        if (!response.headersSent) reject(response, 500, '读取项目失败，修改权已释放。');
        else response.destroy();
      }
    },
    releaseSession({ request, response, binding }: Pick<Context, 'request' | 'response' | 'binding'>) {
      if (request.method !== 'POST') { reject(response, 405, '请使用 POST 释放修改权。'); return; }
      const token = request.headers['x-edit-token'];
      if (typeof token !== 'string') { reject(response, 400, '缺少修改权凭据。'); return; }
      if (sessions.get(token)?.binding === binding) releaseSession(token);
      json(response, { released: true });
    },
    async handle({ request, response, binding, verifyBinding, acquireCodex, claimHandoffSave }: Context, owner: 'user' | 'codex', process: (token: string, input: unknown) => Promise<Result>, contentType = 'application/json') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST'); reject(response, 405, '请使用 POST 提交编辑。'); return;
      }
      if (request.headers['content-type']?.split(';')[0]?.trim() !== contentType) {
        reject(response, 415, `编辑请求必须使用 ${contentType}。`); return;
      }
      const isJson = contentType === 'application/json';
      const beforeHandoff = owner === 'codex' && acquireCodex && isJson;
      let input: unknown;
      if (beforeHandoff) {
        const timeout = setTimeout(() => request.destroy(), 10000);
        try {
          const body = await readEditInput(request);
          if ('error' in body) { reject(response, body.status, body.error); return; }
          input = body.input;
        } catch {
          if (!response.destroyed) reject(response, 400, '编辑请求格式无效。');
          return;
        } finally { clearTimeout(timeout); }
      }
      if (response.destroyed) return;
      let token: string;
      try {
        if (owner === 'codex') {
          const acquire = () => business.acquire(owner, verifyBinding);
          token = acquireCodex ? await acquireCodex(input, acquire) : acquire();
        }
        else {
          const supplied = request.headers['x-edit-token'];
          if (typeof supplied !== 'string' || sessions.get(supplied)?.binding !== binding || !business.owns(supplied, owner)) {
            reject(response, 409, business.getModification()?.owner === 'codex' ? 'Codex 正在修改' : '请先取得用户修改权，修改权可能已失效。'); return;
          }
          token = supplied;
        }
      } catch (error) { if (!response.destroyed) reject(response, 409, (error as Error).message); return; }
      if (response.destroyed) { if (owner === 'codex') business.release(token); return; }
      const completeEdit = business.retainEdit(token);
      const release = () => owner === 'codex' ? business.release(token) : releaseSession(token);
      const operation = { binding, cancel: release };
      pending.add(operation);
      response.on('close', () => { if (!response.writableFinished) release(); });
      const timeout = beforeHandoff ? undefined : setTimeout(() => { release(); request.destroy(); }, isJson ? 10000 : 60000);
      const received = () => clearTimeout(timeout);
      if (!isJson) request.once('end', received);
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        received();
        request.off('end', received);
        if (owner === 'codex') release();
        pending.delete(operation);
        completeEdit();
      };
      try {
        if (isJson && !beforeHandoff) {
          const body = await readEditInput(request);
          received();
          if ('error' in body) { reject(response, body.status, body.error); return; }
          input = body.input;
        }
        await verifyBinding();
        if (!business.owns(token, owner)) {
          reject(response, 409, '修改权已失效，请重新读取项目后编辑。'); return;
        }
        const handoffId = request.headers['x-edit-handoff'];
        if (handoffId !== undefined && (owner !== 'user' || typeof handoffId !== 'string' || !claimHandoffSave?.(sessions.get(token)?.inline, handoffId, input))) {
          reject(response, 409, '文案交接已失效，草稿仍可手动保存或放弃。'); return;
        }
        const result = await process(token, input);
        // 处理函数返回意味着媒体和临时文件已确认清理；响应快照也必须反映释放后的占用。
        finish();
        if (!response.destroyed) {
          if ('error' in result) reject(response, result.status, result.error);
          else json(response, result.data ? { ...result.data, status: status() } : status());
        }
      } catch {
        if (!response.destroyed) reject(response, 500, '保存失败，未确认本次编辑已保存；请检查项目目录或数据库占用后重试。');
      } finally { finish(); }
    },
  };
}
