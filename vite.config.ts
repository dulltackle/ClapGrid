import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import radix from 'radix-ui/package.json' with { type: 'json' };
import type { WarningHandlerWithDefault } from 'rolldown';
import { defineConfig, normalizePath } from 'vite';

const radixEntries = new Set(Object.keys(radix.dependencies)
  .filter(name => name.startsWith('@radix-ui/react-'))
  .map(name => normalizePath(fileURLToPath(new URL(`./node_modules/${name}/dist/index.mjs`, import.meta.url)))));

const onwarn: WarningHandlerWithDefault = (warning, warn) => {
  const { code, message, id, loc } = warning;
  const [summary] = message.split('\n', 1);
  if (code === 'MODULE_LEVEL_DIRECTIVE' && summary?.includes('module level directive "use client" in "')
    && id && id === loc?.file && radixEntries.has(normalizePath(id))) return;
  warn(warning);
};

export default defineConfig({
  root: 'src/panel',
  plugins: [tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src/panel', import.meta.url)) } },
  build: { outDir: '../../dist/panel', emptyOutDir: true, license: { fileName: '.vite/license.json' } },
  environments: { client: { build: { rolldownOptions: { onwarn } } } },
});
