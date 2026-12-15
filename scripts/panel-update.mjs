import { join } from 'node:path';
import { readRegularFile } from './update-storage.mjs';
import { isDeepStrictEqual } from 'node:util';

export function panelUpdate(before, identity, requestId) {
  const request = { requestId, instanceId: before.instanceId, projectId: before.snapshot.project.id,
    expectedPanelFingerprint: before.activePanelIdentity.panelFingerprint, expectedSequence: before.panelSequence };
  async function release(action) {
    let response, result;
    try {
      response = await fetch(`${before.url}/api/panel-release`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...request, ...action }), redirect: 'error', signal: AbortSignal.timeout(30000) });
      result = await response.json();
      if (response.ok && (!result?.outcome || !result.requestId || !result.instanceId || !Number.isInteger(result.panelSequence)
        || !result.activePanelIdentity?.contentFingerprint)) throw Error('面板响应不完整');
    } catch (error) {
      if (action.recover && (!response || response.ok)) throw Object.assign(error, { incomplete: true });
      throw error;
    }
    if (!response.ok || result.requestId !== requestId || result.instanceId !== before.instanceId) throw Error(result.error || '面板更新未确认');
    return result;
  }

  async function bound() {
    const response = await fetch(before.url + '/api/status', { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw Error('原工作空间绑定不可用');
    const current = await response.json();
    const project = before.snapshot.project;
    const file = join(project.directory, 'service.json');
    const record = JSON.parse(await readRegularFile(file));
    if (record?.instanceId !== before.instanceId || record.projectId !== project.id || record.workspace !== before.workspace
      || record.projectDirectory !== project.directory || record.url !== new URL(before.url).origin
      || current.instanceId !== before.instanceId || current.snapshot.project.id !== project.id
      || current.snapshot.project.directory !== project.directory) throw Error('服务实例或项目绑定已改变');
    return current;
  }
  async function verify(sequence, expected) {
    const current = await bound();
    if (current.panelSequence !== sequence
      || !isDeepStrictEqual(current.activePanelIdentity, expected)) throw Error('服务实例、项目绑定或面板代次已改变');
  }
  async function confirm(result) {
    const offset = { applied: 1, restored: 2, cancelled: 0, pending: 0 }[result.outcome];
    const expected = result.outcome === 'applied' ? identity : before.activePanelIdentity;
    if (result.panelSequence !== before.panelSequence + offset || !isDeepStrictEqual(result.activePanelIdentity, expected)) {
      throw Error('面板响应与预期不一致');
    }
    await verify(result.panelSequence, expected);
    return result;
  }
  async function recover(check) {
    let conflict;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!conflict) {
        try { await bound(); await check(); }
        catch (error) { conflict = error; }
      }
      let result;
      try { result = await release({ recover: conflict ? 'cancel' : 'rollback' }); }
      catch (error) {
        if (!attempt && error.incomplete) continue;
        if (conflict) throw Error(conflict.message + '；取消未确认：' + error.message);
        throw error;
      }
      if (conflict) throw Error(conflict.message + '；仅取消请求的结果为 ' + result.outcome);
      if (!['pending', 'cancelled', 'restored'].includes(result.outcome)) throw Error('恢复结果未确认');
      return confirm(result);
    }
  }
  return { release, confirm, verify, recover };
}
