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

起草、提交、交接和恢复条件见[修改权与任务锁](product-contract.md#修改权与任务锁)。单击文案或在文案单元格按 Enter、F2，立即聚焦原文末尾，首个按键即可输入。原位显示修改权申请状态，获权时保留草稿、焦点、光标、选区和输入法候选。

- **保存与移动。** Enter 保存并聚焦下一行文案，Tab／Shift+Tab 保存并聚焦相邻单元格，Ctrl+Enter（macOS 为 ⌘+Enter）保存并编辑下一句，Alt+Enter 仅保存并保留选区。Shift+Enter 换行。点击其他文案时先保存再编辑，点击其他单元格的空白处时保存并退出编辑。
- **等待时切行。** 文案未改或已改回原文时可立即切行，旧申请迟到获权后在后台释放。有改动时只保存一次，失败就取消切换。成功后按最后一次选定的片段身份切行。若目标已删除，说明原句保存成功，保留原句编辑位置，不抢回已移走的焦点。
- **撤销与选词。** 写入前继续输入会撤销待执行的保存和切换。按 Esc 或放弃编辑还会丢弃草稿，迟到的响应不能重开编辑器。写请求发出后须等待实际结果，Esc 不能撤销。选词期间 Enter、Esc 由输入法处理，申请被拒也保留输入框和候选窗口直到选词结束。
- **查找、滚动与菜单。** 查找或滚动取消原定的焦点跳转。用户已要求保存时仍保存一次，否则保留未保存的草稿。勾选和行内菜单仍可用。等待修改权时禁用删除、拖动排序等操作并说明原因，获权后由用户主动执行。
- **交接与恢复。** 交接不改变焦点、选区或勾选。受阻时指出片段和原因，提供回到草稿的入口。异步结果不得打断用户当前的焦点或滚动位置。

逐字提示见[编辑实现](../src/panel/segment-interaction.ts)，事件顺序见[草稿与切行测试](../tests/segment-draft.spec.ts)和[同一聊天的交接测试](../tests/workspace-panel-handoff.spec.ts)。

## 审阅与决策台

- 正常即沉默。项目名常驻，空间不足时截断并保留完整标题，页脚在空闲时只保留任务详情。出现断线、保存失败或需要决定的任务异常时，说明持续可见，保持当前焦点。
- 不依赖悬停发现操作。在窄面板也能打开素材和配音的控件。本行菜单没有常驻按钮，通过在行内非控件区域右键打开，行聚焦时也可按 Shift+F10 或菜单键打开（ADR0022）；操作范围以打开菜单时的稳定片段身份为准，关闭后焦点回到该行。
- 浮层关闭后回到稳定片段身份对应的入口。入口被虚拟滚动重建时重新按身份定位，入口失效时回到同一片段可用的入口或页面后备。迟到的关闭响应不打断用户的新操作。

### 项目占用提示与任务详情

顶栏下方只显示一条持续限制说明，按以下顺序选择。写明原因、受限操作和恢复条件，能继续做的事按实际可用性说明。限制变化时原位更新，解除后自动收起，不设关闭按钮，空闲时不占空间。输入法选词、申请修改权和保存等短暂操作在原处反馈，不让表格反复移位。

1. **服务断线或工作空间绑定失效。** 停止展示旧进度，保留草稿和具体恢复指引。重连后重新核对项目与占用。仅[勾选连接中断](adr/0025-panel-open-readiness.md)或[单项查询失败](adr/0027-panel-review-state.md)时，只限制受影响的功能。
2. **制作任务占用。** 区分单句配音、批量配音、导出全片和片段合成预览。单句示例为「片段 3 配音中，暂不能新增或修改片段，可继续阅读和试听。」批量按[配音进度](product-contract.md#发起失败与重试)显示已处理数、总数和异常数，说明整批结束才解除限制。仍在收尾或清理时明确显示该阶段。只能确认项目有任务占用时，使用「制作任务进行中」，不猜测类型或进度。
3. **修改权被占用。** 区分 Codex 正在修改和其他面板正在编辑。本面板正常编辑草稿时不显示外部占用提示。

状态条用中性偏蓝色表示进行中，用警示色和文字说明异常。窄屏允许换行，查找浮层不遮挡提示和首行。只在状态变化时播报，轮询到相同内容不重复播报。保留焦点、勾选、滚动位置和试听状态。

按[修改权与任务锁](product-contract.md#修改权与任务锁)提前禁用受限操作。按钮保留原生禁用语义、尺寸和图标，使用浅灰背景、清晰的灰色文字与轮廓，不整体降低透明度，不显示可点击的悬停反馈。鼠标可查看原因，受限按钮通过 `aria-describedby` 关联对应说明，限制解除后移除失效的关联。

页脚「任务详情」是唯一的全局任务入口，弹窗同名，关闭后焦点回到入口。状态条和「更多」不重复提供入口。页脚不重复显示进度，异常摘要只展示文字，保留「结果未知，可能已计费」等风险提示。用户在任务详情查看原因、重试配音或取消可取消的导出与合成。单个片段的「配音记录与保留音频」独立保留。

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
