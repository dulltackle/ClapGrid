import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { billingProviders } from './providers.js';
import { billingServer } from './server.js';

process.umask(0o077);
const flyApp = process.env.FLY_APP_NAME;
const volume = flyApp ? process.env.CLAPGRID_VOLUME : process.env.RAILWAY_VOLUME_MOUNT_PATH;
const host = flyApp ? flyApp + '.fly.dev' : process.env.RAILWAY_PUBLIC_DOMAIN;
const port = Number(process.env.PORT);
const paymentKey = process.env.WATCHA_LIVE_KEY?.trim();
const modelKey = process.env.TOKENDANCE_API_KEY?.trim();
if (!host || !/^(?:[a-z0-9-]+\.fly\.dev|[a-z0-9.-]+\.up\.railway\.app)$/.test(host))
  throw new Error('需要为收费服务配置托管平台公网域名');
if (!volume || !isAbsolute(volume) || !statSync(volume).isDirectory())
  throw new Error('需要为收费服务挂载持久卷');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('收费服务监听端口无效');
if (!paymentKey || !modelKey) throw new Error('正式收费服务缺少爱猹收或模型密钥');

const providers = billingProviders('live', () => paymentKey, modelKey);
const server = billingServer(join(volume, 'ledger.sqlite'), providers, host);
server.listen(port, '0.0.0.0', () => console.log('ClapGrid 正式收费服务已启动'));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
