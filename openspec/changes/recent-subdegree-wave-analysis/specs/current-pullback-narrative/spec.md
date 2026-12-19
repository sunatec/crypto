## MODIFIED Requirements

### Requirement: 回撤形态拆不出时自适应下钻子级别
当 `currentPullback` 段在当前分析级别的枢轴数 < 4（不足以拆出可命名的调整形态）时，引擎 SHALL
对该回撤时间窗**下钻子级别**重新取 K 线：自适应步降，起点为当前级别降一级（1d→4h），若子级别
枢轴数仍 < 4 则继续降一级（4h→1h），取到 ≥ 4 枢轴的最粗级别为止。当主流程已经运行并提供了覆盖该回撤段的**近期精细小级别分析结果（`recentSub`）**时，`enrichCurrentPullback` MUST 优先采用该更精细的小级别 K 线、枢轴与已验证五浪结果（取代粗糙的 4h 步降拆解），以免同一份报告中出现 4h 与小级别结论相互冲突的情况；同时 `reboundConfirmation`（「止跌后反弹到哪算开始」）MUST 完整保留。子级别取数与近期小级别结果 MUST NOT 改写大级别主计数树结构（级别卫生）。

#### Scenario: 近期 1h 已验证五浪回调时同步至大级别回撤叙述
- **WHEN** 大级别 `1d` 存在进行中回撤 `51100.24 → 45649.23`，且近期 `1h` 完整引擎已验证该段为 5 浪推动
- **THEN** `enrichCurrentPullback` 使用 `1h` 数据与已验证五浪结果，在叙述中明确指出 `1h` 已验证该段为五浪（`fiveWaveVerified = true`），单段五浪不能作为完整的浪②/b 腿，回调大概率尚未走完
- **AND** 「止跌后反弹到哪算开始」确认表与推动浪门槛照常输出

#### Scenario: 未开启近期小级别分析时保持原有下钻兜底
- **WHEN** 未传入 `recentSub`（如指定 `--recent-tf off` 或离线单测直接调用 `enrichCurrentPullback`）
- **THEN** 引擎沿用原有 `drillPullback` 步降逻辑，行为与变更前完全一致
