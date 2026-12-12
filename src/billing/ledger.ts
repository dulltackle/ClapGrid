import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BillingError, type BillingProviders, type Generation } from './providers.js';

type Job = { id: string; owner: string; fingerprint: string; kind: 'speech' | 'image'; state: string; points: number; remainder: number };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function openLedger(path: string, providers: BillingProviders) {
  const db = new DatabaseSync(path);
  try {
    // 一个账本只由一个进程结算。排他锁也使启动时辨认中断的生成任务成为可能。
    db.exec(`PRAGMA locking_mode=EXCLUSIVE;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, credential TEXT UNIQUE NOT NULL, chars INTEGER NOT NULL DEFAULT 0 CHECK(chars BETWEEN 0 AND 499));
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id),
        fingerprint TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, points INTEGER NOT NULL,
        remainder INTEGER NOT NULL, media BLOB);
      CREATE INDEX IF NOT EXISTS jobs_by_owner ON jobs(owner, state);
      UPDATE jobs SET state='failed' WHERE state='generating';
      COMMIT;`);
  } catch (error) { db.close(); throw error; }
  const busy = new Set<string>();
  const chars = (owner: string) => Number(db.prepare('SELECT chars FROM accounts WHERE id=?').get(owner)!.chars);
  const lookup = (owner: string, id: string) => db.prepare('SELECT id, owner, fingerprint, kind, state, points, remainder FROM jobs WHERE owner=? AND id=?').get(owner, id) as Job | undefined;

  async function run(owner: string, id: string, input?: Generation) {
    if (busy.has(owner)) throw new BillingError(409, '当前账户有任务进行中，请稍后重试原任务');
    busy.add(owner);
    try {
      let job = lookup(owner, id);
      if (input && job && digest(JSON.stringify(input)) !== job.fingerprint) throw new BillingError(409, '任务编号已用于其他输入');
      if (!job) {
        if (!input) throw new BillingError(404, '没有找到此任务');
        const pending = db.prepare("SELECT id FROM jobs WHERE owner=? AND state='settling'").get(owner);
        if (pending) throw new BillingError(409, '请先重试待结算任务 ' + pending.id);
        const current = chars(owner);
        const length = input.kind === 'speech' ? [...input.text].length : 0;
        const points = input.kind === 'speech' ? Math.max(0, Math.ceil((length - current) / 500)) : 1;
        const remainder = input.kind === 'speech' ? current + points * 500 - length : current;
        const balance = await providers.balance(owner);
        if (balance.points < points) throw new BillingError(409, '积分不足，请先购买积分包');
        const saved = db.prepare("INSERT OR IGNORE INTO jobs VALUES (?,?,?,?,'generating',?,?,NULL)")
          .run(id, owner, digest(JSON.stringify(input)), input.kind, points, remainder);
        if (!saved.changes) throw new BillingError(409, '任务编号不可用');
        try {
          const media = await providers.generate(input, id);
          if (!media.length) throw new Error();
          db.prepare("UPDATE jobs SET state='settling', media=? WHERE id=?").run(media, id);
        } catch {
          db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(id);
          throw new BillingError(502, '生成未完成，本次未扣积分');
        }
        job = lookup(owner, id)!;
      }
      if (job.state === 'failed') throw new BillingError(409, '原任务未交付，未扣积分；可主动发起新任务');
      if (job.state === 'settling') {
        // 先保存产物和结算参数，再请求外部扣分。断线或重启可以用完全相同的键恢复。
        if (job.points > 0) await providers.consume(owner, job.points, job.id);
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE accounts SET chars=? WHERE id=?').run(job.remainder, owner);
          db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(id);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
      return { id, kind: job.kind, points: job.points, charactersLeft: chars(owner) };
    } finally { busy.delete(owner); }
  }
  return {
    account(token: string, enroll: boolean) {
      const hash = digest(token);
      if (enroll) db.prepare('INSERT OR IGNORE INTO accounts(id,credential) VALUES (?,?)').run(randomUUID(), hash);
      const account = db.prepare('SELECT id FROM accounts WHERE credential=?').get(hash);
      if (!account) throw new BillingError(401, '请先登记本机账户');
      return String(account.id);
    },
    async balance(owner: string) { return { ...await providers.balance(owner), charactersLeft: chars(owner) }; },
    run,
    media(owner: string, id: string) {
      const row = db.prepare("SELECT kind,media FROM jobs WHERE owner=? AND id=? AND state='done'").get(owner, id);
      if (!row) throw new BillingError(404, '没有可交付的生成结果');
      return { type: row.kind === 'speech' ? 'audio/mpeg' : 'image/jpeg', bytes: row.media as Uint8Array };
    },
    close: () => db.close(),
  };
}
