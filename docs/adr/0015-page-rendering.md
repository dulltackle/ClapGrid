# 采用自建页面渲染底座

状态：已采纳（[#268](https://github.com/dulltackle/ClapGrid/issues/268)）；字幕条款已被 [ADR0016](0016-style-owned-subtitles.md) 取代。

页面以 `index.html`、`DUR`、确定性的 `render(t)` 和 `READY` 为约定，按内容身份保存不可变副本。画面编排引入页面图层，沿用素材图层的空间、层级和区间规则；页面声明的本句素材参与覆盖校验。修改页面须重新导入并提交新编排，已有预览随编排变化自然过期。

产品使用固定版本 Chrome Headless Shell、`playwright-core` 和薄的逐帧渲染器，不引入 Remotion。Remotion 的[许可按组织规模区分](https://www.remotion.dev/docs/license/pricing)，公开插件无法替使用者确定许可资格；其打包步骤、平台 compositor 与额外进程生命周期也增加分发体积和回收控制成本。项目层自行使用 Remotion 制作再导入视频不受此决策影响。

浏览器与逐帧编码在独立 Node 子进程的进程组内启动，经媒体守护进程管理；取消、超时或服务断开时确认组内活进程退出再释放媒体锁。临时回环静态服务只暴露页面快照及已声明素材，配合请求拦截、CSP 和禁用 Service Worker，维持本地文件边界。软件渲染与固定浏览器限制环境差异，页面作者仍须保证每次 `render(t)` 独立且确定。

不透明页面的 JPEG 帧以 `libx264rgb -qp 0` 无损编码，保留解码后每个 RGB 像素。服务进程首次需要渲染不透明页面时检测编码器，当前 FFmpeg 缺少 `libx264rgb` 时自动回退到 FFV1 `bgr0`。透明页面叠加及 [ADR0016](0016-style-owned-subtitles.md) 的字幕层以 FFV1 `bgra` 编码，保留 PNG 帧的透明通道。两种编码均封装为 Matroska 中间视频，供预览和导出的共用滤镜链读取。渲染缓存键包含版本和实际编码器，旧缓存随片段产物回收。

Linux 组件沿用 ADR0012 的固定 URL、版本、SHA-256 和临时目录试运行后发布流程。浏览器仍依赖系统共享库，缺少时明确安装失败并保留已有组件；源码、安装包和实际宿主独立验收。实时页面编辑、页面音频、GPU/3D 一致性和非 Linux 交付不在此阶段范围内。
