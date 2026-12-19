# Tasks

## 1. 判据来源与打分

- [x] 1.1 `makeJudge` 增加 `source`（默认 manual）；`scoreCandidate` 把辅助失败放入 `auxFailed`/`auxiliary`，不计入 `failed`/`tier1`/`tier2`/`severe`；单测验证辅助失败不影响 tier1
- [x] 1.2 `compareCandidates` 在指引命中之后、tier4 之前比较 `auxiliary`；`childPairScore` 合并 auxiliary；单测覆盖 spec「辅助条款排在指引之后」两个场景

## 2. 降级具体条款

- [x] 2.1 双/三锯齿 0-x 连线三条判据标为辅助（§7.4）；单测：y 越线时 tier1=0、auxiliary=1
- [x] 2.2 三角形几何拆分 manualPass/auxPass，新增辅助判据；b 浪路径判据标为辅助（§6.14）；单测：平行/张开仍为硬违规，交点区间不符为辅助
- [x] 2.3 `parentChildIssues` 的 §4.6、§5.3、§6.8 问题标为辅助；`evaluateChildRoles` 分开统计；`scopedVerification` 只看硬违规；单测：平台形 c5 衰竭只产生辅助不符
- [x] 2.4 框架B 振幅比闸门改为辅助不符；单测：闸门触发后 tier1 与验证状态不变

## 3. 报告与序列化

- [x] 3.1 `candidateViolations` 只含硬违规，新增 `candidateAuxiliary`；排名表、主选段落、JSON `rankedCounts` 输出辅助条款；单测：只有辅助不符时不显示违规标记
- [x] 3.2 `evaluateExplicitCount` 的 `ruleResults` 带 `source`，total 带 auxiliary；单测：0-x 越线的双锯齿结果非 invalid
- [x] 3.3 README 记录规则分层原则

## 4. 缺数据子浪

- [x] 4.1 验证器区分「数据补不上」（dataUnavailable）与其他待验证原因；未验证比例剔除缺数据角色；单测 `tests/verifier-data-unavailable.test.js` 与 `pendingRatioOf` 用例通过

- [x] 4.2 验证器在最细周期结构合规时按§3.23 豁免（`waiveAtFinest`），父级累计 `waivedRoles`，报告标注；单测覆盖豁免与不豁免两类

## 5. 集成验证

- [x] 5.1 全量 `node --test tests/*.test.js` 通过，对因本变更改变的旧断言逐条说明
- [x] 5.2 用 BTC 日线 2025-10-05 起重跑，并用 `--count 126199.63,60000,82850,57800.19` 复核双锯齿结果
