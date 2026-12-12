import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { billingEnvironments } from './environment.js';

declare const CLAPGRID_REVIEW_ORIGIN: string;
async function main() {
  const reviewOrigin = typeof CLAPGRID_REVIEW_ORIGIN === 'string' ? CLAPGRID_REVIEW_ORIGIN : undefined;
  const explicitLive = process.argv[2] === '--live';
  const live = explicitLive || Boolean(reviewOrigin);
  const environment = billingEnvironments[live ? 'live' : 'sandbox'];
  const [action, value, output, ...rest] = process.argv.slice(explicitLive ? 3 : 2);
  const makesFile = ['speech', 'image', 'retry'].includes(action ?? '');
  if (rest.length || !(makesFile ? value?.trim() && output : ['account', 'balance', 'buy'].includes(action ?? '') && !value))
    throw new Error('用法：credits -- account | balance | buy | speech <文案> <输出.mp3> | image <提示词> <输出.jpg> | retry <任务编号> <输出文件>');
  if (action === 'retry' && !z.uuid().safeParse(value).success) throw new Error('任务编号无效');
  if (makesFile) {
    if (existsSync(output!)) throw new Error('输出文件已存在，请选择新路径');
    accessSync(dirname(output!), constants.W_OK);
  }
  const profile = reviewOrigin ? createHash('sha256').update(reviewOrigin).digest('hex') : '';
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), environment.directory, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'account.key');
  try { writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const token = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('本机账户凭据损坏');
  async function call(method: string, route: string, body?: unknown) {
    const origin = reviewOrigin ?? 'http://127.0.0.1:' + environment.port;
    const response = await fetch(origin + route, {
      method, redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    return response;
  }
  const registration = await call('POST', '/account');
  if (action === 'account') { console.log((await registration.json()).userId); return; }
  await registration.body?.cancel();
  if (!makesFile) {
    const balance = await (await call('GET', '/balance')).json();
    if (action === 'balance') {
      console.log('剩余 ' + balance.points + ' 积分，另有 ' + balance.charactersLeft + ' 个配音字符可用');
      return;
    }
    if (!balance.purchaseUrl) throw new Error('当前没有可用的购买入口');
    const open = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
    let purchase = new URL(balance.purchaseUrl);
    if (purchase.protocol === 'alipays:' && purchase.hostname === 'platformapi' && purchase.pathname === '/startapp') {
      const landing = new URL('https://render.alipay.com/p/s/i/');
      landing.searchParams.set('scheme', purchase.href);
      purchase = balance.purchaseQrUrl ? new URL(balance.purchaseQrUrl) : landing;
    }
    if (purchase.protocol !== 'https:' && (live || purchase.protocol !== 'http:')) throw new Error('购买入口协议无效');
    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', purchase.href] : [purchase.href];
    const child = spawn(open, args, { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('未能打开购买页')));
    });
    return;
  }
  const id = action === 'retry' ? value! : randomUUID();
  console.log('任务编号 ' + id);
  const input = action === 'speech' ? { kind: 'speech', text: value } : { kind: 'image', prompt: value };
  const receipt = await (await (action === 'retry' ? call('POST', '/jobs/' + id) : call('POST', '/jobs', { id, input }))).json();
  const media = await call('GET', '/jobs/' + id);
  writeFileSync(output!, Buffer.from(await media.arrayBuffer()), { mode: 0o600, flag: 'wx' });
  console.log('已保存 ' + output + '，本次扣 ' + receipt.points + ' 积分，剩余配音字符 ' + receipt.charactersLeft);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
