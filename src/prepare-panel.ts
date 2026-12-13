import { buildIdentity, compatibleRuntime } from './build-identity.js';
import { verifyLoadedPlugin } from './plugin-release.js';
import { hostThreadId, readHostWorkspace } from './host-workspace.js';
import { boundStatus, discoverWorkspace, workspaceProject, WorkspaceOfflineError } from './workspace-service.js';
import { ensureProjectGitIgnore } from './business/project-paths.js';

/** 快速重开只连接现有服务；仅明确离线才允许进入组件准备和启动流程。 */
export async function preparePanel(meta: Record<string, unknown> | undefined) {
  await verifyLoadedPlugin();
  if (buildIdentity.state !== 'known') throw new Error('插件版本未知，请执行插件更新诊断。');
  const threadId = hostThreadId(meta);
  const { workspace, project } = workspaceProject(await readHostWorkspace(threadId));
  let service;
  try { service = await discoverWorkspace(workspace); }
  catch (error) {
    if (error instanceof WorkspaceOfflineError) return { state: 'needs-start' as const, workspace, threadId };
    throw error;
  }
  const { url, status } = await boundStatus(service, threadId);
  if (!compatibleRuntime(status.buildIdentity, buildIdentity)) {
    throw new Error('服务版本与插件不一致或版本未知，请执行插件更新诊断。');
  }
  ensureProjectGitIgnore(project);
  return { state: 'ready' as const, workspace, threadId, url, buildIdentity,
    instanceId: status.instanceId, project: status.snapshot.project,
    taskLocked: status.taskLocked, modification: status.modification };
}
