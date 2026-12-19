# Design

## Context

见 proposal.md。现状：`deriveParentDegree` 生成 4 个父级候选（combination / flat / zigzag / impulse），只用 `roleAllows` 判大跌形态是否允许、用回撤比 `band` 打分；`band` 下限不是书中规则（联合 [0,0.5]、平台 [0.5,1.05]）。轴② `buildCurrentWaveStructures` 生成 cont-impulse-3 / connector-bx / reverse-impulse-2 等情景，失效点只来自反弹内部。顶层候选里已有 `zigzag-triple` 等读法，其文法违规记录在 `score.grammarNotes`。

## Goals / Non-Goals

**Goals:**

- 父级候选带可机检的约束对象，供父级表、轴②、简报共用。
- 末腿为推动浪的三/双锯齿候选转成 Z-b / Y-b 父级候选。

**Non-Goals:**

- 不改顶层形态排名（轴①数法表）与 `compareCandidates`。
- 不自上而下用周线/月线重新数父级（§3.10），父级仍为推断。
- 不改轴②情景的生成逻辑与内部失效点，只追加相容性标注。

## Decisions

1. **约束对象**：`{ measure: 'price'|'gross', floor, cap, floorPrice, capPrice, deadline, basisRef, status, note }`。价格口径用"反弹起点 + 比例 × 参考浪价格"换算成终点价位；运行总量口径用"反弹区间最低 + 比例 × 参考浪运行总量"换算成需达到的极值价位。方向按大跌方向镜像。
2. **状态判定**：运行总量口径看反弹迄今极值；价格口径在反弹未结束时恒为"待终点"。时间上限过期且下限未达 → 已违反。上限被越过（如 X 越过 W 起点）→ 已违反。
3. **联合调整拆分**：`zigzag-double-x`（大跌须为单锯齿，§7.1 W 角色）与 `combination-x`（大跌须为非三角形简单调整，§1.7）。保留旧键 `combination` 的 JSON 别名一个版本，指向两者中排名靠前者，便于下游过渡。
4. **Z-b / Y-b 候选来源**：遍历顶层候选（框架 A，含备选），挑 `patternId ∈ {zigzag-triple, zigzag-double}`、规则违规为 0、文法违规恰为 1 条且是末腿角色违规、末腿 `legCharacter.canDrive` 为真者；取排名最前的一条。b 约束按 §4.1 单锯齿 b，时间按 §7.1 的 z/y 时间规则（取 W、Y 时间 5 倍的较小者，从 Z/Y 起点算）。
5. **排名**：存活父级先按约束状态（已违反淘汰），再按原 `band` 软分；`band` 只作软信号，文字依据改为书中常见比例，不再写成门槛。
6. **轴②相容性**：每个情景声明 `impliedReboundEnd`：cont-impulse-3 取摆动极值（反弹已结束）；connector-bx、reverse-impulse-2 为待定（反弹继续）。对每个存活父级算 `parentFit: [{ key, fit: 'ok'|'pending'|'conflict', reason }]`。
7. **渲染**：父级表加两列"反弹须达到""截止"；轴②表每行下加一行"父级：…"短注；简报第 2 条在主选父级的下限未达时写"按主选父级，反弹至少还要到 X"。

## Risks / Trade-offs

- [父级推断不可靠] 父级未经大级别数浪验证 → 约束旁保留"暂定"标记，不据此删除轴②情景，只标注不相容。
- [Z-b 候选误生成] 末腿违规有多种原因 → 只接受"须为单锯齿、实测为推动浪/引导楔形"这一种违规文本对应的角色违规，按违规 id 判定，不按文字匹配。
- [报告变长] 新增列与短注 → 短注每情景一行，细节放 `--verbose`。
