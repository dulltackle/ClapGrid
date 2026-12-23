import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const licenseText = name => readFileSync(new URL(`./licenses/${name}`, import.meta.url), 'utf8');
// npm 包未附许可文件时，从上游仓库补录。键含版本，升级后须重新核对。
const supplements = { 'react-remove-scroll-bar@2.3.8': 'react-remove-scroll-bar.txt' };

function installedPackage(directory) {
  const { name, version, license } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const file = readdirSync(directory).find(entry => /^(licen[sc]e|copying)/i.test(entry));
  return { name, version, identifier: license, text: file && readFileSync(join(directory, file), 'utf8') };
}

/** 只统计实际写入产物的 npm 包，被摇树移除的依赖不列入。 */
export function bundledPackages(metafile) {
  const directories = new Set();
  for (const { inputs } of Object.values(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
      const directory = resolve(input).match(/^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/)?.[0];
      if (bytesInOutput && directory) directories.add(directory);
    }
  }
  return [...directories].map(installedPackage);
}

export function thirdPartyNotices(packages) {
  const entries = new Map();
  // 样式和复制到源码的模板不在 JS 依赖统计内，需单独列出。
  for (const entry of [...packages, installedPackage('node_modules/tailwindcss'),
    { name: 'shadcn/ui', version: 'new-york-v4', identifier: 'MIT', text: licenseText('shadcn-ui.txt') }]) {
    const key = `${entry.name}@${entry.version}`;
    const text = entry.text ?? (supplements[key] && licenseText(supplements[key]));
    if (!entry.identifier || !text?.trim()) throw new Error(`第三方依赖缺少许可信息：${key}。请从上游核对后补录到 scripts/licenses/`);
    entries.set(key, `${key} (${entry.identifier})\n\n${text.trim()}\n`);
  }
  const separator = `\n${'-'.repeat(80)}\n\n`;
  return ['ClapGrid 安装包中的第三方内容沿用各自许可，声明如下。\nnode_modules/playwright-core 的许可和声明见该目录。\n',
    ...[...entries].sort(([a], [b]) => a < b ? -1 : 1).map(([, notice]) => notice)].join(separator);
}
