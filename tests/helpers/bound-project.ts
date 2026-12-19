import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Page } from '@playwright/test';
import { test as base, expect } from './media-project.js';
import { startService } from '../../src/service/server.js';
import { bindWorkspace } from '../../src/workspace-service.js';
import { queryStatus } from '../../src/shared/client.js';
import { createBusinessMcp } from '../../src/mcp/server.js';

type BoundProject = { url: string; directory: string; threadId: string; otherThreadId: string; invalidateBinding: () => Promise<void> };
type CallTool = (name: string, args?: Record<string, unknown>, options?: { threadId?: string; signal?: AbortSignal }) => ReturnType<Client['callTool']>;

// 复用面板构建、真实媒体输入和受控配音供应商。
export const test = base.extend<{ boundProject: BoundProject; callTool: CallTool }>({
  boundProject: async ({ panelDirectory, speechControl }, use) => {
    const workspace = await mkdtemp(join(tmpdir(), 'clapgrid-bound-panel-'));
    const directory = join(workspace, 'clapgrid');
    const threadId = randomUUID();
    const otherThreadId = randomUUID();
    const host = join(workspace, 'host.cjs');
    const invalidated = join(workspace, 'binding-invalidated');
    const previousHost = process.env.CLAPGRID_CODEX_BIN;
    let service: Awaited<ReturnType<typeof startService>> | undefined;
    try {
      // 只控制宿主工作空间查询；服务发现、绑定签发、HTTP、SQLite 和浏览器均真实运行。
      await writeFile(host, `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    console.log(JSON.stringify({ id: request.id, result: {} }));
  } else if (request.method === 'thread/read') {
    const invalid = request.params.threadId === ${JSON.stringify(threadId)} && require('node:fs').existsSync(${JSON.stringify(invalidated)});
    const result = !invalid && ${JSON.stringify([threadId, otherThreadId])}.includes(request.params.threadId)
      ? { thread: { id: request.params.threadId, cwd: ${JSON.stringify(workspace)} } }
      : null;
    console.log(JSON.stringify({ id: request.id, result }));
  }
});
`, { mode: 0o700 });
      process.env.CLAPGRID_CODEX_BIN = host;
      service = await startService({ projectDirectory: directory, workspaceDirectory: workspace, panelDirectory, port: 0, speechRuntime: speechControl.runtime });
      const url = await bindWorkspace(workspace, threadId);
      // 防止 fixture 退回无需绑定的服务，从而掩盖浏览器请求丢失绑定前缀。
      expect(new URL(url).pathname).toMatch(/^\/binding\/[^/]+$/);
      expect((await fetch(`${service.url}/api/status`)).status).toBe(409);
      expect((await queryStatus(url)).snapshot.project.directory).toBe(directory);
      await use({ url, directory, threadId, otherThreadId, invalidateBinding: () => writeFile(invalidated, '') });
    } finally {
      try {
        await service?.close();
        await rm(workspace, { recursive: true, force: true });
      } finally {
        if (previousHost === undefined) delete process.env.CLAPGRID_CODEX_BIN;
        else process.env.CLAPGRID_CODEX_BIN = previousHost;
      }
    }
  },
  callTool: async ({ boundProject }, use) => {
    const mcp = createBusinessMcp();
    const client = new Client({ name: '同一聊天交接', version: '1' });
    const [outgoing, incoming] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(incoming);
      await client.connect(outgoing);
      await use((name, args = {}, options) => client.callTool({
        name, arguments: args, _meta: { threadId: options?.threadId ?? boundProject.threadId },
      }, undefined, { signal: options?.signal }));
    } finally {
      await client.close();
      await mcp.close();
    }
  },
});

export async function editText(page: Page, id: string) {
  await page.locator(`[row-id="${id}"] [data-segment-script]:not([aria-disabled="true"])`).click();
  const editor = page.getByLabel('文案全文', { exact: true });
  await expect(editor).toBeFocused();
  return editor;
}

export function waitForProbe(page: Page) {
  return page.waitForResponse(response => response.url().endsWith('/api/table-handoff')
    && response.request().postDataJSON()?.result?.kind === 'probe' && response.ok());
}

export { expect };
