import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'vitest';
import { build, createLogger, resolveConfig } from 'vite';

test('面板生产构建不再报告弹窗和 Radix UI 的 use client 指令', async () => {
  const warnings: string[] = [];
  const logger = createLogger('warn');
  logger.warn = message => warnings.push(message);
  await build({ configFile: 'vite.config.ts', customLogger: logger, build: { write: false } });
  const directives = warnings.filter(message => message.includes('MODULE_LEVEL_DIRECTIVE') && message.includes('"use client"')
    && (message.includes('alert-dialog.tsx') || message.includes('@radix-ui/')));
  assert.equal(directives.length, 0, directives[0]);
});

test('面板构建将其他来源、来源不明、其他指令和其他诊断原样交给默认处理器', async () => {
  const config = await resolveConfig({ configFile: 'vite.config.ts' }, 'build');
  const onwarn = config.environments.client!.build.rolldownOptions.onwarn;
  assert.ok(onwarn);
  const id = resolve('node_modules/@radix-ui/react-dialog/dist/index.mjs');
  const message = 'The semantics of the module level directive "use client" in "node_modules/@radix-ui/react-dialog/dist/index.mjs" may not be preserved when bundling.';
  const directive = { code: 'MODULE_LEVEL_DIRECTIVE', message, id, loc: { file: id, line: 1, column: 0 } };
  const other = resolve('node_modules/@radix-ui/react-unknown/dist/index.mjs');
  const warnings = [
    { ...directive, id: other, loc: { ...directive.loc, file: other }, message: message.replace('react-dialog', 'react-unknown') },
    { code: directive.code, message },
    { ...directive, loc: { ...directive.loc, file: other } },
    { ...directive, message: message.replace('use client', 'use server') + '\n1 │ // ' + message },
    { ...directive, code: 'PLUGIN_WARNING' },
  ];
  const forwarded: unknown[] = [];
  for (const warning of warnings) onwarn(warning, log => forwarded.push(log));
  assert.deepEqual(forwarded, warnings);
});
