import { resolve } from 'node:path';
import { preparePanelChromium } from '../../scripts/ci/test-image/panel-chromium.js';

// 只在实际运行时安装浏览器，配置加载和 --list 保持离线。
export default async function preparePanelChrome() {
  // 沙箱中的用户配置目录可能只读，Chromium 仍需为崩溃报告创建目录。
  if (process.platform === 'linux') process.env.CHROME_CONFIG_HOME ??= resolve('.cache/panel-chrome-config');
  await preparePanelChromium();
}
