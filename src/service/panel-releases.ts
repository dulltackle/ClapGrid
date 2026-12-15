import { z } from 'zod';
import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { buildIdentity, compatibleRuntime, type BuildIdentity } from '../build-identity.js';
import { readPluginIdentity, panelFilesFingerprint } from '../plugin-package.mjs';

export type PanelRelease = { identity: BuildIdentity; files: Map<string, Buffer> };
/** 每次先完整读取并校验不可变包，再一次性发布快照；请求不会看到半个发布。 */
export async function loadPanelRelease(directory: string, project: string): Promise<PanelRelease> {
  const absolute = resolve(directory);
  const projectRelative = relative(resolve(project), absolute);
  const insideProject = projectRelative === '' || (!isAbsolute(projectRelative) && projectRelative !== '..' && !projectRelative.startsWith('..' + sep));
  if (directory !== absolute || await realpath(absolute) !== absolute || insideProject) throw new Error('面板发布不能来自项目目录或符号链接');
  async function plain(path: string) {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('面板发布包含非普通文件');
    if (stat.isDirectory()) for (const entry of await readdir(path)) await plain(join(path, entry));
  }
  const identity = await readPluginIdentity(absolute);
  if (identity.state !== 'known' || identity.schemaVersion !== 2 || !compatibleRuntime(identity, buildIdentity)) throw new Error('面板发布运行时或协议不兼容，需要完整插件更新');
  await plain(absolute);
  const files = new Map<string, Buffer>();
  const panel = join(absolute, 'dist/panel');
  async function collect(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await collect(full);
      else files.set('/' + relative(panel, full).replaceAll('\\', '/'), await readFile(full));
    }
  }
  await collect(panel);
  if (panelFilesFingerprint(files) !== identity.panelFingerprint) throw new Error('读入的面板快照与发布指纹不符');
  if (!files.has('/index.html')) throw new Error('面板发布缺少入口');
  // 二次核对避免读取期间包发生变化；发布仅使用已读取字节。
  const after = await readPluginIdentity(absolute);
  if (after.state !== 'known' || after.contentFingerprint !== identity.contentFingerprint) throw new Error('面板发布在读取期间发生变化');
  return { identity, files };
}

export function panelDocument(bytes: Buffer, identity: BuildIdentity) {
  if (identity.state !== 'known' || identity.schemaVersion !== 2 || !identity.panelFingerprint) return bytes;
  const base = `/panel-release/${identity.panelFingerprint.slice(7)}/`;
  // Vite 根资源URL改为不可变代次；绑定API仍以原页面地址访问。
  return Buffer.from(bytes.toString().replaceAll('"/assets/', `"${base}assets/`).replaceAll("'/assets/", `'${base}assets/`).replaceAll('url(/assets/', `url(${base}assets/`));
}

const releaseRequest = z.object({
  requestId: z.uuid(), instanceId: z.uuid(), projectId: z.uuid(),
  expectedSequence: z.number().int().nonnegative(), expectedPanelFingerprint: z.string(),
});
const requestSchema = z.union([
  releaseRequest.extend({ packageDirectory: z.string() }).strict(),
  releaseRequest.extend({ recover: z.enum(['cancel', 'rollback']) }).strict(),
]);

export function panelReleases(files: Map<string, Buffer>, instanceId: string, project: { id: string; directory: string }) {
  let active: PanelRelease = { identity: buildIdentity, files };
  let panelSequence = 0;
  const releases = new Map<string, PanelRelease>();
  type Change = {
    binding: string;
    expectedSequence: number;
    expectedPanelFingerprint: string;
    previous?: PanelRelease;
    pending?: boolean;
    recovery?: ReturnType<typeof status> & { requestId: string; instanceId: string; outcome: string };
    refusal?: string;
  };
  const changes = new Map<string, Change>();
  if (buildIdentity.state === 'known' && buildIdentity.panelFingerprint) releases.set(buildIdentity.panelFingerprint.slice(7), active);
  function publish(next: PanelRelease) {
    if (next.identity.state !== 'known' || !next.identity.panelFingerprint) throw Error('面板身份无效');
    releases.set(next.identity.panelFingerprint.slice(7), next);
    active = next;
    panelSequence++;
  }
  const status = () => ({ activePanelIdentity: active.identity, panelSequence, panelRecovery: true });
  async function update(input: unknown, binding: string, verify: () => Promise<void>, busy: () => boolean) {
    const request = requestSchema.parse(input);
    const { requestId, expectedSequence, expectedPanelFingerprint } = request;
    if (request.instanceId !== instanceId || request.projectId !== project.id) throw Error('服务实例或项目已改变');
    const result = (outcome: string) => ({ outcome, requestId, instanceId, ...status() });
    if ('recover' in request) await verify();
    const existing = changes.get(requestId);
    const change: Change = existing ?? { binding, expectedSequence, expectedPanelFingerprint };
    if (change.binding !== binding || change.expectedSequence !== expectedSequence || change.expectedPanelFingerprint !== expectedPanelFingerprint) {
      throw Error('面板请求归属不一致');
    }
    changes.set(requestId, change);
    if ('recover' in request) {
      if (change.recovery) return change.recovery;
      if (change.refusal) throw Error(change.refusal);
      if (!change.previous) return change.recovery = result(change.pending ? 'pending' : 'cancelled');
      if (request.recover === 'cancel') return change.recovery = result('kept');
      if (expectedSequence + 1 !== panelSequence || busy()) {
        change.refusal = expectedSequence + 1 !== panelSequence ? '后续发布已取代本次切换' : '项目或面板未确认空闲，无法回滚';
        throw Error(change.refusal);
      }
      publish(change.previous);
      return change.recovery = result('restored');
    }
    if (existing) throw Error('面板请求已处理或已取消');
    const next = await loadPanelRelease(request.packageDirectory, project.directory);
    await verify();
    // 最后一次异步操作之后同步核对，读包期间可能已取消或发生另一次发布。
    if (change.recovery || panelSequence !== expectedSequence || active.identity.state !== 'known'
      || active.identity.panelFingerprint !== expectedPanelFingerprint) throw Error('面板代次已改变或请求已取消');
    if (busy()) {
      change.pending = true;
      return result('pending');
    }
    change.previous = active;
    publish(next);
    return result('applied');
  }
  return { status, update, get: (generation?: string) => generation ? releases.get(generation) : active };
}
