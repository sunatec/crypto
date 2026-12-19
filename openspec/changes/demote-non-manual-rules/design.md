# Design

## Context

见 proposal.md。现状：`makeJudge` 只有 `kind: rule | guideline`；规则失败全部进入 `score.failed` 并计入 `tier1`。文法问题（`book.parentChildIssues`）计入 `ev.violations`，再并入 `tier1`。大量下游代码用 `score.tier1 === 0`、`score.failed.length === 0` 判断候选是否「干净」，并据此挑选子浪、判定完成状态和验证状态。

## Goals / Non-Goals

**Goals:**

- 辅助条款失败不进入 `failed`/`tier1`/`severe`/`grammarViolations`，下游「干净」判断自动把它们视为合规。
- 新增一个排序键，位置在 `compareGuideHits` 之后、`tier4` 之前。

**Non-Goals:**

- 不改无手册形态（推动浪、楔形、联合形）的规则。
- 不改三角形 e 浪搜索时禁止 ee 为三角形的角色过滤（`forbidTriangle`）。它是搜索剪枝，放开会扩大递归搜索空间；只把 `parentChildIssues` 里的违规计数改为辅助。
- 不改轴③进行中模板里的 `tier1`（另一套评分）。

## Decisions

1. **来源标记放在判据上**：`makeJudge(..., { source: 'auxiliary', basisRef: '§7.4' })`，默认 `source: 'manual'`。文法问题在 `parentChildIssues` 的 `add()` 里同样带 `source`。备选方案是维护一张规则 ID 白名单，但标记跟着判据走，新增规则时不容易漏。
2. **分数字段**：`scoreCandidate` 把辅助失败放进 `auxFailed`，`auxiliary = auxFailed.length`。`evaluateChildRoles` 把辅助文法问题放进 `auxNotes`/`auxViolations`，父级合并为 `score.auxiliary`、`score.auxNotes`。不并入 `tier2`，因为越界量是硬规则维度。
3. **比较顺序**：`compareGuideHits` 之后比较 `auxiliary`，再比 `tier4`。`evaluateChildRoles` 在多套角色中择优时，硬违规、待证相同的情况下再比辅助数。
4. **三角形几何拆分**：`triangleGeometry` 返回 `manualPass`（不平行、收缩、交点在 e 之外）和 `auxPass`（a-c 不水平、交点在 a/b 最长浪价格区间）。只要两线存在且不平行就返回通道线，使 `triangleExcursion` 在 a-c 水平时仍能计算越线。`pass` 保留为两者同时成立，兼容现有调用。
5. **框架B 振幅比闸门**：改为追加一条辅助不符，不再改 `tier1` 与 `verificationStatus`。
6. **报告**：`candidateViolations` 只返回硬违规；新增 `candidateAuxiliary`。排名表原因列在无硬违规时显示「辅助：…」；主选段落下列出辅助条款不符。JSON 的 `rankedCounts[i]` 增加 `auxiliary` 列表，`score.auxiliary` 计数。`--count` 的 `ruleResults` 每条加 `source`。

## Risks / Trade-offs

- [排名变化] 原先被 0-x 连线等条款淘汰的双/三锯齿、三角形可能重新入选 → 金标准测试逐条复核，变化写进测试说明。
- [前沿筛选] 深层 `preRankKeep` 截断前用基础分粗排，辅助不再加 `tier1`，会有更多候选进入展开 → 数量受 `preRankKeep` 上限约束，不会增加展开总数。
