## 1. OpenSpec 变更归档准备

- [x] 1.1 创建 `openspec/changes/recent-subdegree-wave-analysis/` 提案、设计、规格增量与任务清单

## 2. 近期小级别联动模块 (`recent-subdegree-analysis.js`)

- [x] 2.1 实现 `selectRecentTimeframe` 与 `resolveRecentVerifyTf`（自适应选周期、股票边界、独立验证深度）
- [x] 2.2 实现 `selectRecentAnchor` 与 `trimCandlesToAnchorExtreme`（框架 A 精准锚定小周期真实极值、框架 B / 过短样本自动回退末浪起点）
- [x] 2.3 实现 `runRecentSubDegreeAnalysis`（拉取小周期数据、裁剪与二次回退、跑完整 `buildVerifiedCountTree`、跳过重复大背景）
- [x] 2.4 实现 `applyRecentFeedbackToHigherTree`（小 → 大实证回填：`upTree/swingChar`、`currentWaveStructures`、`situationAssessment`、`deriveParentDegree`、注入 `pullbackRecentSub`）
- [x] 2.5 实现 `buildHigherDegreeMapping`、`renderRecentBrief`、`renderRecentDetails`、`serializeRecentResult`（大 → 小语境映射、双层简报、去重技术细节与 JSON 顶层 `recent` 序列化）

## 3. 主引擎集成 (`analyze-wave-tree.js`)

- [x] 3.1 补齐 `BINANCE_NATIVE_GRANULARITY['15m']` 与 `MAIN_BAR_SEC['15m']`；抽取并导出 `applyParentDegreeToAssessment`
- [x] 3.2 `buildCurrentWaveStructures` 支持 `options.leg1CharOverride`；审计 `ips.upTree` 跨周期点位索引安全性
- [x] 3.3 `enrichCurrentPullback` 与 `renderPullbackPlain` 支持对齐 `ctx.recentSub` 及已验证五浪风险提示，完整保留 `reboundConfirmation`
- [x] 3.4 `renderBrief` 支持 `withDisclaimer`；`renderMarkdownReport` 支持双层简报 + 双 `<details>` + 单免责声明（未传 `recent` 时完全向后兼容）
- [x] 3.5 `main()` 解析 `--recent-tf` / `--recent-start` / `--recent-verify-tf`，保持大级别自身下探不变，接入联动流程与 `recent` JSON 输出，更新 `--help`

## 4. 测试与验证

- [x] 4.1 新建 `tests/recent-subdegree-analysis.test.js` 覆盖周期选择、验证深度、起点裁剪与回退、实证回填、回调五浪同步、语境映射、双层报告与向后兼容
- [x] 4.2 更新 `README.md` 补充联动分析参数与双层简报说明
- [x] 4.3 运行全量单测并跑通 BTC-USD `1d` 实盘端到端验证，核对 `.md` 与 `.json` 全部验收点
