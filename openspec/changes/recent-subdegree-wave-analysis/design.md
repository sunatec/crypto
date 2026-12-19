# Design

## Context

`analyze-wave-tree.js` 当前针对单一主周期运行 `buildVerifiedCountTree`，随后仅用轻量的 `enrichCurrentSwing`（在 4h 上凑够 `MIN_POINTS` 即停，无子浪下探验证）和 `enrichCurrentPullback`（`drillPullback` 降级到首个 ≥ 4 枢轴的周期即停）来补足最近走势。当主周期为 `1d`、最近极值点距今仅 1～2 周时，4h 极容易因细节不足导致摆动段「结构待明」、回撤段「拆不出五浪」，而用户需要另外再跑一遍 `1h` 命令才能看清。

## Goals / Non-Goals

**Goals**
- 完全保留大级别自身的主结构分析、子浪验证下探（`wave-subwave-verification`）、周/月线背景、顶层读法与 `reboundConfirmation`。
- 在同一条命令内对近期极值起步段自动运行完整精细的小级别波浪树引擎与子浪验证，并将结果实证回填大级别。
- 小级别报告去重独立大背景，并以大级别语境翻译小级别局部结论，合入同一份 `.md` 与 `.json`。
- 保持 `renderMarkdownReport` 在未启用 `recent` 时输出与历史测试 100% 一致。

**Non-Goals**
- 不做超过两层的无限级联递归（`1w → 1d → 1h` 留作手动指定周期覆盖，自动只做一层细化）。
- 不修改现有 `wave-subwave-verification.js` 验证协议核心。
- 不改变原有输出文件名约定。

## Decisions

### D1 CLI 参数与默认触发边界
- 新增 CLI 参数：
  - `--recent-tf auto|1d|4h|1h|15m|5m|off`：默认当主周期 ≥ `4h`（`1w / 1d / 4h`）且市场允许时为 `auto`；主周期 `< 4h`（`1h / 15m / 5m`）默认关闭，显式传参时才开启。
  - `--recent-start <ISO时间>`：手动覆盖近期小级别的起始时间。
  - `--recent-verify-tf 5m|15m|1h|4h|off`：手动覆盖近期小级别的子浪验证下探周期。

### D2 自适应周期选择（`selectRecentTimeframe`）
- 候选周期序列：`['1d', '4h', '1h', '15m', '5m']`，仅选取严格细于主周期的档位。
- 股票市场仅支持日线与周线，故仅 `1w` 自动选 `1d`，`1d` 自动跳过（返回 `null`）。
- `--recent-tf auto` 时，按最近段跨度 `spanSeconds` 计算各候选周期的预估 K 线根数 `bars = spanSeconds / seconds(tf)`：
  - 优先选落在 `[80, 400]` 区间内且最接近几何中心 `180` 根的周期；
  - 若无周期落在区间内，选择对数距离 `[80, 400]` 区间最近的合法候选周期。

### D3 起点锚定与框架 B 回退（`selectRecentAnchor` + `trimCandlesToAnchorExtreme`）
- **手动起点**：若用户传 `--recent-start`，`mode = 'manual'`，直接从该时间开始。
- **框架 A 极值后段（`mode = 'post-extreme'`）**：当大级别主选为框架 A（`framing === 'A'`），且终点 `endPt` 之后存在有效反向摆动，且距 `endTs` 在目标小周期下预估样本数 ≥ 20 根时：
  - 拉取自 `endPt.timestamp` 起的小周期 K 线；
  - 调用 `trimCandlesToAnchorExtreme(candles, endPt, mainBarSec)`，在主 K 线桶 `[endPt.timestamp, endPt.timestamp + mainBarSec)` 内定位真实极值（`L` 取最小 `low`，`H` 取最大 `high`）所在小周期 K 线索引并从该索引切齐（并重编 `index: 0..N-1`），实现无需手工查表即精准锚定（如 `2026-12-05 21:00+08:00`）。
  - 若裁剪后实际样本 `< 20` 根，自动二次回退到 `extending-final-leg`。
- **框架 B / 极值距今过短回退（`mode = 'extending-final-leg'`）**：当大级别主选为框架 B（末浪延伸中）或极值距今不足 20 根时，回退取大级别主选最后一条腿起点 `prevPt.timestamp` 作为起点，拆解进行中末浪，并在报告标明当前拆解的是「进行中末浪」。

### D4 小级别子浪验证深度（`resolveRecentVerifyTf`）
- 大级别自身的 `buildVerifiedCountTree` 完全保持原有参数与逻辑，不做任何削弱或修改。
- 小级别的 `finestTf` 按自身周期取默认值：`['1h', '15m', '5m'].includes(recentTf) ? '5m' : '1h'`（股票固定 `'off'`）。
- 若主命令显式传入 `--verify-tf off`，小级别同步设为 `'off'`；若传 `--recent-verify-tf`，则优先使用该显式值。
- 补齐 `BINANCE_NATIVE_GRANULARITY['15m'] = 900` 与 `MAIN_BAR_SEC['15m'] = 900`，确保 `15m` 作为 `recentTf` 时可原生拉取与对齐。

### D5 小 → 大实证回填与旧下钻协调（`applyRecentFeedbackToHigherTree`）
- 仅当 `recentResult.mode === 'post-extreme'` 且 `recentTree.primary` 方向与大级别 `ips.structUp` 一致、起止价格吻合（起点误差 ≤ 0.5%，或小级别捕捉到更极端或接近的同向极值）时，执行回填：
  1. 将 `ips.upTree` 替换为 `{ primary: recentTree.primary, alternates: recentTree.alternates || [], sourceTf: recentResult.tf }`，更新 `ips.swingChar = recentTree.primary.klass` 并记录 `ips.swingVerifiedByRecent`。
  2. 检查大级别消费 `ips.upTree` 的全部渲染与评估路径，确保不会拿小级别 `point.index` 去索引大级别 `candles`。
  3. 传入 `leg1CharOverride: ips.swingChar` 重算 `higherTree.currentWaveStructures`；若小级别捕捉到更深回调极值，同步 `syncPullbackExtremeToCws`。
  4. 重算 `higherTree.assessment = situationAssessment(...)` 与 `applyParentDegreeToAssessment(higherTree)`，使大级别父级角色（`deriveParentDegree`）、简报和轴②保持完全一致。
  5. 若 `recentTree.inProgressStruct` 与大级别回调对齐（方向相反且有 `swingExtreme`），提取 `pullbackRecentSub`（含小级别 `candles / fine / swingChar / upTree / verifiedFiveWave`）注入 `enrichCurrentPullback`：
     - `enrichCurrentPullback` 优先使用 `ctx.recentSub`（替代粗糙 4h `drillPullback`），若 `recentSub.verifiedFiveWave` 存在则合并进 `fiveWave` 并标记 `completedReading.fiveWaveVerified = true`、`fiveWaveTf`；
     - `renderPullbackPlain` 对已验证五浪的回调输出实证提示（单段五浪不能代表浪②/b 腿走完，至多是单锯齿的 `(a)` 浪）；
     - 完整保留 `loadReboundConfirmation`（「止跌后反弹到哪算开始」）；
     - 当小级别已完成回填时，跳过旧 4h `enrichCurrentSwing`，避免出现冗余且相互矛盾的 4h 板块。

### D6 大 → 小语境映射（`buildHigherDegreeMapping`）
- 小级别独立运行波浪引擎（不调用 `loadHigherDegreeBackground` 和 `buildTopLevelReadings`），并生成大级别映射摘要：
  - `contextSummary`：点明承接大级别主结构的哪个端点（如 `126199.63 → 40832.87` 之后的 `40832.87` 起步段，或正在延伸的末浪）；
  - `leg1HigherRole`：小级别首段主结构在大级别主选父级方案中的对应浪位；
  - `currentHigherTranslation`：将小级别当前进行段（如局部下跌五浪被小级别局部父级标为「新下跌推动 / 推动 3 浪」）翻译为大级别语境下的含义——在未破大级别生死线前对应大级别回调浪②/b 腿的 `(a)` 浪，跌破生死线后才转化为大级别直接续跌/末浪延伸。

### D7 报告排版与 JSON 输出
- Markdown 报告结构（当 `context.recent` 存在时）：
  1. 主标题、元信息、数浪范围（不变）；
  2. `## 大级别简报（<主周期中文>）`（`renderBrief(..., { withTitle: false, withDisclaimer: false })`）；
  3. `## 近期精细分析（<小周期中文>，自 <起点> 起）`（`renderRecentBrief(...)`）；
  4. 全报告唯一一条免责声明 `> 以上为概率性推断，非投资建议；明细见下方技术细节。`；
  5. `<details><summary>大级别技术细节（<主周期> 轴①②③...）</summary>...</details>`；
  6. `<details><summary>近期小级别技术细节（<小周期> 轴①②③...）</summary>...</details>`（无重复周/月线背景与顶层读法，含与大级别对照说明）。
- JSON 产出：保持原文件名与既有顶层字段不变，新增顶层 `recent` 字段（`serializeRecentResult`），不写入原始 K 线/全量枢轴数组以控制体积。

## Risks / Trade-offs

- **旧测试用例耦合**：`tests/*.test.js` 对默认报告的标题、免责声明条数、JSON 字段有严格断言。通过「未传 `recent` 时 `renderMarkdownReport` 行为 100% 不变」和 `withDisclaimer` 默认 `true` 隔离风险。
- **跨周期索引混用**：`ips.upTree` 来自小级别时其 `points[i].index` 为小级别索引，不可直接用于大级别 `candles`。全量审计调用方均只读 `.price` / `.evidence` / `.timestamp`，不按 `.index` 索引大级别 K 线。
- **网络与耗时**：小级别分析（尤其验证到 5m）在首次无缓存时会拉取小周期分页与局部 5m 窗口；遇到异常时以 `try/catch` 降级回退旧下钻，保证主报告正常产出。
