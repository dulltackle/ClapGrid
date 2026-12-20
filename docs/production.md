# 项目制作命令

统一入口是 `npm run production -- <命令> --project <项目根目录>`，也可直接调用 `node scripts/production.mjs`；命令为 `init`、`refs`、`check`、`evidence`、`impact`、`pack`、`verify-package`。项目由工作空间决定，不按对话或 Git 分支另建项目身份。日常制作和相关检查只需 Node；`check` 另需真实 FFmpeg、ffprobe 及项目自己的制作依赖。

```sh
node scripts/production.mjs check --project '/路径/中文 项目' --manifest production.json --report /tmp/production-report.json
```

`--manifest` 默认为项目根的 `production.json`；`--report` 未指定时保存至项目 `logs/production/`。只有全部检查为 `passed` 时退出 0；失败、待审、跳过及未执行均退出非零。

## 清单字段

以下命令都校验[基础清单结构](../scripts/production/schema.mjs)，再按各自用途读取清单。

- **媒体检查**用 [`check`](#清单与制作卡) 核对制作卡映射、类型配置、帧长、音视频及配音误差。
- **局部重制**用 [`impact`](production-impact.md) 核对 `dependencies` 中的[实际依赖](production-impact.md#记录实际使用的关系)与[渲染参数基线](production-impact.md#渲染参数基线)。
- **审阅证据**用 [`evidence`](production-evidence.md) 核对 `evidence` 指向的项目内审阅记录 JSON。声明后，`impact` 也会复核受影响的证据。
- **交付归档**用 [`pack` 和 `verify-package`](production-package.md) 生成与核对交付包。作者须在 `files` 中列出[清单成员](production-package.md#清单成员)、分类和摘要，工具发现遗漏时不会自动补齐。

每个口播片段还可在 `segments[]` 中声明以下项目内相对路径。

- `assets` 是本片段装配实际使用的图片等额外素材的路径数组。
- `lastFrame` 是从本片段实际装配输出取得的末帧路径。
- `transitions` 是本片段装配实际使用的转场输出的路径数组。

这三类文件一经声明，`impact` 要核对对应节点和依赖关系，归档时也须列入 `files`。所有命令的[报告路径保护](../scripts/production/project-file-references.mjs)还覆盖历史引用，防止报告覆盖原件。受保护的路径未必是当前依赖或必需入包的文件。`init` 和 `refs` 的业务输入仍是 `video.md`。

## 清单与制作卡

`check` 的基础清单如下。尺寸、帧率、帧长、配音与素材角色按当前项目填写，不以历史项目的参数作为默认标准。

制作清单或审阅记录引用的、由 agent 生成的派生媒体放在工作空间根目录的 `renders/`，例如下面的无音轨装配素材和审阅视频。若 `review` 直接引用 ClapGrid 生成的片段合成预览，则使用预览的项目内相对路径，并在重新生成成功后更新引用。文件存放规则见[制作文件存放](../plugins/clapgrid/skills/open-clapgrid/SKILL.md#制作文件存放)。

```json
{
  "schemaVersion": 1,
  "project": { "width": 1280, "height": 720, "fps": 25 },
  "typecheck": "tsconfig.json",
  "segments": [{
    "id": "segment-A",
    "name": "组合片段的显示名称",
    "card": "cards/组合制作卡.json",
    "source": "src/动画.tsx",
    "audio": "audio/配音 A.wav",
    "frames": 50,
    "assembly": "renders/装配 A.mp4",
    "review": "renders/审阅 A.mp4"
  }]
}
```

每个片段有唯一且稳定的 `id`；工具按 `id` 找映射，不从显示名称猜文件名。路径始终是项目内相对路径，名称仅用于显示。制作卡保留自由说明字段，并提供可机械核对的映射，必须与清单一致：

```json
{
  "说明": "此处记录内容、关键动作与审阅说明",
  "segments": [{ "id": "segment-A", "source": "src/动画.tsx", "audio": "audio/配音 A.wav" }]
}
```

`typecheck` 指向项目的 TypeScript 配置，制作源须进入编译范围，项目配置不能用 `noCheck` 绕过检查。配音为纯音轨，装配素材为无音轨视频，审阅素材含一条视频与一条音轨。审阅音频与源配音按样本比较，默认最大归一化误差 0.05；有明确编码容差时可指定 `project.audio.maxNormalizedError`（0 到 0.1），该设置不允许任意重新对齐音频。

## 检查边界

离线通过只证明清单、制作类型、路径映射及文件媒体检查，不证明配音输入快照仍有效、真实宿主装配或实际全片导出；可读性、动画效果、听审、领域判断与整体审美需要实际审阅，不能由有限帧取样或解码成功替代。

## 制作与交付导航

开始制作、局部修改或审阅时先读当前工作空间的 `video.md`，缺少时用 `init` 从[模板](templates/video.md)初始化，已有内容始终保留。用 `refs` 核对参考引用。

可直接从指定片段开始，也可批量制作。仅当用户明确要求先看动态样片时，展示相关片段合成预览，在对话中取得确认后继续。确认仅覆盖实际审阅的内容。其他画面、领域判断、发音听审和完整成片终审仍按要求核对。

修改输入后，通过 [`impact`](production-impact.md) 列出受影响输出；重制后运行 `check` 并核对实际片段及相邻边界，再用 [`evidence`](production-evidence.md) 重新判断对应证据。旧通过不能替代新否决或新内容审阅。

局部重制只更新受影响画面，最终继续使用既有 ClapGrid 全片导出。交付包通过 [`pack` 与 `verify-package`](production-package.md) 生成与核对；包完整不代表人工要求已经通过。
