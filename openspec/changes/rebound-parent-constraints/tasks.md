# Tasks

## 0. 末腿只走完第一子浪的读法（先行修复）

- [x] 0.1 逆势框架B 补入"末腿只走完第一子浪"的多重锯齿（如三锯齿 z 进行中、z-a 为推动浪），末腿角色违规移入 deferred；单测 `tests/final-leg-first-subwave.test.js` 通过，BTC 报告备选表出现该读法

- [x] 0.2 排名表同形态补列"另一分法（端点均为区间极值）"：代表分法把区间极值藏在浪内部时，补一条端点均为极值的合规分法，不占 8 条名额；单测 `tests/ranked-variant.test.js` 通过

## 1. 父级约束模型

- [ ] 1.1 定义约束对象与换算函数（价格口径 / 运行总量口径 / 时间上限 / 状态判定），单测覆盖上涨与下跌镜像、待终点、已满足、已违反
- [ ] 1.2 `deriveParentDegree` 拆分 `zigzag-double-x` 与 `combination-x`，平台 B、单锯齿 B 改用手册约束，`band` 只作软分；单测验证 BTC 夹具下 X 终点下限 69343.93

## 2. Z-b / Y-b 父级候选

- [ ] 2.1 从顶层三/双锯齿候选识别"末腿为推动浪"的唯一违规并生成 Z-b / Y-b 候选，约束按 §4.1 与 §7.1；单测：BTC 三锯齿生成下限 61583.13，其余规则不过时不生成

## 3. 轴②相容性

- [ ] 3.1 轴②情景声明隐含反弹终点并计算 `parentFit`；单测：cont-impulse-3 对双锯齿 X 不相容、对 Z-b 相容

## 4. 报告与序列化

- [ ] 4.1 父级表新增"反弹须达到""截止"两列，轴②每行加父级短注，简报第 2 条写主选父级下限；渲染单测
- [ ] 4.2 JSON `parentDegree.parentCandidates[].constraints` 与 `currentWaveStructures.structures[].parentFit`，保留 `combination` 别名；序列化单测
- [ ] 4.3 README 记录父级约束口径

## 5. 集成验证

- [ ] 5.1 全量 `node --test tests/*.test.js` 通过，对改动的旧断言逐条说明
- [ ] 5.2 用最新 BTC 数据重跑报告，核对父级表、轴②短注与本 change 示例数值一致
