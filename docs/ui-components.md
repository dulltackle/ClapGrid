# 统一组件维护

## 全站约定

页面及业务静态样式由所在 TSX 的 Tailwind 工具类拥有，通用控件从 `src/panel/components/ui/index.ts` 使用（ADR 0002）。业务继续拥有删除目标快照、草稿和修改权规则，组件不管理业务状态。保持亮色，表格强调色 `--color-accent` 与控件悬停色 `ui-accent` 分开：`--color-accent` 已用于 AG Grid，不能覆盖为 shadcn 的悬停背景。

`style.css` 仅保留主题映射与变量、根字体/亮色、页面高度及滚动约束、全局可见键盘轮廓和限定的第三方适配；不新增全局 button/input/textarea/summary 规则或业务选择器，样式依赖显式工具类而非浏览器默认 margin。

### 必要例外与原因

- AG Grid 的勾选框对齐文案首行，保留原生焦点、全选和多选语义。勾选单元格空白区也能切换对应片段。
- 表格设置 `suppressRowHoverHighlight`，不显示整行悬浮底色；勾选高亮独立保留。按钮与拖动手柄继续提供自身反馈，浏览器测试分别核对 `pen` 和 `mouse` 输入。
- 表格容器使用 `.segment-grid` 而非 `.grid`，Alert Dialog、Dialog 改用 flex，均为避免与标准 `.grid` 工具类冲突；扩大工具类扫描范围前先核对命名冲突。
- 原生 audio/video 的播放控件、NativeSelect 的箭头与选项由浏览器拥有；文案编辑器、缩略图与拖动手柄保留专用尺寸与输入规则，不强制套普通组件尺寸。
- 文案列由 AG Grid 测量全文并决定行高；原位编辑时同步更新当前行的位置，输入框随草稿增高，超出表格视口时在框内滚动。查找只高亮和滚动定位。拖动指示线位置等来自真实测量的值保留动态 style。
- 表格为占宽的纵向滚动条保留空间。文案编辑改变行高时，素材和配音列不随滚动条显隐横移。
- 依赖升级时须复核上述第三方覆盖层与内部主题变量。

## 普通文案原位编辑

单击文案或在文案单元格按 Enter、F2 时，按[修改权与任务锁](product-contract.md#修改权与任务锁)判断是否允许起草。允许时立即聚焦输入框，光标置于原文末尾，显示「正在取得修改权」。首个按键可直接输入。获权后保留草稿、焦点、光标、选区和输入法候选。同一时刻只有一个编辑位置。

- **保存与移动。** Enter 保存并聚焦下一行文案，Tab／Shift+Tab 保存并聚焦相邻单元格，Ctrl+Enter（macOS 为 ⌘+Enter）保存并编辑下一句，Alt+Enter 仅保存并保留选区。Shift+Enter 换行。点击其他文案时先保存再编辑，点击其他单元格的空白处时保存并退出编辑。
- **等待时切行。** 草稿与原文相同（包括改回原文）时，点击另一句立即在那里输入，后台释放旧申请迟到取得的会话。草稿有改动时，记住用户要求的保存或切换；连续点 B、C 只保留最后的目标 C。获权并核对原文后只写一次，成功后按该目标的稳定身份移动。申请或保存失败则取消切换并保留草稿。若原句保存成功、目标片段已删除，停在原句并提示「文案已保存，目标片段已删除」。
- **写入前改主意。** 继续输入会撤销尚未发出的保存和切换，新文字留在当前草稿。Esc 或放弃编辑立即丢弃草稿并取消待执行的操作，迟到的响应不能重开编辑器。写请求发出后按保存中处理，等待结果。
- **中文输入法。** 选词期间 Enter、Esc 由输入法处理。此时申请被拒可以立即显示原因，保留输入框和候选窗口直到选词结束。确认候选后按最终文案保留改动；取消候选且文案仍等于原文时退出编辑。
- **查找、滚动与菜单。** 查找和滚动保留草稿及当前焦点、视口。若用户已明确要求保存，仍保存一次，取消原定的焦点跳转；仅打字时继续保留未保存草稿。勾选和打开行内菜单可照常使用。等待修改权时，删除、拖动排序等项目操作禁用并说明原因，获权后由用户主动执行。
- **同一聊天的项目操作。** 收到交接请求后，如果面板仍有焦点且用户位于编辑位置，或输入法仍在选词，保留草稿、焦点和选区，等待用户继续输入。用户离开编辑位置且结束选词后，在请求有效期内保存最新草稿并退出，无改动时直接退出。已在保存时等待实际结果。交接不移动焦点或改变勾选。交接受阻时显示相应片段及原因，用户可回到草稿重试保存、复制或放弃。
- **拒绝与恢复。** 显示具体原因。无改动时退出编辑；有改动且只是占用、任务锁或临时断线时，可继续编辑或复制，恢复后由用户重试。原文已变、片段已删除或工作空间绑定失效时，保留可复制、可放弃的草稿。异步结果到达时尊重用户当前焦点和滚动位置。

## 审阅与决策台

- 正常即沉默。项目信息和项目风格提示常驻，页脚在空闲时只保留任务详情。出现断线、保存失败或需要决定的任务异常时，说明持续可见，保持当前焦点。
- 设置项目风格后，标题栏显示「项目名 · 风格 id」，悬停可查看完整标题和已有简介。空间不足时优先截断项目名。风格 id 是可用键盘打开的按钮，在 `DetailPanel` 中显示 id、版本、已有简介和风格海报。海报旁显示「风格示例，不是本项目的画面」；海报缺失或无法显示时提示「没有可用的风格海报」。关闭后焦点回到风格按钮。
- 不依赖悬停发现操作。在窄面板也能打开素材和配音的控件。本行菜单没有常驻按钮，通过在行内非控件区域右键打开，行聚焦时也可按 Shift+F10 或菜单键打开（ADR0022）；操作范围以打开菜单时的稳定片段身份为准，关闭后焦点回到该行。
- 浮层关闭后回到稳定片段身份对应的入口。入口被虚拟滚动重建时重新按身份定位，入口失效时回到同一片段可用的入口或页面后备。迟到的关闭响应不打断用户的新操作。

## 自动样式门槛

`npm exec vitest -- run tests/style-collisions.test.ts` 解析生产同源编译的 utilities 层与项目 CSS 类名，发现同名冲突即失败。例外集中于 `scripts/style-collision-exceptions.json`，每项须写完整 className 和经审查的 reason；优先消除冲突，例外不是忽略整类检查的开关。

`tests/helpers/theme-contract.ts` 集中维护可见主题契约。修改主题时同时审查矩阵预期，不能为了通过测试降低可见性要求。浏览器测试从可见颜色、边框、点击高度与完整交互核对结果，不检查工具类组合；替身仅位于 HTTP 客户端边界。

## 来源与版本

依据 [shadcn/ui 现有 Vite 项目指南](https://ui.shadcn.com/docs/installation/vite) 接入。生成器按需使用固定版本命令 `npx shadcn@4.21.3 add <组件>`（不纳入运行时或常规构建依赖），添加前检查差异，不覆盖业务适配。依赖升级必须单独审查。

模板属于本地源码，采用 Radix 路线并保留上游 MIT 许可；升级时对照上游审阅，保留本地 cn 入口、亮色主题、浅灰实线边框、可见焦点、可访问语义与业务集成，不以重新生成替代审查。各模板来自官方 new-york-v4 registry：

| 组件 | 来源与模板摘要 |
| --- | --- |
| Button | [button.json](https://ui.shadcn.com/r/styles/new-york-v4/button.json) |
| Context Menu | [context-menu.json](https://ui.shadcn.com/r/styles/new-york-v4/context-menu.json)，SHA256 `e9680a7b71840b7203e1625acab8754d7c18122b66289baf281c3a6e31246ada` |
| Alert Dialog | [alert-dialog.json](https://ui.shadcn.com/r/styles/new-york-v4/alert-dialog.json)，SHA256 `03c0d4de131a9b049e9080724666045c8785074af7e07040a0a0f922a810e7c2` |
| Input | [input.json](https://ui.shadcn.com/r/styles/new-york-v4/input.json)，SHA256 `b1fffa12ba72ce30a291749012b47235eda110648b8106725ced22b5b31c8f1b` |
| NativeSelect | [native-select.json](https://ui.shadcn.com/r/styles/new-york-v4/native-select.json)，SHA256 `950729a758bef332865adc55f25c16667f45347ef850ee7be20b741667f55d8b` |
| Dialog | [dialog.json](https://ui.shadcn.com/r/styles/new-york-v4/dialog.json)，SHA256 `0115e3a57aa55a978c5fed0d77f7e98edd694215aae3e569def3fff722ba9f26` |
| Textarea | [textarea.json](https://ui.shadcn.com/r/styles/new-york-v4/textarea.json)，SHA256 `2367d3964326b19ca2355f872d08153c86932abd4b103b5fd02039a3f2cb8ae5` |
| Dropdown Menu | [dropdown-menu.json](https://ui.shadcn.com/r/styles/new-york-v4/dropdown-menu.json) |

图标采用 [Radix Icons](https://www.radix-ui.com/icons)，不以文字符号模拟。

设计质量检查参考 [Impeccable 官方仓库](https://github.com/pbakaus/impeccable/tree/d631a8827f99414d2b6daba4ef08b7f8701751d7)（Apache-2.0）的 audit 维度：可访问名称、键盘焦点、减少动态效果、主题令牌、视口溢出及无多余依赖，以浏览器测试核对；不安装其全局技能、引擎或钩子，也不将其自动检测器结果当作证据。
