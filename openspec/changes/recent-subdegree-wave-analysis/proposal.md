# Proposal

## Why

在大级别（如 `1d`）波浪分析中，主结构本身的子浪下探验证（如 `1d` 下探到 `4h`/`1h` 验证 `126199.63 → 40832.87`）已经比较完备；但从大级别最近极值点开始的近期走势，此前只靠轻量下钻（`enrichCurrentSwing` 在 `4h` 刚凑够少数枢轴就停、`drillPullback` 刚凑够 4 个枢轴就停，且未做子浪验证）。

以 2026-12-14 BTC-USD 实测为例：
- 单跑 `1d`（`2025-10-05 ~ now`）时，虽然主结构 `126199.63 → 40832.87` 已验证为单锯齿，但 `40832.87 → 51100.24` 在 4h 下钻下只拆出「结构待明」，`51100.24 → 45649.23` 也被判成「未拆出五浪类读法」，从而把大级别「新的推动浪（转势）」直接淘汰；
- 用户另外单跑 `1h`（`2026-12-05 21:00 ~ now`）时，1h 完整引擎（验证到 `15m`/`5m`）实际验证出 `40832.87 → 51100.24` 是标准 5 浪推动、`51100.24 → 45649.23` 也是已验证 5 浪推动；但单独运行 `1h` 又会重复计算并输出大级别周/月线背景、顶层读法，且缺少 `1d` 大局语境，导致局部把 `51100.24 → 45649.23` 单独定性为「大局转势推动 3 浪」。

用户希望一条 `1d`（或 `1w`/`4h`）命令在保留自身所有大级别下探与背景分析不变的前提下，自动对「从最近极值点开始的小级别走势」运行完整精细的波浪树验证与双向语义联动，并在同一份报告中一起输出。

## What Changes

- **保留大级别自身下探与背景**：大级别（如 `1d`）的 `buildVerifiedCountTree`、周/月线背景、顶层读法、扎针检测以及「止跌后反弹到哪算开始」（`reboundConfirmation`）全部保持不变。
- **自动近期小级别精细引擎（CLI + 自适应周期与起点）**：
  - 主周期 ≥ `4h` 时默认自动开启近期小级别分析（`1h`/`5m` 默认关闭，可手动开启）；新增 `--recent-tf auto|1d|4h|1h|15m|5m|off`、`--recent-start <iso>`、`--recent-verify-tf 5m|15m|1h|4h|off`。
  - `--recent-tf auto` 按最近段时长自适应选择使样本数贴近 `80~400` 根的子周期（如 9 天选 `1h`、60 天选 `4h`、2 天选 `15m`；股票仅 `1w` 下钻 `1d`）。
  - 框架 A 从大级别终点所在主 K 线精准裁剪到小周期真实极值（如 `2026-12-05 21:00+08:00`）；若主选为框架 B（末浪延伸中）或极值距今过短，自动回退至大级别最后一条腿的起点拆解进行中末浪。
  - 小级别按自身周期取默认子浪验证深度（`1h/15m/5m` 默认验到 `5m`，`4h/1d` 默认验到 `1h`），主命令 `--verify-tf off` 时同步关闭，亦可 `--recent-verify-tf` 覆盖。
- **双向语义联动**：
  - **小 → 大实证回填**：将小级别已验证的摆动段浪型回填到 `higherTree.inProgressStruct.upTree / swingChar`，重算大级别 `currentWaveStructures`、`situationAssessment` 与 `deriveParentDegree`；同时把小级别回调五浪实证结果同步注入 `enrichCurrentPullback`（替代粗糙的 4h 拆解，保留 `reboundConfirmation` 并抑制重复的 `enrichCurrentSwing`）。
  - **大 → 小语境映射**：小级别去重周/月线背景与顶层读法，承接大级别当前浪位，并将小级别局部父级结论翻译为大级别语境下的含义（如局部下跌 5 浪对应大级别浪②/b 腿的 `(a)` 浪或跌破大级别失效点后的直接续跌）。
- **报告排版与文件输出**：
  - Markdown 顶部输出「双层简报」（大级别简报 + 近期小级别简报，全报告仅 1 条免责声明），下方分两个 `<details>` 分别收起「大级别技术细节」与「近期小级别技术细节」；
  - 保持原 `.md` / `.json` 文件名不变，JSON 顶层挂载 `recent` 字段。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `wave-count-tree`: 新增近期小级别联动分析、小→大实证回填与大→小语境映射、双层简报 + 双折叠细节排版，以及 JSON 顶层 `recent` 字段。
- `current-pullback-narrative`: 当近期精细小级别分析可用时，对齐并升级回撤内部拆解数据源与五浪实证风险提示，同时完整保留止跌反弹确认线与推动浪门槛。

## Impact

- 新增模块：`recent-subdegree-analysis.js`（周期/锚点选择、精确定点裁剪、编排、双向联动、双层简报与细节渲染、JSON 序列化）。
- 修改：`analyze-wave-tree.js`（补齐 `15m` 粒度、`applyParentDegreeToAssessment`、`leg1CharOverride`、`enrichCurrentPullback` 接收 `recentSub`、`renderBrief` 支持 `withDisclaimer`、`renderMarkdownReport` 支持双层排版、`main()` 接入 CLI 参数与联动流程）。
- 测试与文档：新增 `tests/recent-subdegree-analysis.test.js`，更新 `README.md`。
