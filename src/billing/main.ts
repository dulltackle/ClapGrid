import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { billingServer } from './server.js';
import { billingProviders } from './providers.js';
import { billingEnvironments } from './environment.js';

process.umask(0o077);
const environment = process.argv[2] === '--live' ? 'live' : 'sandbox';
const { port, directory: name } = billingEnvironments[environment];
const keyPath = environment === 'live' ? process.env.WATCHA_LIVE_KEY_FILE : process.env.WATCHA_SANDBOX_KEY_FILE;
if (!keyPath && environment === 'sandbox') throw new Error('请设置 WATCHA_SANDBOX_KEY_FILE');
const defaultPath = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), name, 'watcha.key');
function readKey(path: string) {
  const key = readFileSync(path, 'utf8').trim();
  if (!key || /\s/.test(key)) throw new Error('爱猹收凭据文件格式无效');
  return key;
}
const initialKey = keyPath ? readKey(keyPath) : undefined;
function key() {
  if (initialKey) return initialKey;
  try { return readKey(defaultPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}
const directory = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), name);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const providers = billingProviders(environment, key, process.env.TOKENDANCE_API_KEY?.trim() ?? '');
const server = billingServer(join(directory, 'ledger.sqlite'), providers);
server.listen(port, '127.0.0.1', () => console.log('ClapGrid 本机收费服务已启动，环境：' + environment));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
