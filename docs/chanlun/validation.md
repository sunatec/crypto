# 验证记录

当前阶段（2026-12-16）：信号阶段变更 `add-chanlun-divergence-signals` 的任务 20/20 已完成（OpenSpec 4/4 产物、`openspec validate --strict` 通过，尚待归档）；此前形态阶段 43/43 已归档至 `openspec/changes/archive/2026-11-10-rebuild-chanlun-tradingview-indicator/`。K/F/P/S、独立区间L0、L1～L3中枢与走势完成、收盘／预览调度、固定窗口、资源状态及层级显示均已接入并有平台验收记录；信号阶段的 MACD 面积、背驰、三类买卖点、实时预览隔离、提醒与 R 端点诊断见下表新增行。R完成按结构确立路径（R-002～R-006），2026-11-11的原文补查见[r-completion-source-audit.md](r-completion-source-audit.md#2026-11-11-r-002r-006-原文补查)。下表为最新汇总，后续按日期保留的旧等待状态由更新的明确结果取代。

当前正式文件SHA-256：`3f2bd7e1d33a36ab23f5589b545c79dbaa542e169eb311506e418e73c5a862df`；CORE：`7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`（信号阶段新增 MACD／信号／显示／提醒区段，CORE 与形态阶段逐字节一致）。2026-11-10 形态阶段整文件为 `8d3b7e4ec761e49c91bbacad93a4e826f96da835d047710f58578eaa4bba0975`，见[状态码与层级显示复验](#状态码与层级显示复验2026-11-10)；此前依次为L1～L3层级链`3c53bc97…`／`109cba77…`、L1走势完成`124c4ec4…`／`b46041a2…`，见[层级链复验](#l1l3-层级链复验2026-11-10)、[L1走势完成复验](#l1走势完成复验2026-11-10)。2026-11-09的16项共享内核复验绑定其前的CORE`7846cec6…`（整文件`8cc3d48e…`），未在新CORE重跑。更早记录的整文件`9efcd25c…`和CORE`f66e1055…`已过期；下表及早期记录中的通过结果绑定各自当时的CORE（`f66e1055…`、`5d12a261…`、`39aa90ef…`等），不自动升级为当前版本通过。当前CORE的平台复验见[当前CORE复验（2026-11-09）](#当前core复验2026-11-09)及信号阶段记录（2026-11-12 至 2026-12-16）。

## 当前验收矩阵

平台结果 JSON 保存请求版本和快照路径。未写目录的证据文件以 `tmp/chanlun/` 为基准。

| 检查 | 独立预期／范围 | 最新实际结果 | 证据文件 | 状态 |
| --- | --- | --- | --- | --- |
| 当前正式入口 | 蓝笔、橙段、紫框、面板及控件 | 上一版入口和显示控件用户报告通过；新版调整共享端点编号、研究提示和面板字号 | [展示验收](display-validation.md#研究标签与面板排版修订) | 新版研究图已运行，辅助标注变小，局部仍有重叠 |
| K/F/P基础 | KF6/P5/P3A/P3B/I1，18例68前缀 | 五组均PASS；I1经修正后通过 | `baseline-platform-results.json` | 用户报告通过 |
| 特征序列 | F16，16例101前缀；分界、包含、来源、缺口、停止及重载 | 用户回复“F16 PASS”；另有10项相关本地检查通过 | `feature-platform-results.json`及绑定快照 | 用户报告通过 |
| 完整线段 | S12，12例110前缀及预算 | 提前确认反例修正后全套PASS | `compact-platform-results.json` | 用户报告通过 |
| 标准化 | N5，5例59前缀 | N5 PASS及N入口正常 | `normalization-platform-results.json` | 用户报告通过 |
| 连续中枢 | Z13，13例91前缀 | Z13 PASS及连续中枢入口正常 | `center-platform-results.json` | 用户报告通过 |
| 向下离开后的回试下边界 | 严格在核心下方关闭，恰好触边延伸，2例10前缀 | 用户报告 `PASS: 2 Z cases, 10 prefixes` | `center-platform-results.json`、[原文及样例范围](r-completion-source-audit.md#c88-的事件时间和回试边界) | 用户报告通过，限 Z |
| 同前缀的中枢分岔 | 2例16前缀；第8部件区分第二中枢关闭和延伸 | TradingView 窗口已识别，截图超时且控件树未暴露编辑器 | `center-shared-tail.pine.json`、[独立预期](r-completion-source-audit.md#同前缀的中枢内核检查) | 已生成同核脚本，平台待运行 |
| 收盘／预览 | T4，4例38前缀 | T4 PASS及调度入口正常 | `runtime-platform-results.json` | 用户报告通过，限合成tick |
| 窗口 | W8，8例44前缀；固定起点100根截断 | W8 PASS；用户明确确认截断已验证 | `window-platform-results.json` | 用户报告通过；人工项仅绑定功能范围 |
| 保留与回收 | G3，3例338前缀 | G3 PASS | `retention-platform-results.json` | 用户报告通过 |
| 预算与状态 | B5，5例 | B5 PASS及资源状态入口正常 | `budget-platform-results.json` | 用户报告通过，限已实现层 |
| 绘图／控件 | D4，4例及正式控件 | 原D4与正式入口通过；新独立窗格图例未复测 | `display-controls-platform-results.json` | 原版通过，新排版单列待验 |
| 六组同源OHLC | BTC/ETH各60/240/D，每组1008根、固定UTC窗口 | 6/6 组、6,048 根已冻结，tick 均为 0.01；重新核对六组导出范围和 18 份同核校验 CSV 中的参数 | `market-baseline-manifest.json`、各组回执及[实测参数](market-baselines.md#同核校验的实测参数) | 基准任务通过，正式图表配置单独记录 |
| 六组加载／回放／重载 | 相同OHLC、起点、参数下端点／事件一致 | 六组各自首次加载与重载的 1008 根逐字段一致。BTC1h、BTC4h、BTC 日线、ETH1h、ETH4h、ETH 日线的回放分别核对前 506、507、872、507、506 和 871 根。 | `tmp/chanlun/market-validation/platform-results.json`、[平台核验记录](market-baselines.md#btc1h-首次加载校验) | 6/6 组通过，限固定窗口和所列回放前缀 |
| 六组信号加载／逐K回放／重载（8.2） | 相同冻结 OHLC、固定起点与参数下，信号的类型／价格／时间逐前缀一致 | 六组均 `PASS: M-<组>, 1008 input bars`；前缀 252/504/756/1008 的信号数与两条累计校验、末信号（类型@价格tick@确认时间）在加载与重载两轮相同，五组面板逐像素等值；ETH 日线窗口无确认信号 | `tmp/chanlun/platform-evidence/2026-12-12/8.2/`、[8.2 运行记录](#2026-12-13-任务-82-平台运行六组固定窗口的信号加载与重载对照完成) | 6/6 组通过，限前缀检查点（本版无 CSV 导出） |
| 真实未收盘多tick | 盘中候选出现／消失／移动、确认前缀隔离与收盘唯一提交 | BTC 1 分钟面板显示 RT8.3 PASS，194 次收盘、出现／消失／移动均为 true | `tmp/chanlun/live-validation-pass-194.png`、`tmp/chanlun/live-validation.pine.json` | 通过。已归档 PASS 截图及两条日志，含候选出现和移动明细 |
| 5000根／研究／三层压力 | 预算、停止原因、裁剪不改变结构 | P5000 同窗裁剪、保留峰值及 Profiler 估算已记录；三层压力见下表「5000根三层压力（信号阶段 8.1）」 | [P5000 实测](#p5000-默认窗口资源观测)及对应截图 | 已实现层通过，三层压力见信号阶段 8.1 行 |
| 普通／研究实际渲染 | 层次、K线可读性、字号、密度 | BTC1h 普通与研究视图结构一致；字号 24 可辨，笔编号间隔 3 时标签由 120 降至 69；大字号面板和共享端点标签有重叠 | [展示验收](display-validation.md#正式指标实图验收)及三张正式截图 | 已核对当前实装图层 |
| 历史失败复测 | 按旧版哈希保留故障，修正后执行对应断言 | I1 函数长度及 token 限制、Z13 分支过长曾导致编译失败；S12 曾在第 12 前缀提前确认。修订版均有用户 PASS | `baseline-platform-results.json`、`center-platform-results.json`、`compact-platform-results.json` | 旧版失败已留证，修正版通过 |
| 全规则平台执行（8.1） | 正式编译及所有适用规则的逐前缀证据 | 已实现层有上表的专项通过记录，R 完成和 L2/L3 断言尚无实现。当前 CORE `7846cec6…` 的 16 项共享内核断言已于 2026-11-09 复验通过，见[当前CORE复验](#当前core复验2026-11-09) | [规则边界](implementation-blockers.md) | 部分执行，整体未完成 |
| 非普通图表输入 | 明确提示并阻止内核推进 | BTC1h 实图显示普通 K 线限制，接收 0 根、全部确认计数为 0；B5 覆盖同核门控 | `tmp/chanlun/unsupported-btcusdt-60-heikin-ashi.png`、`budget-platform-results.json` | 非普通输入实测通过，6.5 层数上限待 L2/L3 |
| 闭区间边界 | 单点形成、回试触边、包络接触分开核对 | Z13、两例回试和 D4 支持当前 L1 约定 | [规则适用范围](rules.md#闭区间的适用范围) | 当前 L1 已核对，上层事件待实现 |
| R 迟到确认独立预期 | 端点早于证明；窗口结束不补发；上层只消费一次 | 本地测试核对假定证明引用的部件已可用、端点与成员极值一致，以及两路事件和上层计数 | [逐前缀证据](evidence-traces.md#迟到证明与上层消费) | 条件预期已完成，待 R 实现后执行 |
| 三层走势绘图适配器 | 层级颜色、类型标签、候选线型和退化边界 | MV3 普通视图 PASS，青色虚线和红色单点边界可见，紫色标签被提示遮挡 | [展示验收](display-validation.md#mv3-合成走势显示核对)、`tmp/chanlun/render-MV3-normal-pass.png` | 合成断言通过，位置修订及正式走势接入分别跟踪 |
| R完成／递归 | 充分证明、最终归属及逐前缀事件 | 原文补查保留正向路径，尚缺完整可执行锁定条件 | [原文补查](r-completion-source-audit.md)、[阻塞记录](implementation-blockers.md) | 规则门槛未满足 |
| 旧版迁移 | 全部必需验收通过后内容校验归档 | 2026-11-10 已 git mv 迁入 archive/chanlun/，迁移前后 SHA-256 一致 | [archive/chanlun/README.md](../../archive/chanlun/README.md) | 通过 |
| 信号规则冻结与来源（1.1～1.4） | 背驰、盘整背驰、三类买卖点与盘整背驰点的规则、原文页和独立预期 | 规则表与原文来源已登记，规则 ID 可被样例检查器识别；趋势／盘整背驰与三类买卖点的端点、失效条件、确认时刻已冻结，WD-255 标为 editorial；`check-fixtures.mjs` 通过 | [rules.md](rules.md)、[sources.md](sources.md)、`tests/fixtures/chanlun/signals/` | 已完成（1.1～1.4） |
| 信号独立样例与检查器（2.1～2.3） | “已完成部件＋逐根 MACD 柱值”输入与信号预期字段 | `check-fixtures.mjs`：54 fixtures（信号 19 例、154 前缀，reviewed 19，draft 0），类型／层级／方向／面积／发生／确认时间／依赖字段可校验 | `tests/fixtures/chanlun/signals/`、`tools/chanlun/check-fixtures.mjs` | 本地通过（contract-only，不代替 Pine 执行） |
| MACD 前缀与段面积（3.1、3.2） | 参数 12/26/9，前缀和按时间二分查找，面积不可用状态 | 同核脚本平台 PASS：`25112 bars vs ta.macd, 120 probes (96 available / 24 unavailable), recycled 24077, worst gap 0.0000000001019` | `tmp/chanlun/macd-platform-results.json`、`tmp/chanlun/macd-btcusdt-60-pass.jpg`、[第3组](signal-validation.md#第-3-组macd-前缀和与段面积任务-3132) | 平台通过（同核验证脚本） |
| 背驰判定与买卖点（4.1、4.2、5.1） | D1～D3 只读接入、趋势／盘整背驰、一二三类买卖点、依赖与去重 | 同核脚本 `PASS: D5, 19 fixtures, 154 prefixes`：25 个信号／28 条未成立记录逐前缀一致，含预览、重复、重载、预览部件转换；CORE 逐字节未变 `7bea4f3a…` | `tmp/chanlun/divergence-platform-results.json`、`tmp/chanlun/divergence-btcusdt-60-pass.jpg`、[第4组](signal-validation.md#第-4-组背驰判定任务-4142)、[第5组](signal-validation.md#第-5-组买卖点与预览任务-5152) | 平台通过（同核验证脚本） |
| 实时隔离预览与重载一致性（5.2） | BTC 1 分钟真实 tick：候选出现与盘中消失、收盘唯一提交、固定起点重载逐字段一致 | RT5.2 自然行情 `76/76` 收盘无 FAIL，快照恒为 `5:930307516:412123570`，16:43 固定起点重载重算一致；注入假设部件脚本 `RT5.2 PASS`（closed=30，出现／消失／注入均 true，已提交 5、重复 0），同起点（12-14 18:28）重载与在线 5 条完整记录逐字段相同、摘要同为 `5:591028204:686949816` | `tmp/chanlun/platform-evidence/2026-12-16/live52/`、[2026-12-16 运行记录](validation.md#2026-12-16-任务-52-平台运行rt52-实时观测固定起点重载与注入假设部件完成) | 平台通过（任务 5.2） |
| 显示与提醒（6.1～6.3） | 普通／研究视图实图、买卖点标记与结构编号区分、标签预算、确认信号提醒 | 正式指标编译运行；普通／研究实图归档，买5／卖5＝D1 10；提醒日志 8 条与面板买5／卖3 一一对应，每条信号 ID 唯一；用户指南与对照文档更新 | `tmp/chanlun/signals-normal-btcusdt-60.jpg`、`tmp/chanlun/signals-research-btcusdt-60.jpg`、`tmp/chanlun/signal-market-evidence/btcusdt-1m-alert-log-20261210.json`、[validation.md](validation.md#2026-12-10-任务-62提醒日志与确认信号一一对应) | 平台与文档完成（6.1～6.3） |
| R 端点诊断（7.1、7.2） | 已完成走势端点与第一类买卖点的比对标签及 BTC/ETH 六组统计 | 正式指标编译运行，研究视图确认 R2 诊断标签，LEVELS／CHAIN 复跑读数一致（CORE 未变）；六组 5000 根 1 分钟样本 BTC 2/2、ETH 5/5 未重合，暂不改 R 完成规则 | `docs/chanlun/r-completion-source-audit.md`、[第7组](signal-validation.md#第-7-组r-端点诊断任务-7172)、`tmp/chanlun/levels-platform-btcusdt-60-pass.png` | 完成（R-002～R-006 不变） |
| 5000根三层压力（信号阶段 8.1） | 信号区不破时间／数组／绘图上限，超限只停信号确认，关闭信号不影响形态 | 默认、fixed、fixed-research、fixed-signals-off、fixed-signallimit2 五变体平台跑通；线／框／标签均在预算内，capped=0；signallimit2 只停信号层，signals-off 信号区全空且形态与基线逐字段相同 | `tmp/chanlun/platform-evidence/2026-12-12/`、`tmp/chanlun/pressure-validation.pine.json`、[8.1 运行记录](validation.md#2026-12-12-任务-81-复跑固定起点重钉-0400-utc-后四个固定变体重跑完成取代上表固定变体四行) | 平台通过（5 变体） |
| 本地工具测试（信号阶段） | 全部 chanlun 工具与信号样例回归 | `node --test tools/chanlun/*.test.mjs` 160 项通过；样例检查器 54 fixtures／357 prefixes（信号子集 19／154 reviewed） | `tools/chanlun/*.test.mjs`、`tools/chanlun/check-fixtures.mjs` | 本地通过（不代替平台验收） |

8.5 验收汇总已完成。本轮按记录重读并核对 53 条已归档的脚本、截图和 CSV 的 SHA-256。实际平台结果依各行范围验收，R 完成、上层递归、三层压力和最终归档仍按各自条件执行；信号阶段新增行对应 `docs/chanlun/signal-validation.md` 与 `docs/chanlun/validation.md` 的 2026-11-12 至 2026-12-16 记录。

## 状态码与层级显示复验（2026-11-10）

任务6.5新增走势层与上层中枢的受限状态码及“已达层数上限”提示；7.1、7.4新增L2/L3的显示开关、颜色、按层绘制与走势类型文字。CORE变为`7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`（其间把`ChanLevels.limit`改名为`levelLimit`，避免撞上中枢加载摘要测试的正则）。机器可读记录见`tmp/chanlun/status-levels-platform-results.json`，快照在`tmp/chanlun/compiled/core7bea4f3a-*.pine`。环境与方法同前。

| 检查 | 脚本SHA-256（前8位） | 预期 | 实际 | 状态 |
| --- | --- | --- | --- | --- |
| 正式指标（4小时） | `8d3b7e4e` | 编译加载；原计数不变；面板有走势完成与上层中枢行 | 编译加载成功；分型1670、笔364、线段53、L0 53、L1中枢9；走势完成4/0/0、上层中枢1/0；见到`L1-M#5 · 待定`标签 | 仅编译加载，非断言 |
| 正式指标（日线，3372根） | `8d3b7e4e` | 同上 | 分型1102、笔243、线段32、L0 32、L1中枢4；走势完成2/0/0、上层中枢0/0；见到进行中标签 | 仅编译加载，非断言 |
| 状态用例 B6 | `09cb7144` | `PASS: B6, 6 cases` | 一致，首次运行通过 | 通过 |
| 直接层级（9例） | `d4a337c7` | `PASS: 9 R cases, 133 prefixes` | 一致 | 通过（字段改名后重跑） |
| 层级链（3例） | `b9603247` | `PASS: 3 chain cases, 84 prefixes` | 一致 | 通过（字段改名后重跑） |
| D4 展示控件 | `f77efbbc` | `PASS: D4, 4 cases` | 一致（橙色为脚本写定） | 通过（渲染层已改） |
| D5 展示控件（含走势类型文字断言） | `04e36a2e` | `PASS: D5, 5 cases` | 一致（橙色为脚本写定） | 通过，合成图例，非行情识别 |
| I1 | `0a828f8d` | `PASS: I1, 1 cases`，无编译限制错误 | 195,331字节编译通过，一致 | 通过 |

状态优先级：非普通图表、样本截断、样本上限在前；其次资源停止，按S→Z1→R1→Z2→R2→Z3→R3由低层到高层；再是历史不足、等待起点、初始化与待定；最后是层数上限。B6逐条断言了这些顺序，包括“数据不足优先于层数上限”“样本截断优先于层数上限”“停止优先于层数上限”“层数上限只对最高配置层成立（上限2时L1 capped不显示，上限3时L2 capped不显示）”。

本地检查：在仓库副本中运行全部chanlun工具测试，97项通过。各生成脚本体积上限与显示控件测试里固定的CORE哈希按新CORE更新；验证脚本各增约15～20 KB，I1达195,331字节但仍通过编译。

核对边界：本轮仅在新CORE上跑了B6、直接层级、层级链、D4、I1及正式指标；2026-11-09的16项中其余13项（F16、Z13、同前缀分岔、回试边界、KF6、P5、P3A、P3B、S12、N5、T4、W8、G3）绑定旧CORE`7846cec6…`，未在新CORE重跑（已于同日晚些时候全部重跑并通过，见[当前CORE全量复验](#当前core全量复验2026-11-10)），B5已由B6取代。L2/L3中枢框、已完成走势的类型文字与各层显示开关的实际切换没有目视确认（4小时图缩放受限，日线上L2中枢为0）；`L1-M#5 · 待定`与进行中标签已见。截图未归档。随后用户目视确认：L2中枢框已画出、各层显示开关切换有效（关闭“显示L2中枢”框消失，计算不变）；并提供实图`tmp/chanlun/render-L1-M1-expansion-evidence-user.png`（SHA-256 `e77aeb532cd43a862e8ec92abd3951ca711744875988d92d7798bf13b4be4883`），粗紫线L1走势旁标签为`L1-M#1 · 含扩展证据 · 起点截断`，即层级前缀编号、内核类型与起点截断标记均已画出。上述为用户目视报告，除这一张外未附截图；盘整、上涨、下跌三种类型文字未在实图逐一看到，之后由D5（原D4加入走势类型文字断言，`PASS: D5, 5 cases`，哈希`04e36a2e…`，快照`tmp/chanlun/compiled/core7bea4f3a-D5-04e36a2e….pine`）通过`label.get_text`逐条断言覆盖：盘整、上涨、下跌、含扩展证据·起点截断、待定·进行中、L2/L3前缀、斜率不影响类型、旧uptrend/downtrend及完成后原地重绘。该证据来自合成输入，不代表实图。据此勾选7.1、7.4。

## L1～L3 层级链复验（2026-11-10）

任务5.5把中枢链与走势层泛化到层级，并由共享的`chan_stack_step`把L1提交的部件送进L2、L3，CORE变为`3c53bc97d92a739e727b93e8cb3cbdbe21ff4d7f8d44079e6cf15855e349d170`。独立预期：`tests/fixtures/chanlun/recursion/structure-completion.json`（9例133前缀，新增L2正例、L2价格不相接、L3层数上限）与`level-chain.json`（3例84前缀），均由[rules.md](rules.md)人工推导，未经过待测实现。机器可读记录见`tmp/chanlun/levels-platform-results.json`，脚本快照在`tmp/chanlun/compiled/core3c53bc97-*.pine`。生成命令：`node tools/chanlun/build-recursion-validation.mjs [FIXTURE OUTPUT]`及其`--chain`形式。环境同前：BINANCE:BTCUSDT 4小时，账号sunvy（Premium），专用布局`chanlun-validation`；脚本经`pbcopy`写入剪贴板并读回哈希，由用户粘贴；运行时错误从图例错误信息读取，结果读自表格，期间用图表接口隐藏其他验证指标以免表格重叠。

| 检查 | 脚本SHA-256（前8位） | 预期 | 实际 | 状态 |
| --- | --- | --- | --- | --- |
| 直接层级（9例） | `a5f4affa` | `PASS: 9 R cases, 133 prefixes` | 一致；修复前的脚本前8例通过，第9例`R-L3-CAP/prefix-11`报`capped expected=false actual=true` | 通过 |
| 层级链（3例） | `545dbc9c` | `PASS: 3 chain cases, 84 prefixes` | 一致，首次运行通过 | 通过 |
| 正式指标（新CORE） | `109cba77` | 编译加载；原有计数不变；面板显示走势完成行 | 编译加载成功；确认分型1670、笔364、线段53、L0 53、L1中枢9，最近中枢#9同前；`走势完成 L1/L2/L3：4/0/0`；有效起点2024-07-29 20:00 UTC | 仅编译加载，非断言 |

覆盖：L2输入只要求时间相接（第9个部件起点价与前一终点价不同仍正常）；层级标识为`/L2/`；最高配置层完成的走势保留并标记capped且不上送，起点截断的首条走势不标记；链中L1在第11、18、23、28个前缀完成，三个上层部件`[4,18]`、`[8,18]`、`[9,17]`依次到L2，第28个前缀形成核心`[9,17]`、统计`[18,17,9,4]`的首个L2中枢，来源依赖即三个下层部件；层数上限1时L1不上送并标记capped；上层各步不改写L1已确认历史与状态（与仅L1的重放逐前缀比较）；重复输入、前缀重载、副本隔离、事件不可变。

缺陷记录：层数上限用例首次暴露一处实现错误。完成一条走势时先把状态重置为下一条走势，之后才判断capped，读到的是下一条的截断标记，使起点截断的首条走势被误标为已达上限。改为读取已完成走势的记录后通过。

核对边界：L3消费L2提交的部件没有端到端长链样例，由直接层级用例（L3标识与上限）覆盖；L2走势自身的完成与向L3提交仅由直接层级用例间接覆盖。BTCUSDT 4小时的真实面板显示L1完成4次、L2/L3为0，该结果未独立审计，也不是预期值。此前16项共享内核复验绑定CORE`7846cec6…`，新CORE上未重跑，I1体积大，可能再触碰编译上限。截图未归档。

## L1走势完成复验（2026-11-10）

任务5.4在共享CORE加入L1走势完成（R-002～R-006，结构确立路径），CORE由`7846cec6…`变为`124c4ec45c7fe97863a56790421a36ca1496162363f76a4ed80fd6c6c90204a6`。独立预期为`tests/fixtures/chanlun/recursion/structure-completion.json`，6例79前缀，由[rules.md](rules.md)的R正反例人工推导，未经过待测实现。机器可读记录见`tmp/chanlun/recursion-platform-results.json`，脚本快照在`tmp/chanlun/compiled/core124c4ec4-*.pine`。生成命令：`node tools/chanlun/build-recursion-validation.mjs [FIXTURE OUTPUT]`。环境与方法同下节：BINANCE:BTCUSDT 4小时，账号sunvy（Premium），专用布局`chanlun-validation`，脚本经`pbcopy`写入剪贴板并读回哈希，由用户粘贴，点击添加与读取面板由操作方完成。

| 检查 | 脚本SHA-256（前8位） | 预期 | 实际 | 状态 |
| --- | --- | --- | --- | --- |
| R 走势完成（6例） | `764acaaa` | `PASS: 6 R cases, 79 prefixes` | 一致；开头字母起初被图表头部遮挡，调宽视口后读到完整一行 | 通过 |
| 正式指标（新CORE） | `b46041a2` | 编译并加载，面板计数与此前一致 | 编译加载成功；确认分型1670、笔364、线段53、L0 53、L1中枢9，最近中枢#9时间与价格同上午；有效起点因自动5000根窗口随新K线滑动而变为2024-07-29 20:00 UTC | 仅编译加载，非断言 |

覆盖：18部件正例在第11、18个前缀各完成一次（第一次端点取C7终点4，范围[4,20]，类型趋势，起点截断不上送；第二次端点取C14终点18，范围[4,18]，类型盘整，作为L2首个部件提交一次）；回试触边使Z3延伸、W1保持进行中；同向关闭不完成；两条C99续接均无完成；成员预算5时第6个输入被保留并停止本层；另含重复输入、前缀重载、副本隔离、完成事件不可变和归档上限检查。

核对边界：首次粘贴旧版脚本（`bd10e63d…`）报CE10093，原因是验证外壳里把变量命名为`input`，与内置命名空间冲突，CORE未变；改名后生成`764acaaa…`通过。本地4项检查只验证契约、生成和CORE边界，不执行Pine。生产面板尚未显示R结果；L2/L3消费提交的部件属5.5，成员预算（2×中枢来源=128）未在真实行情上触发过。此前16项共享内核复验绑定CORE`7846cec6…`，新CORE上未重跑，其中I1体积最大，可能再次触碰编译上限；重跑与否按风险另行决定。

## 当前CORE复验（2026-11-09）

起因：`display-controls-validation.test.mjs`里固定的CORE哈希`f66e1055…`与当前`chanlun_original.pine`的CORE`7846cec6…`不符，说明此前的平台通过记录并不覆盖当前CORE。该断言已更新为当前值，只让本地检查与现状一致，不代表平台验收。随后在TradingView对当前CORE重跑共享内核验证。机器可读记录见`tmp/chanlun/core-7846cec6-platform-results.json`，所粘贴脚本的原样快照按哈希保存在`tmp/chanlun/compiled/core7846cec6-*.pine`。

环境：TradingView网页版，账号sunvy（Premium），专用布局`chanlun-validation`，`BINANCE:BTCUSDT`，4小时，普通K线。方法：脚本由`pbcopy`写入剪贴板并读回SHA-256，用户在Pine编辑器粘贴（`cmd+A`、`cmd+V`），再由操作方点击添加/更新到图表并读取面板。生成时使用仓库副本，未改动入库的`tmp/chanlun/`文件。

| 检查 | 脚本SHA-256（前8位） | 预期 | 实际 | 状态 |
| --- | --- | --- | --- | --- |
| 正式指标 | `8cc3d48e` | 编译并加载 | 编译、加载成功；面板：有效起点2024-07-29 12:00 UTC，接收4999根，分型1670，笔364，线段53，L0 53，L1中枢9 | 仅编译加载，非断言 |
| F16 特征序列 | `bd70810d` | `PASS: F16, 101 prefixes` | 一致 | 通过 |
| Z13 连续中枢 | `204d31d7` | `PASS: 13 Z cases, 91 prefixes` | 一致 | 通过 |
| 同前缀中枢分岔 | `ed3cd6d0` | `PASS: 2 Z cases, 16 prefixes` | 一致 | 通过，首次平台执行 |
| 回试下边界 | `7003ea9a` | `PASS: 2 Z cases, 10 prefixes` | 绿色`…ASS: 2 Z cases, 10 prefixes`，首字母被图标遮挡 | 通过，按所读记录 |
| KF6 | `408faf8c` | `PASS: KF6, 6 cases` | 一致 | 通过 |
| P5 | `bc3a70ce` | `PASS: P5, 5 cases` | 一致 | 通过 |
| P3A | `efdea3bd` | `PASS: P3A, 3 cases` | 一致 | 通过 |
| P3B | `1a5f59a4` | `PASS: P3B, 3 cases` | 一致 | 通过 |
| I1 | `318c0670` | `PASS: I1`，176,685字节无编译限制错误 | `PASS: I1, 1 cases`，无CE10296及token超限 | 通过 |
| S12 全套 | `b933810b` | `PASS: 12 S case(s), 110 prefixes, budgets` | 绿色`…S: 12 S case(s), 110 prefixes, budgets`，首部被价格标签遮挡；面板第二行印出`CORE 7846cec62c0a…` | 通过，按所读记录；直接运行全套，未先跑smoke |
| N5 标准化 | `9af29147` | `PASS: 5 N cases, 59 prefixes` | 一致，面板印出`CORE 7846cec62c0a…` | 通过 |
| T4 收盘／预览 | `3fdde2a8` | `PASS: T4, 38 prefixes` | 一致 | 通过，限合成tick |
| W8 窗口 | `e5b4b62d` | `PASS: W8, 44 prefixes` | 一致 | 通过，限合成OHLC |
| G3 保留／回收 | `eb12f5ae` | `PASS: G3, 338 prefixes` | 一致 | 通过 |
| B5 预算／状态 | `8907f784` | `PASS: B5, 5 cases` | 一致 | 通过，限已实现层 |
| D4 展示控件 | `e55e75e7` | `PASS: D4, 4 cases` | 一致（橙色文字为脚本写定） | 通过，合成图例，非行情识别 |

核对边界：剪贴板哈希在每次粘贴前读回；编辑器内容以行数和可见文字核对，未做逐字节哈希。早期有数次粘贴发现剪贴板为空或编辑器未被替换，均已重做，未采用这些尝试的结果。截图未归档入库。未执行：8.4默认5,000根／三层／研究开关压力场景，真实未收盘多tick的重复核对，六组固定行情的加载／回放／重载（沿用2026-11-08的记录，绑定当时CORE），以及新独立窗格图例之外的展示截图矩阵。R完成与L2/L3断言尚未实现，任务8.1不据此勾选。

## 早期记录（截至2026-11-03）

以下表格及后续追加段落保留历史版本、失败和修正过程；当前状态以上表及最新日期的明确结果为准。

F16待验版本（2026-11-06）：脚本SHA-256为`4518922b191889a0bfe2295f9653511fb645680550557e0458109d1f50033930`，135148字节，使用当前正式CORE。快照及16个独立样例哈希见`tmp/chanlun/feature-platform-results.json`。执行`node --test --test-reporter=dot tools/chanlun/feature-compact.test.mjs tools/chanlun/feature-validation.test.mjs`，10项通过；其中4项为新编码／驱动检查，6项为原特征契约检查。检查包括全部输入与101个预期的构造数据往返核对、字段覆盖、逐前缀调度、坏契约拒绝和产物清单绑定，没有执行JS形态算法。OpenSpec严格校验通过。此次本地结果不替代F16实际Pine，也未重跑或扩展旧平台PASS的版本范围。

## 已执行

| 检查 | 命令 | 预期 | 实际 | 结论 |
| --- | --- | --- | --- | --- |
| 样例契约 | `node tools/chanlun/check-fixtures.mjs` | 所有样例格式合法；draft单列 | 52例、341前缀；51 reviewed、1 draft | 通过，限格式与内部一致性 |
| 检查器与生成器 | README中的9个test.mjs路径 | 坏契约拒绝、同核／数据编码与覆盖、确认历史原引用及隔离断言 | 54项通过、0失败；中枢子集在命名修正后复核通过 | 通过，限工具 |
| 独立中枢样例 | `node --test tools/chanlun/center-validation.test.mjs` | 独立预期及共享CORE生成 | centers子目录7例32前缀，与主目录52例分别检查 | 通过，限工具 |
| 共享脚本生成 | `node tools/chanlun/build-validation.mjs` | 同一Pine内核＋reviewed样例，草稿跳过 | 46例入选（原34例及12例完整S），另生成S专用脚本；仅1例R草稿跳过；含端点/方向/成员/依赖/事件、分界/极值来源/预算停止、前缀重载和隔离断言 | 通过，限生成；Pine未执行 |
| 展示脚本生成 | `node tools/chanlun/build-render-validation.mjs` | 同一CORE与RENDERER、明确合成数据、无行情结论 | 已生成层次/字号/填充/退化/预算/清理/计算隔离场景 | 通过，限生成；渲染未执行 |
| 原文校验 | SHA-256与来源页核对 | 原文来源可定位，修订单列 | 已复读C78第198–199页；N价格依据及E-008工程选择分别列出 | K/F/P/S及N已核对；R/Z未冻结 |

上面reviewed表示样例预期经过人工推导，不表示Pine运行通过。R草稿只保留几何交集和禁止提前完成的约束，不能计入递归正确性通过数。工具拒绝未来或循环依赖，并不证明尚未实现的递归调度不存在循环。

## 早期平台状态与未执行项

| 检查 | 预期 | 实际／证据 | 状态 |
| --- | --- | --- | --- |
| 基础版正式Pine编译（7342…快照） | TradingView编辑器编译通过 | 用户按本轮源码编译请求回复“编译成功”；对应版本见下方记录 | 用户报告通过 |
| S专用共享脚本（9例） | 编译成功、断言PASS | 用户回复“S验证PASS”，版本见快照记录 | 用户报告通过 |
| 新线段版正式入口 | 编译运行、蓝笔橙段可见 | 用户回复“新版运行正常”，版本见快照 | 用户报告通过 |
| 修正版S12展开脚本 | 编译成功、12例断言PASS | 用户报告编译超时；未得到断言结果 | 编译未通过，待精简入口复核 |
| 同核精简S入口 | 单例／全套分别编译执行并PASS | 初始单例PASS；全套发现错误确认20→3，修正后用户回复“S12修正版 PASS” | 当前修正版12例／110前缀及预算，用户报告通过 |
| 正式入口当前修正版 | 编译／运行且蓝笔橙段正常 | 用户回复“正式入口修正版正常”，ea007bb3…版本 | 用户报告通过 |
| S→N共享验证 | 5例59前缀、字段／时刻／依赖／顺序／重载／隔离断言 | 用户回复“N5 PASS”，a2a10aff…脚本 | 用户报告通过 |
| 含N生产入口 | L0数等于确认段数，蓝橙和灰色N0研究映射正常 | 用户回复“N入口正常”，363e1e50…版本 | 用户报告通过 |
| 基础KF/P分片 | KF6／P5／P3A／P3B／I1共18例68前缀 | 五组均有用户报告PASS，含共享重放修正版I1；哈希与快照逐组记录 | 用户报告通过 |
| 其他共享脚本与展示脚本 | 编译成功、全部适用断言PASS | 未收到执行结果 | 尚未执行 |
| 全规则逐前缀断言 | 覆盖K/F/P/S/N/R/Z独立预期 | KF6、S12及N5有PASS；P及特征全套未完成，R/Z仍待冻结 | 部分执行，未完成 |
| BTCUSDT 60 | 固定TradingView OHLC／起点，加载、回放、重载一致 | 窗口、数据及证据待采集 | 尚未执行 |
| BTCUSDT 240 | 同上 | 待采集 | 尚未执行 |
| BTCUSDT D | 同上 | 待采集 | 尚未执行 |
| ETHUSDT 60 | 同上 | 待采集 | 尚未执行 |
| ETHUSDT 240 | 同上 | 待采集 | 尚未执行 |
| ETHUSDT D | 同上 | 待采集 | 尚未执行 |
| 真实未收盘多tick | 预览不污染正式状态，收盘唯一提交 | 已写K/F/P/S提交及深复制预览代码、生成隔离断言；未取得可用平台观察 | 尚未执行 |
| 5000根／三层／研究视图压力检查 | 计算与图形配额内运行，受限提示正确 | 2026-11-10 在当前核通过，见[压力复验](#5000根三层研究开关压力复验2026-11-10) | 通过；Profiler 已于 2026-11-11 补测（见全历史一节），L3 实图未触顶 |
| 普通／研究视图渲染 | 两种模式、字号8/12/24、同层色、浅填充、标签密度 | 合成脚本与核对清单见display-validation.md；未取得实际渲染证据 | 尚未执行 |
| 旧版归档 | 所有必需验收通过后逐文件校验迁移 | 已迁移，哈希一致（17ff2265…、d72bd1fe…） | 通过 |

六组目标feed为设计选定的`BINANCE:BTCUSDT`和`BINANCE:ETHUSDT`；这里不是实际采集或权限可用性声明。没有把本地其他行情缓存当作同源基准。

## 本次平台环境尝试

使用computer-use枚举到正在运行的TradingView桌面程序。初次状态捕获返回`no screenshot targets found`；重新枚举并绑定后重试返回`FrameArrived timed out: timed out waiting on channel`。没有取得可操作的编辑器画面，因此编译／运行保持“尚未执行”，不是断言失败，也不推断账号或回放权限不足。未在其他feed上声称完成六组合验收。

当前共享内核SHA-256：`39aa90ef10d2ae877fea59a27d1d733ac4a74c9bc18427eaada3d8d29f6795d5`。此值对应生成器提取并trim后的内核文本，非整个生产文件哈希。修改内核后须重新生成验证文件并重新执行平台检查。下方历史结果按各自哈希保留。

补充：无截图的可访问性回退只返回窗口、窗格与区域，未暴露Pine编辑器控件；因此仍无法执行编译。此回退没有改变平台验收状态。

## 本轮继续实施

任务总数43，已勾选11项（新增2.2、4.4）。生产计算已增加P-002筛选、同类极值替换、末笔延伸和前笔锁定；正式提交的笔接入蓝色实线，隔离预览接入虚线。普通模式默认关闭F标注，保留P编号及颜色／线宽控制。任务4.1–4.3代码及独立预期已准备，但同核Pine断言尚未运行，沿用未勾选状态；2.2已补齐两类终结及第81课更正预期，4.4特征处理器和研究适配器代码完成；4.5–4.7的S实现和行情接入已有代码、平台核对未执行；7.1/7.2/7.4仍缺递归结果和实际渲染验收，8.6仍缺实际渲染。

新增的六例P生命周期分别覆盖下降／上升延伸、相等来源、无效反向分型、首笔锚点替换与锁定前缀不变。OHLC联动在前缀8产生候选笔、前缀12以第三分型锁定第一笔；同时出现的不合规候选顶会清空瞬时笔事件，绘图改从保留的最后笔记录生成待确认投影，以防漏画。相关端点、依赖和时刻由样例人工给定，未从待测内核输出回填。

本轮能从可访问性读取Pine编辑器默认示例和“添加到图表”按钮；向观察到的代码区写入当前源码时返回`element 834 no longer exists in TradingView.exe`，复读仍为默认示例，截图重试返回`window capture timed out: timed out waiting on channel`。当前源码未成功载入编辑器，故未执行其编译、内核断言或展示断言。这是自动化访问错误，不是Pine编译结果。

当前绘图区SHA-256：`c5c09efe524f36a972cb57d85f555cd13947e6b41344ad70d231ad3467a3e338`。与内核相同，哈希对应生成器提取并trim后的共享区段。

本轮再次枚举桌面窗口，能读取“Pine编辑器”切换按钮；点击该新观察节点返回`coordinate input geometry is unavailable`。重新枚举／绑定后截图返回`FrameArrived timed out: timed out waiting on channel`。当前K/F/P版本仍未载入或编译，没有把图上已存在的竞品指标视作本脚本结果。

新增S两类终结、候选后缀与批量确认、原子资源停止及橙色绘图。9例完整S均已接入同核驱动；43例入选、31项工具检查通过，仅R草稿跳过。展示脚本从合成笔调用实际S内核。上述仍是本地工具检查，尚未执行Pine断言。未重新声称完成平台访问；已请求用户提供当前源码的实际编译结果，随后收到“编译成功”，记录如下。

## 用户报告的正式指标编译结果

2026-11-01，用户对“将当前chanlun_original.pine完整内容粘贴并添加到图表”的请求回复“编译成功”。按该请求对应的工作区版本记录：整文件SHA-256为7342e65877534f6ad35f9ed10362d195ba10dee3ee8c035c0f5540dc6fa94180，快照保存在tmp/chanlun/compiled/7342e65877534f6ad35f9ed10362d195ba10dee3ee8c035c0f5540dc6fa94180.pine。来源为用户实测报告。该记录仅覆盖正式指标编译；共享验证断言、视觉结果、回放、重载和真实多tick尚未执行。后续源码修改须记录为新版本并重新编译。任务8.1仍未全部完成。

## 新线段版待验

当前整文件SHA-256：9eed79edb1d091f0e05404064f2dee53162db21cb70c39054b6548416e0785a9。本版新增S及橙色折线，不能继承7342…基础版的编译通过。已生成tmp/chanlun/segment-validation.pine（9例S、244总前缀中对应的S前缀、去重／重载／深复制／成员极值／预算断言），请求用户回传PASS或首条错误，尚未收到。再次自动化尝试发现窗口最小化，恢复后Pine入口点击仍返回coordinate input geometry is unavailable，重绑捕获超时；没有载入或执行新脚本。

## 用户报告的S共享验证PASS

2026-11-01，用户针对当前tmp/chanlun/segment-validation.pine回复“S验证PASS”。该请求对应脚本整文件SHA-256为4717243233c74e8ed611dd9eb0a26ae081e08f4d9ba26462618f1337e28f38f4，共享CORE为f62894c49ed8ed5755c8ccae181a4d47025eb84489fef7e213c43376f37c72cf；快照保存在tmp/chanlun/compiled/segment-4717243233c74e8ed611dd9eb0a26ae081e08f4d9ba26462618f1337e28f38f4.pine。按用户实测报告记录9例S逐前缀、事件、重载、复制隔离、成员摘要及资源停止断言通过。此结果不扩展为全部K/F/P/特征样例、主入口绘图、行情多tick或回放通过。

## 用户报告的新线段版运行结果

2026-11-01，用户针对“当前正式入口重新添加，且可见蓝色笔和橙色S线段”的请求回复“新版运行正常”。对应整文件SHA-256为9eed79edb1d091f0e05404064f2dee53162db21cb70c39054b6548416e0785a9，快照tmp/chanlun/compiled/production-9eed79edb1d091f0e05404064f2dee53162db21cb70c39054b6548416e0785a9.pine。记录为用户报告的新正式入口编译／运行及蓝橙显示通过。没有据此推定指定feed、周期、UTC范围、回放、多tick、完整K/F/P断言或压力检查通过。

## S12新增回归与编译修复

新增S-FIRST-WAIT-INCLUSION、S-WAIT-DIRECTION-INSIDE及S-SPECIAL-INTERNAL-EXTREME。第65课笔破坏比较界从原同向转折序列计算，第71课内部第三笔不能由包含后的几何分型绕过原结束位置。旧f628…的S9 PASS及9eed…入口正常记录继续保留，不自动覆盖本修正。

用户22:10:44报告S12编译错误918:9：Unable to determine the object for the field assignment，并报告两处second内置变量遮蔽警告。错误源于新隔离探查的hypotheses.first().priceTicks += 1，尚未执行到断言；已改为先绑定ChanSegmentHypothesis局部引用后赋值，并重命名遮蔽变量。已增加生成器兼容性检查，34项本地测试通过；当前CORE fbd7e2ec4e04e388b954b918503001738b18f5860a3b2a2fb0a75d0b07efacd4，正式文件 3390e40e57d1e45223f3fb394b5811e205e3ff9e8949cb44d4506dac5c9c79d2，修正后S12实际结果仍待用户。

## S12超时反馈与精简入口（2026-11-02）

用户对修正后S12回传`Pine compilation was timed out. Attempts before blocking: 4`。对应请求脚本SHA-256为`9ee8337191d0a8473d016719ffe040da6a5b656d82d46621598aa139fbc58441`，快照路径及结果保存在`tmp/chanlun/pending-s12.json`。记录为用户报告编译超时，没有进入断言；不视为S12 PASS，也不把剩余尝试提示解释为已被封禁。

新增`tools/chanlun/build-segment-compact.mjs`：生产CORE保持fbd7…，独立预期保持原12例。完整精简脚本`tmp/chanlun/segment-compact/all-cases.pine`为82606字节、1143行，`chan_segment_step(`文本出现8次；原展开版为605525字节、6502行、844次。单例`smoke.pine`为58577字节、1035行、4次。数量含定义，不代表运行调用次数或编译耗时；尚无云端性能结论。

精简驱动每根已收盘图表K线推进一个样例前缀；单例10前缀需10根，全套110前缀及预算检查需111根。保留事件原引用，核对累计结构、成员极值、时刻、依赖、事件、重载、去重与深复制隔离；单例不包含全套资源检查。全套SHA-256为`df05061c99a963363239dfa074c56bf3b4b352778706c3dd81e6ecca9cacf83b`，单例为`6db429f8d0be7b548fdfdc20dee5105808e1a73a313da4423ee0ea4fed6b96c3`。同目录manifest记录全部12个单例、初测与全套的哈希和覆盖。

本轮41项本地工具检查通过，47例样例契约检查通过（46 reviewed、1 draft、282前缀）。这些不代替Pine执行；已请求用户先运行约59 KB的smoke新指标，平台结果待回传。完整首版进度仍为13/43，任务4.7及8.1不勾选。详见[超时记录与执行方式](compiler-timeout.md)。

2026-11-02，用户针对上述smoke请求回复“精简单例 PASS”。按请求文件哈希6db429…记录为当前fbd7…内核的S-FIRST-WAIT-INCLUSION十前缀、确认事件、历史引用、成员极值、重载、去重及深复制隔离断言通过。快照`tmp/chanlun/compiled/compact-smoke-6db429f8d0be7b548fdfdc20dee5105808e1a73a313da4423ee0ea4fed6b96c3.pine`，结构化结果`tmp/chanlun/compact-platform-results.json`。来源为用户报告，没有独立核验粘贴字节。已请求约83 KB全套；其他11例与资源停止尚不能据此通过，旧展开版超时根因仍未证实。

## S12后移假设错误确认：实际失败与修正通过

2026-11-02，用户运行df0506…精简全套报告`Error on bar 82: FAIL: S-WAIT-DIRECTION-INSIDE/prefix-12/confirmed-count`。该结果表明脚本已编译并进入断言。保留快照后，仅增强数量失败信息，单独运行同一例；用户回传`expected=0 actual=1 observed=1 [S-001/S-002/E-007 20->3 end=1701000540000 confirmed=1701000780000]`（bar 11）。诊断脚本SHA-256为8428ab1f…，快照和完整调用栈在结构化结果文件。

原0→10破坏笔的方向尚未解决，旧20→0假设仍有效；内核却独立验证后移20→3假设，并以内部3→9→5→10作为直接证明。只在单个假设上检查方向，不能防止后移假设绕过同一未确认后缀的依赖。修正在`ChanSegmentProof.firstBreakActive`记录原破坏上下文仍有效：处理其完整证明后，停止把其内部后移端点作为旧段的独立终结。先破起点使原假设失效则解除该约束；取得证明时先锁定原段，再处理子后缀。未给真实段起点加全段极值要求，第二序列规则未变。原12个人工预期未修改，失败例文件SHA-256仍为1c10c98f…，特殊段为bf1fa2a1…。

用户随后针对新全套回传“S12修正版 PASS”。请求脚本SHA-256为`924275a46a6f932bd8b2e51bcdcd9bfa4e9b43e2f3801c3d07a2fa5269d8cf3a`，CORE为`1c018aea887bb3172790ec51f2cc9c8a7e4eed6ce3447235f3b48deaf3a50200`；快照`tmp/chanlun/compiled/compact-S12-pass-924275a46a6f932bd8b2e51bcdcd9bfa4e9b43e2f3801c3d07a2fa5269d8cf3a.pine`。按用户报告记录12例／110前缀、资源停止、原反例、特殊段和第81课更正分支通过，未独立核验上传字节。当前精简全套83624字节、1156行、8个step文本位置；修正版正式文件SHA-256为`ea007bb34b207129cedbb266ac5e2b8c7a36f33a5fd5eb0df9da0cc38e23f2ed`。

本轮41项工具检查通过。任务4.7随新实际结果完成，总进度14/43。已请求正式入口同一修正版的图表复核；完整8.1、K/F/P与特征全套、实时多tick及固定行情回放不随S12通过而完成。旧S9、旧入口运行及原超时记录保留原版本范围。

2026-11-02，用户针对上述ea007bb3…正式入口请求回复“正式入口修正版正常”。按用户报告记录本版编译／运行及蓝笔橙段显示正常。通过快照`tmp/chanlun/compiled/production-pass-ea007bb34b207129cedbb266ac5e2b8c7a36f33a5fd5eb0df9da0cc38e23f2ed.pine`，源文件哈希复核一致；结构化结果记录同一CORE及反馈。没有据此补填六组行情、固定UTC起点、回放、多tick、K/F/P全套或递归验收。当前14/43。

## 独立区间L0：规则选择、N5与生产入口

2026-11-02，用户选择“各段保留自身实际区间（来源与确认时刻独立）”。复读仓库PDF第198–199页，N-001保留实际区间标准化的价格依据，E-008单列软件时间与邻接约定：分析时间沿用真实段边界，极值来源另存，后段不扩大已确认前段。N仅消费确认S，来源是其已锁定归属笔端点包络，不添加原始OHLC影线输入。研究映射灰色N0#，不代表L1走势或中枢。

新增N-INTERNAL-LOW、N-ORDINARY、N-OWN-RANGES、N-SECOND-BATCH、N-WAIT-NO-EVENT，合计59个笔前缀。人工预期先于N内核建立，实际调用生产S后将其确认事件交给生产N；检查19个映射字段、依赖、原对象不变、确认原引用、重复消费、三类不合格输入谓词、前缀重载、深复制及同批事件顺序。标准化状态有界，只留最后S、最后部件和瞬时事件；历史观测由验证驱动持有，不进入生产历史数组。

用户针对`tmp/chanlun/normalization-validation.pine`回复“N5 PASS”。请求脚本SHA-256为`a2a10affcb7ba697802af62a443ab0f730eab3b288a0b65b2a5bad5978e96a99`，CORE为`39aa90ef10d2ae877fea59a27d1d733ac4a74c9bc18427eaada3d8d29f6795d5`，76007字节。快照`tmp/chanlun/compiled/normalization-N5-pass-a2a10affcb7ba697802af62a443ab0f730eab3b288a0b65b2a5bad5978e96a99.pine`。

随后用户针对新生产入口回复“N入口正常”，对应整文件SHA-256为`363e1e50618a6770efa7540aef6b4fd65451cb1c5dc5865d448bfff83c368dd0`。记录编译／运行、蓝橙显示、L0计数等于确认段数、研究N0映射及提示通过；快照`tmp/chanlun/compiled/production-N-pass-363e1e50618a6770efa7540aef6b4fd65451cb1c5dc5865d448bfff83c368dd0.pine`。两项均为用户报告，未独立核验上传字节；结构化结果见`tmp/chanlun/normalization-platform-results.json`。

本轮49项本地工具检查通过，样例契约52例／341前缀。1.4及5.1完成，总进度16/43；N已解除规则门槛，R/Z仍待充分证据。完整8.1、六组行情、多tick与展示压力检查保持未完成。

基础18例68前缀已按输入接口拆为5个分片，复用既有逐前缀断言而非另写算法。`tmp/chanlun/baseline/manifest.json`绑定CORE、分片哈希和预期PASS文字；KF6已请求用户运行。其余P资格／生命周期／OHLC联动及特征局部样例尚无本轮平台通过结果，不因N5通过而补填。

## KF6通过及I1函数体拆分（2026-11-03续）

用户已回传“KF6 PASS”。对应CORE 39aa90ef…、脚本SHA-256为`06fb9684dd2ecd0d30915cfe0d3ddf2b772411b9d37a44ff179365ca50c319cb`，覆盖6例24前缀；快照与完整版本记录在`tmp/chanlun/baseline-platform-results.json`。据此完成4.1／4.2，进度18/43。P5／P3A／P3B未收到明确通过反馈，4.3保持未完成。

用户对I1报告`type ChanRaw The body of the chan_case_0 function is too long(CE10296)`。旧脚本SHA-256为`e310ce7c71de5b88c0a54c07853ed78b1718b65583d12b68c3ffcb05222b78cc`，编译未进入断言，保留失败快照。2026-11-03仅调整生成布局：12个OHLC前缀分别放入独立函数，按原顺序传递ChanState及历史事件数组；原断言内容、顺序与重载／去重／隔离检查完全保留。最长生成函数从105207字节降至20325字节，总文件由160550增至163388字节；这些只是源文件测量，不是平台限制阈值或编译成功证明。

新I1 SHA-256为`17e853fe4c0570ab0c33e414674f7cff31ebad8abd06597f1e72d45a997fa588`，CORE及生产文件保持不变，KF6文件哈希也保持原通过版本。50项本地工具检查通过，新增检查直接比较拆分前后全部断言序列。已请求用户只复测I1并补充其余P组结果；目前不记为I1通过。

后续用户对17e853…回传`Compiled code contains too many tokens: 102569. The limit is 100256`。该版本仍未运行断言，已保存失败快照于baseline-platform-results.json所指路径。2026-11-03进一步将重复展开的逐前缀重载改为单个共享函数：每次从空状态开始，循环仅处理索引0到prefix-1。12个前缀、原断言内容与顺序、重复提交和预览隔离全部保留；不修改生产CORE或人工预期。

当前I1脚本SHA-256为`80664f2e19990f9f3064239ed252fc2b43037cfb94b9b447b71a34e201413d38`，157136字节。源码中的chan_step文本位置由127降至50（含CORE定义），这不是动态调用次数或编译token测量。50项工具检查通过，新增验证共享循环边界、每前缀调用及完整断言序列一致。已请求仅复测此版I1；实际Pine编译与PASS仍待回传，进度保持18/43。

2026-11-03，用户针对80664f…共享重放修正版回复“I1 PASS”。按请求文件记录Pine编译及OHLC→F→P联动的12前缀、确认／候选端点、事件、独立重载、重复输入及隔离断言通过。快照`tmp/chanlun/compiled/baseline-I1-pass-80664f2e19990f9f3064239ed252fc2b43037cfb94b9b447b71a34e201413d38.pine`，哈希已复核；结构化结果见baseline-platform-results.json。此反馈表明该脚本已能完成编译，不提供确切的修正后编译token数。来源为用户实测报告，未独立核验上传字节，不扩展为实际行情多tick或回放通过。P5／P3A／P3B尚无明确结果，任务4.3及8.1继续未完成，仍18/43。

随后用户对P5／P3A／P3B状态回复“三个均已PASS”。按此前请求版本记录，脚本SHA-256分别为4858a5b50472ce2a37e0c0599b3333cfd2d2187a23a5cc22f7d68c2b6157d2b4、30815aaf576d48096e5b7c17b0da61f9fafc5d000200e85507ab807a4476d689、23065e8e32843b9f00ceb0a17c4bf03061df9a6fd858e4c6b5194742f8dccdd2；文件未因I1修正而改变。三个通过快照已保存，结构化结果见`tmp/chanlun/baseline-platform-results.json`。基础18例68前缀现全部有平台通过报告，4.3完成，总进度19/43。用户报告不等于独立核验上传字节；特征局部16例、R/Z及真实行情验收仍未随此完成。

## 首个L1中枢形成／延伸（待实际复测）

2026-11-03按C18-39完整三部件交集、C20-43同向Z波动统计及E-009调度实现首个L1中枢。中枢形成与延伸不依赖R完成证明；首次同向Z严格离开核心后，本层保留中枢和未消费输入，明确等待关系规则，不生成新中枢、完成走势或L2。来源预算超限原子停止。生产新增紫色L1中枢框、透明度控制、退化边界及状态提示；详细边界见center-engine.md。

独立L0假设输入共7例32前缀，包括双向延伸、不重叠滑动起始、退化、反向中间部件不混统计、离开等待及来源超限。初版脚本d3e9c6…收到用户22:06:31编译错误：1139:5 Invalid object name: input. Namespaces of built-ins cannot be used，并有low/high遮蔽警告，未进入断言。已把input改为inputComponent，局部low/high改为coreLow/coreHigh；不改人工预期或算法。失败快照及反馈见center-platform-results.json。

当前脚本`tmp/chanlun/center-validation.pine`，SHA-256为`6e05278ac9eaf6752b55dedb7b4d9178a8cdb57f26477a6ab1416c8b1c3221f5`，CORE为`5d12a261aa8cc9900559fb5d1226c8ae839807bf2dce5fd65e7438de3084b186`。正式文件SHA-256为`26704f187ea5de4b780a4f4cf87230c06f2c86b4c4de9d5ee62a437211653781`。已请求用户运行修正版Z7，预期PASS: 7 Z cases, 32 prefixes；没有把生成器检查记为Pine通过。任务5.2及新生产图表复核仍待该结果，保持19/43；旧版本通过记录仍绑定旧CORE。

随后用户对6e05278a…修正版回传“Z7 PASS”。按用户报告记录7例32前缀Pine编译／断言通过，含原状态与输入不变、确认事件原引用、重载、去重、隔离和停止检查。快照`tmp/chanlun/compiled/center-Z7-pass-6e05278ac9eaf6752b55dedb7b4d9178a8cdb57f26477a6ab1416c8b1c3221f5.pine`，哈希已绑定；结构化结果见center-platform-results.json。未独立核验上传字节。5.2完成，总进度20/43；已请求新正式入口紫色L1框与状态复核，不扩展为R完成、新生／扩展、完整行情或渲染验收通过。

2026-11-03用户回传状态面板裁图并反馈“看不清楚”。图中可辨认确认段54、L0 54、L1中枢1，但状态文字在暗背景上对比不足。此图只覆盖面板，未展示紫色框，不据此完成8.6或正式入口全面验收。已修正状态表：显式浅色文字、实色深底、边框、分行计数，面板字号至少14。主文件SHA-256为a5e64f9db84cd9f6116ec86913635f20d49c1ec20ab473de6d698f26abf01f42；CORE仍为5d12a261…，静态复核15个状态单元均显式指定前景及背景，计算内核未改。新面板实际编译／显示待用户加载确认，进度保持20/43。

随后用户反馈看不到中枢。代码仅处理首个历史中枢，框按其实际起止时间绘制，不能把面板数量1解释为当前视窗必有框。已增加UTC起止日期、价格上下界、显示关闭提示及“当前仅首个历史中枢”说明，默认紫色加亮、边框加粗。最新整文件SHA-256为33b263ae28df57d9c767b320740b1937f6f800ceee11b8096d4d9c169ee38710；CORE仍为5d12a261…，两项绘图生成器检查通过。没有把历史中枢强行延长到当前K线。

用户其后针对原正式入口复核问题回复“Z入口正常”。记录为首个L1中枢入口的编译／运行及显示正常报告。原请求上下文对应26704f18…文件，但反馈等待期间经历a5e64f9d…、33b263ae…两次显示修改，无法独立确定实际粘贴的整文件版本；因此只绑定共同的5d12a261…内核与功能范围，不把最新显示版本哈希冒充已实测版本。当前工作区快照及结果见center-platform-results.json。5.2已由Z7完成，进度仍20/43；后续中枢新生／扩展、R完成、完整行情和显示矩阵均未随此完成。

## 连续中枢V2：离开归属与关系证据（2026-11-04）

复核仓库PDF第42–44页，以Z-003记录同向分离与波动包络重叠，以E-010单列离开归属暂存、新中枢种子及关闭证明的工程口径。连接段不提前混入旧GG/DD；形成第三部件仍保留必要来源。关系标签是可变化的当前证据，不作为R完成或L2完成输入。旧Z7 PASS和“Z入口正常”保留原版本范围，不能外推本轮。原V1样例保存在tmp/chanlun/compiled/center-Z7-fixtures-v1.json。

生产同核V2增加连续编号、离开／回试证明、形成与关闭事件快照、最近15个关闭记录以及最近前中枢的独立计算引用。正式入口绘制近期紫色中枢、累计形成数、最近位置及关系证据。默认每中枢64来源，超限整输入回滚并保留待定归属，不自动重启。大量中枢裁剪、指定行情、实时及压力检查仍待执行。

独立预期为13组91前缀，新增双向延续、返回合并、范围扩展、相等包络及关系变化；延续组推进到第三中枢，检查两次关闭及历史顺序。生成器只读取人工预期，调用原文生产CORE，检查形成／关闭事件原引用不变、来源、确认时刻、前缀重载、重复输入、深复制及原子停止。补第三中枢时发现一处合成输入方向未交替，已修正该新增输入并重新通过格式检查，未根据生产输出改写答案。

本轮55项Node工具检查通过，OpenSpec严格校验通过。这些不是Pine编译或断言结果。新验证脚本SHA-256为83838b7515261cdd946095ffc6e5a730deb8a8dacc1b2fa7c7df13d10656e1a6，CORE为d7bb37cc9ef8bd418aeab59ddf990a5c992b5ea7d11a4c2b3448922b175b165e，113760字节；预期PASS: 13 Z cases, 91 prefixes，需91根已收盘K线。已请求用户运行，实际结果待回传；快照tmp/chanlun/compiled/center-Z13-pending-83838b7515261cdd946095ffc6e5a730deb8a8dacc1b2fa7c7df13d10656e1a6.pine。正式文件SHA-256为12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365，快照tmp/chanlun/compiled/production-center-continuation-pending-12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365.pine，尚待共享验证后进行入口复核。结构化结果见tmp/chanlun/center-platform-results.json。任务5.3及8.1保持未完成，总进度20/43。

## Z13加载器编译失败与拆分（2026-11-04）

用户对83838b7515261cdd946095ffc6e5a730deb8a8dacc1b2fa7c7df13d10656e1a6版本回传The if statement is too long(CE10205)，随后明确行号1295。失败快照已保留，结构化结果记录为编译失败，未执行断言。该行是chan_zv_case内的首个if，其后13组分支直接展开全部输入和预期，不是行情内核分支。TradingView官方错误说明建议将过大的局部块拆为函数或较小条件块：https://www.tradingview.com/pine-script-docs/v5/error-messages/#the-if-statement-is-too-long 。该页为历史版本说明；新文档错误总览未单列CE10205。

本次只改生成布局：13组构造数据各自放入chan_zv_case_0到chan_zv_case_12函数；条件分发只调用函数。生产整文件仍为12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365，CORE和独立预期哈希均不变。所有规范化数据赋值行与失败版本完全相同；完整断言区哈希亦相同。新增布局回归在旧生成器下失败（0个独立加载函数，预期13），拆分后通过。它能防止再次把数据内联回大分支，但不是本地复现或证明Pine编译限制已经解除。

56项本地工具检查通过。新脚本115014字节，SHA-256为d6e113c784124e1fd380c0b8c587d12adb68d04a6d47fb8034f2d99a2bc07443；快照及待验记录见tmp/chanlun/center-platform-results.json。仍为13组91前缀，预期PASS: 13 Z cases, 91 prefixes；需用户实际Pine复测，正式入口不因加载器改动重复编译。任务5.3及8.1尚未完成，进度20/43。

## 用户报告Z13全套PASS（2026-11-04）

用户针对拆分加载器后的d6e113c7…请求回传“PASS: 13 Z cases, 91 prefixes”。按请求文件记录为Pine编译及13组91前缀断言通过，覆盖连续中枢及第三中枢、离开／回试归属、上下延续、相等包络、波动重叠、关系证据变化、形成／关闭事件原引用、历史顺序、重载、去重、深复制和预算停止。未独立核验上传字节。

脚本SHA-256为d6e113c784124e1fd380c0b8c587d12adb68d04a6d47fb8034f2d99a2bc07443，CORE为d7bb37cc9ef8bd418aeab59ddf990a5c992b5ea7d11a4c2b3448922b175b165e，独立预期哈希a4cbcf1b539a9b6e6570ef36a6b009c6c37fa88d235154b63dc2033df18ba68f；通过快照tmp/chanlun/compiled/center-Z13-pass-d6e113c784124e1fd380c0b8c587d12adb68d04a6d47fb8034f2d99a2bc07443.pine。旧Z7通过及原CE10205失败记录均保留原版本。结构化记录见tmp/chanlun/center-platform-results.json。

任务5.3完成，进度21/43。正式入口整文件保持12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365，与本次通过脚本内核一致；已转入入口编译／运行和紫色连续中枢显示复核。该通过不替代正式入口渲染、指定feed行情、固定起点回放、真实多tick、资源压力、R完成或L2／L3验收，8.1保持未全部完成。

## 用户报告连续中枢正式入口正常（2026-11-04）

用户针对最新正式入口复核请求回复“连续中枢入口正常”。按请求版本记录正式指标编译／运行、蓝笔橙段、L0计数与确认段对应、紫色连续中枢及面板数量显示正常。请求文件SHA-256为12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365，CORE为d7bb37cc9ef8bd418aeab59ddf990a5c992b5ea7d11a4c2b3448922b175b165e；通过快照tmp/chanlun/compiled/production-center-continuation-pass-12047ea30da3a3ddb8fe73ec47ca407a2937a81bea9520ace05b32ab97200365.pine。文件哈希与请求版本一致，结果来源为用户报告，未独立核验实际上传字节或行情细节。结构化结果见tmp/chanlun/center-platform-results.json，当前中枢验证与入口待验项均已清空。

Z13共享内核及连续中枢入口均已有通过报告，进度保持21/43（5.3已完成）。指定feed六组合、固定起点回放／重载、真实多tick、渲染矩阵与资源压力仍未完成。中枢关系变化不表示R走势完成；5.4最终归属锁定及5.5升层仍按B-R-01继续补充分证据，不用中枢离开或新生替代完成证明。

## 共享收盘调度与T4待验（2026-11-05）

已完成C43／C44／C88独立原文补查，结论及前提缺口见r-completion-source-audit.md；保留同级别实际背驰成立、新走势独立确立两条肯定研究路径，未实现缺少可执行守卫的R完成。来源索引新增C43-108、C44-108、C88-223。用户已选择的A确认契约不变，未新增审批门槛。

任务6.1推进：正式入口改用共享chan_runtime_update控制收盘提交和未收盘隔离；S批量事件按序交付N及中枢，绘图消费本次frame事件。新增线段预览函数先消费当前tick封口笔，再消费未封口分型假设笔，避免只喂最后一笔跳过序号，并保留两步预览事件。该潜在路径尚无真实行情复现，T4专门用锁定笔接口构造。预览不提交N或中枢。旧K/F/P/S/N/Z函数体与已通过12047ea3…版本逐字比较一致（忽略换行和头部说明）；新增调度和预览函数仍需独立平台验收。

T4复用I1、N-OWN-RANGES、N-SECOND-BATCH独立预期，只适配生产命名空间；12个OHLC前缀、16个特殊段锁定笔前缀、9个批量前缀和1个双笔预览，共4组38前缀。检查合成tick隔离、收盘唯一提交、重复收盘、S→N→中枢、事件批次顺序、重载和深复制。它不是38组行情，也不是实际未收盘多tick验收。

59项Node工具检查通过，OpenSpec严格校验通过。旧静态调用位置计数因两个新共享函数由8／4增至10／6，smoke源码体积守卫随共享核心增加由80KB调整至90KB；没有把这些数值当Pine编译限制。正式源码中的runtime局部对象名改为engine，避免内置命名空间冲突。

当前正式文件SHA-256为cfb3c09c3295549ba64dfd85ec20a6c1fcebd6698350dd1784c014c72297a49d，CORE为ef79fb56e484026184c0dc813ac689e4a2d7003f2337682cf7ed0cab3d19e131；待验T4脚本SHA-256为c9dcd516c9a056cc9333097fa620a536f66d3e72c117e4913c3fffcb6ddd6607，87479字节。快照及全部三组原预期哈希见tmp/chanlun/runtime-platform-results.json。实际Pine结果待用户，预期PASS: T4, 38 prefixes，需38根已收盘图表K线。先T4后正式入口，不要求重跑旧Z13。进度21/43，6.1及8.3保持未完成。

## 用户报告T4 PASS（2026-11-05）

用户针对c9dcd516c9a056cc9333097fa620a536f66d3e72c117e4913c3fffcb6ddd6607版本回复“T4 PASS”。按请求文件记录4组38前缀的合成tick隔离、收盘唯一提交及重复收盘、S→N→中枢批次顺序、双笔预览、重载与深复制断言通过。CORE为ef79fb56e484026184c0dc813ac689e4a2d7003f2337682cf7ed0cab3d19e131；通过快照tmp/chanlun/compiled/runtime-T4-pass-c9dcd516c9a056cc9333097fa620a536f66d3e72c117e4913c3fffcb6ddd6607.pine。结果为用户报告，未独立核验实际粘贴字节。

任务6.1完成，总进度22/43；真实行情未收盘多tick的8.3、固定feed回放、资源压力及完整显示验收仍未完成。正式入口整文件保持cfb3c09c3295549ba64dfd85ec20a6c1fcebd6698350dd1784c014c72297a49d，与T4使用同一调度，编译／运行和显示待复核。旧Z13及旧正式入口通过范围不被覆盖。结构化记录见tmp/chanlun/runtime-platform-results.json。

## 用户报告调度正式入口正常（2026-11-05）

用户针对最新共享调度正式入口回复“调度入口正常”。按请求版本记录指标编译／运行、蓝笔橙段、紫色中枢、末尾虚线预览及L0对应确认段计数正常。整文件SHA-256为cfb3c09c3295549ba64dfd85ec20a6c1fcebd6698350dd1784c014c72297a49d，CORE为ef79fb56e484026184c0dc813ac689e4a2d7003f2337682cf7ed0cab3d19e131；通过快照tmp/chanlun/compiled/production-runtime-pass-cfb3c09c3295549ba64dfd85ec20a6c1fcebd6698350dd1784c014c72297a49d.pine。请求版本哈希已核对，结果来源为用户报告，实际上传字节及行情细节未独立核验。结构化记录见tmp/chanlun/runtime-platform-results.json，当前T4与调度入口待验项均已清空。

进度保持22/43，6.1已由共享验证完成。真实未收盘多tick、固定feed窗口回放／重载、显示矩阵和资源压力仍分别未验收；不因入口正常补填8.2–8.6。R最终归属及升层仍按既有证据门槛处理。

## 加载锚点及固定样本上限W8待验（2026-11-05）

任务6.2推进：共享ChanWindow在加载时固定近期起始索引；后续K线继续同一上下文，近期初始数量不作为持续运行总上限。固定模式按K线开盘时间对齐，分别保存请求／实际接收／有效种子起点。未收盘及重复收盘不增加窗口计数，最后一个名额仍送入内核；达到上限与后续收盘输入已被拒绝分开提示。截断不重设结构，也不产生R完成事件。

独立窗口预期为7组32前缀，另用I1原有12根OHLC组合生产窗口门控与调度，共8组44前缀。逐前缀检查门控、计数、起止时间、固定锚点、预览隔离、缺失历史、截断以及只用已见输入的重载。配置采用小样本仅为单元接口验证，不改UI最小值。此前T4版全部CORE函数体与本版新增窗口函数之前的内容逐字一致（规范化换行），旧通过快照保留原版本范围。

62项本地工具检查及OpenSpec严格校验通过；曾有一项新测试因CRLF字面匹配失败，已改为兼容Windows换行，最终全部通过。正式文件SHA-256为e026d2f1964fc1847d2442556ade47f41bcd4e664cf7dcf5f3193505c265425c，CORE为b3f957e12cf98db1567e55b0384239d574518fc0b0b040b90628da55dd99f460；待验W8脚本SHA-256为a567e8c3c2e8b4a7a43042a80c7473e036dd144ea21e37a1db9fd33d91fad9f4，83582字节。预期PASS: W8, 44 prefixes，需44根已收盘图表K线。快照及独立预期哈希见tmp/chanlun/window-platform-results.json。实际Pine结果与新正式入口仍待验收，6.2及固定feed回放未勾选，进度22/43。

## 用户报告W8 PASS（2026-11-05）

用户针对a567e8c3c2e8b4a7a43042a80c7473e036dd144ea21e37a1db9fd33d91fad9f4请求回复“W8 PASS”。记录8组44前缀Pine编译／断言通过，含固定加载锚点、自动模式持续推进、固定起点对齐、缺失／未来起点、开盘与重复收盘不计数、样本上限及内核停止、逐前缀重载。CORE为b3f957e12cf98db1567e55b0384239d574518fc0b0b040b90628da55dd99f460，独立预期哈希530dde27be1161f1d166de6af3b6b7bbd317a91ccd79b9461e03907c8e98d465；通过快照tmp/chanlun/compiled/window-W8-pass-a567e8c3c2e8b4a7a43042a80c7473e036dd144ea21e37a1db9fd33d91fad9f4.pine。结果来自用户报告，实际粘贴字节未独立核验。

6.2完成，进度23/43。正式文件保持e026d2f1964fc1847d2442556ade47f41bcd4e664cf7dcf5f3193505c265425c，新增窗口及面板的正式入口复核待执行；固定feed六组合回放／重载、真实多tick及资源压力仍未完成。结构化记录见tmp/chanlun/window-platform-results.json。

## 增量保留与回收G3待验（2026-11-05）

用户上次对固定起点100根操作询问含义，随后回复“继续”，尚未回传窗口入口实测结果。仅将其视为继续推进授权，窗口入口仍待验，不标为通过。

本轮不修改生产源码，新增任务6.3保留量审查及共享CORE验证。G3含200个单向OHLC前缀、复用N-OWN-RANGES的16个锁定笔前缀、20轮六部件L0序列及后续两部件，共3组338前缀。独立末状态为200个累计处理元素只保留4个、3段确认后回收已归属笔、20个关闭中枢只保留#6～#20但继续形成#21。外部观测持有的关闭对象在裁剪前后不得变化；分别核对累计计数、依赖边界及回收后重载。S组两次确认之间保留量上限为9笔，依据独立样例成员跨度人工核对，不将其误设成6。

65项本地工具检查及OpenSpec严格校验通过。生产仍为e026d2f1964fc1847d2442556ade47f41bcd4e664cf7dcf5f3193505c265425c，CORE为b3f957e12cf98db1567e55b0384239d574518fc0b0b040b90628da55dd99f460；待验G3脚本SHA-256为afc54d1220d77193ffbb2f841e79b92facd62acdd66c5fc5dfb45cd02f264f31，82675字节，独立保留预期与S原样例哈希见tmp/chanlun/retention-platform-results.json。预期PASS: G3, 338 prefixes，需338根已收盘图表K线。它不是同一行情端到端338根，不代替实际性能／绘图压力测试。任务6.3待实际Pine，进度23/43；W8通过与窗口入口待验分别保留。

## 用户报告G3 PASS（2026-11-05）

用户针对afc54d1220d77193ffbb2f841e79b92facd62acdd66c5fc5dfb45cd02f264f31请求回复“G3 PASS”。按请求文件记录3组338前缀编译／断言通过：200根单向OHLC累计数与4元素尾部、16笔特殊段的必要依赖后缀回收、20个中枢关闭历史裁剪及第21个中枢继续形成，并含关闭对象原引用稳定和回收后重载检查。CORE为b3f957e12cf98db1567e55b0384239d574518fc0b0b040b90628da55dd99f460，通过快照tmp/chanlun/compiled/retention-G3-pass-afc54d1220d77193ffbb2f841e79b92facd62acdd66c5fc5dfb45cd02f264f31.pine；两组独立预期哈希与完整结果见tmp/chanlun/retention-platform-results.json。用户报告未独立核验实际粘贴字节。

6.3完成，总进度24/43。本轮生产保持e026d2f1964fc1847d2442556ade47f41bcd4e664cf7dcf5f3193505c265425c，不需因G3再次粘贴正式指标。窗口入口的100根截断人工复核仍待结果，未将后续“继续”解释成通过。真实行情feed回放、多tick及默认窗口／绘图压力仍分别未完成；未实现R／L2／L3不在G3验收范围。

## 资源停止组合与状态分类B5待验（2026-11-05）

任务6.5推进已实现层的输入与资源状态：新增共享chan_context_allows、chan_status_code和chan_status_text；面板不再另写一套状态优先级。S依赖／工作预算、Z来源预算、样本上限／截断、历史不足、等待起点、初始化与候选证明分别提示。资源状态优先于普通等待，历史不足另在范围行保留说明。R规则待核对单独显示，上层递归／层数上限尚未实现，6.5不整体勾选。

S→N→Z的正式交付提为chan_runtime_component共享接口，runtime_stroke仍保留本次事件顺序与frame返回状态。B5覆盖S依赖预算、S工作预算、Z来源预算下N继续、K/F/P上游继续、第一未消费输入保持、合法未来输入不重启、unsupported门控与状态优先级。S例复用已有独立笔；Z例先使用N-OWN-RANGES三段已确认S摘要，再声明15→5、5→20两个连接S作为接口输入，不声称从OHLC识别它们。

68项Node工具检查及OpenSpec严格校验通过；清理两条未使用的旧面板状态表达式后，又复跑预算与调度6项检查通过。新生产整文件SHA-256为100ad52e4027b002d7dd526735415bf705fc14fa3605e7ff00dd633dc2482913，CORE为f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f；B5脚本SHA-256为e9172b134febb9e3d1ba4215c0f195246c062e4f3e165913dd0486e98545704b，86366字节，需5根已收盘历史K线，预期PASS: B5, 5 cases。待验快照和三个原样例哈希见tmp/chanlun/budget-platform-results.json。

实际Pine结果与新正式入口均待复核。旧S12／Z13／T4／W8／G3通过记录保留原版本。窗口入口100根人工截断复核仍待结果，不把“继续”或其他脚本PASS解释为其通过。进度保持24/43；实际非普通图表、真实多tick、默认窗口压力、R完成和上层层数上限另行验收。

## 用户报告B5 PASS（2026-11-05）

用户针对e9172b134febb9e3d1ba4215c0f195246c062e4f3e165913dd0486e98545704b请求回复“B5 PASS”。按请求版本记录5例Pine编译／断言通过，覆盖S依赖与工作预算的原子停止、S受限后K/F/P继续、Z受限后N继续、首条未消费输入保持、未来合法输入不重启、unsupported门控及状态分类优先级。CORE为f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f，通过快照tmp/chanlun/compiled/budget-B5-pass-e9172b134febb9e3d1ba4215c0f195246c062e4f3e165913dd0486e98545704b.pine，三个原样例哈希与完整结果见tmp/chanlun/budget-platform-results.json。用户报告未独立核验实际上传字节。

正式文件保持100ad52e4027b002d7dd526735415bf705fc14fa3605e7ff00dd633dc2482913，运行／显示与共享状态提示待入口复核。6.5已实现层的资源停止部分取得平台通过，但层数上限仍依赖尚未实现的上层递归，任务6.5保持未完成，总进度24/43。窗口入口100根截断、真实非普通图表、行情回放／多tick、默认窗口及绘图压力仍分别待验收。

## 用户报告资源状态正式入口正常（2026-11-05）

用户对最新默认近期模式正式入口回复“资源状态入口正常”。按请求版本记录编译／运行、蓝笔橙段紫色中枢、末尾虚线、L0对应确认段计数及状态文字正常。整文件SHA-256为100ad52e4027b002d7dd526735415bf705fc14fa3605e7ff00dd633dc2482913，CORE为f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f；通过快照tmp/chanlun/compiled/production-budget-pass-100ad52e4027b002d7dd526735415bf705fc14fa3605e7ff00dd633dc2482913.pine。来源为用户报告，实际上传字节及行情细节未独立核验。结构化结果见tmp/chanlun/budget-platform-results.json，B5及其默认模式入口待验项均已清空。

固定起点100根截断人工复核仍待结果，不能从默认模式正常推定其通过；window-platform-results.json的入口待验记录保留。6.5上层层数上限、真实非普通图表、固定feed回放、多tick及资源／绘图压力仍未完成，进度保持24/43。

## 用户明确确认固定起点100根截断（2026-11-05）

用户明确回复“固定起点100根的截断已经验证了”。据此将固定起点、样本上限100及截断行为记录为用户实测通过，清除window-platform-results.json对应入口待验。此报告不同于此前仅询问操作含义或“继续”，旧等待记录保留历史时序，本条为最新结论。

原请求上下文为e026d2f1…窗口版，当前工作区为100ad52e4027b002d7dd526735415bf705fc14fa3605e7ff00dd633dc2482913；用户未说明实际粘贴的整文件版本。两版规范化ChanWindow策略代码逐字一致，策略块SHA-256为5cc636c520324fbf108171ada093e029d665eb4f6b33ba34a3a6103ec5233cd8。因此本次绑定窗口功能范围，不将当前整文件哈希冒充新一次独立编译结果；默认近期模式的正式入口通过另有100ad52e…记录。feed、UTC窗口、截图与精确上传字节未独立核验，不能外推六组合回放、多tick或压力验收。

本轮未改生产代码，进度保持24/43；6.2已完成，现补齐其人工截断复核。

## 显示控制D4待验与使用说明更新（2026-11-05）

新增笔／段确认编号间隔（默认1）、L1中枢编号开关和1～5边框线宽。编号筛选不删折线，候选保留提示；关闭已有编号会从注册表移除旧标签。计算CORE与已通过B5的f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f完全一致，改动仅在RENDERER和参数接入。旧生产通过结果不自动覆盖新显示版本。

D4提取同一CORE及RENDERER，分函数检查全局／分类配额、box退化为line及隐藏编号、笔／段编号间隔、候选回收、已有编号删除、真实K/F模型绘制隔离；图例明确标为合成展示，不是实际行情识别。至少21根历史K线用于可见图例，断言预期PASS: D4, 4 cases；编号、线宽、透明度和字号视觉效果还须人工查看。原展开render-validation仍保留对照，不把其未执行的R／高层合成图例视为已实现算法。

71项Node工具检查和OpenSpec严格校验通过。正式文件SHA-256为7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955，RENDERER为7d62aeb7c9f5a55e932c7184154d266581eb8f0db787b580f5447d508c9aa0ed；D4脚本SHA-256为15a2eee13eb731e5f661fc5bd9a79aea7a77e6d04ef3e9f5367f5118b96af046，102687字节。快照与待验记录见tmp/chanlun/display-controls-platform-results.json。实际Pine及新入口显示仍待回传。

新增user-guide.md，完成安装看盘、编号／候选／确认、研究信息、分析起点与复现、层级与公开竞品观察边界、后续信号／策略阶段说明；同步清理展示文档的旧模块状态。7.3文档任务完成，进度25/43；7.1／7.2／7.4其余功能和8.6截图矩阵仍未据此完成，R及上层递归门槛不变。

## D4截图反馈、PASS及合成图例排版修正（2026-11-05）

用户先提供D4图并问“显示的是不是不对”。图中右上明确PASS: D4, 4 cases，合成蓝橙线脱离行情K线、标签重叠、两个中枢使用同一#1编号。截图保存为tmp/chanlun/compiled/display-D4-user-overlap.png，哈希及观察范围见display-controls-platform-results.json。合成位置不是市场识别失败，但图例叠加和重复编号容易误导，不能据PASS忽略视觉问题。

随后用户对原15a2eee1…请求回传“D4 PASS”。按原请求版本记录4个绘图断言及控件用户通过报告，快照tmp/chanlun/compiled/display-D4-pass-15a2eee13eb731e5f661fc5bd9a79aea7a77e6d04ef3e9f5367f5118b96af046.pine；CORE f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f、RENDERER 7d62aeb7c9f5a55e932c7184154d266581eb8f0db787b580f5447d508c9aa0ed。未独立核验上传字节与参数。

仅修整验证图例：overlay=false，采用固定展示单位，将P与中枢标签错开，退化中枢编号改为#2；明确独立窗格数值没有行情价格含义。新脚本c32a73f6266d138059309117e932ba89272568710a909f226d7e07568da6be88仅图例布局改变，4个断言／辅助函数区逐字一致，生产源码仍7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955，未因此改动。5项展示生成与共享绘图区本地检查通过，新排版尚未平台复测，单列unverifiedFixtureVariants，不继承旧版实测哈希。无需重跑旧D4断言来复核生产控件；正式入口控件与完整8.6图像矩阵仍待检查。进度25/43，7.4未整体完成。

## 用户报告显示控件正式入口正常（2026-11-05）

用户针对移除D4合成指标后、更新正式入口并检查编号间隔／中枢编号／边框线宽的请求回复“显示控件入口正常”。按请求版本记录正式指标编译／运行、蓝笔橙段紫色中枢与面板、新增显示控件正常。整文件SHA-256为7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955，CORE为f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f，RENDERER为7d62aeb7c9f5a55e932c7184154d266581eb8f0db787b580f5447d508c9aa0ed；通过快照tmp/chanlun/compiled/production-display-pass-7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955.pine。来源为用户报告，实际粘贴字节、参数和行情细节未独立核验。完整记录见tmp/chanlun/display-controls-platform-results.json，正式入口待验已清空。

D4的原4组断言及正式控件已有通过报告；独立窗格合成图例的新排版仍按unverifiedFixtureVariants单独记录，不冒充已复测。普通／研究图形截图矩阵、全层走势显示和真实行情验收仍未完成，7.1／7.2／7.4及8.6不因本条整体勾选。进度保持25/43，本轮生产代码未改。

## 六组行情基准采集工具与固定计划（2026-11-06）

任务2.4推进，已检查现有缓存包含外部源，未将其充当TradingView同源OHLC。六组目标为BINANCE:BTCUSDT／ETHUSDT各60、240、D；每组1008根，统一结束于2026-11-01 00:00 UTC（不包含）。UTC起点分别为2026-09-20、2026-05-17、2024-01-28。机读计划哈希92c238c4ad55102f8ed42ad69901ac877e511735da521fd5aba2a2bcc80cbb33，当前仍是计划，没有实际数据。

新增market-capture.pine输出feed代码、周期、tick、普通K线、收盘标记及close-time元数据，plot仅在数据窗口显示，不生成结构；辅助SHA-256为13e90a194d0946014327309ae871e14c5071a160c57de5250b0120b6109a5f14。官方说明及操作步骤见market-baselines.md。用户已确认“能看到导出图表数据”，尚未回传辅助编译或导出文件，执行状态not compiled in Pine。

新增CSV导入器保留原CSV、精确tick OHLC与回执，检查完整窗口、feed、周期、时钟、闭合状态、tick一致性和价格网格，拒绝重复／缺口／无时区时间／非法OHLC；旧基准不同不覆盖，损坏文件不默认为通过。新增7项Node检查全部通过，测试临时数据不计入六组真实基准。生产源码7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955未变，无需重新粘贴正式指标。

状态表tmp/chanlun/market-capture-status.json的六组全部not collected。计划参数与实际图表参数分开，辅助及工作区哈希不证明用户实际载入版本。2.4和8.2～8.4保持未完成，总进度25/43。接下来先采BTC一小时一组，核对真实导出格式后再采其余五组。

## 用户报告F16 PASS（2026-11-06）

用户针对135148字节的特征序列精简全套请求回复“F16 PASS”。按请求版本记录16例101前缀编译／断言通过：方向选择、双向包含及相等来源、第一／第二序列分界、缺口／触边、三笔起始资格、第81课局部更正关系、等待定向、元素／来源预算停止，以及逐前缀重载、重复输入和深复制隔离。

脚本SHA-256为4518922b191889a0bfe2295f9653511fb645680550557e0458109d1f50033930，CORE为f66e1055bf34300751ca977114e5ea6f0819d2b29594d0a80b87348ed7ef8e1f。通过快照为tmp/chanlun/compiled/feature-F16-pass-4518922b191889a0bfe2295f9653511fb645680550557e0458109d1f50033930.pine；16个独立样例哈希、原请求快照和结果见tmp/chanlun/feature-platform-results.json，其pending已清空。结果来自用户报告，实际上传字节未独立核验。

正式指标保持7727651b86df1f1e57ee6b6f378c6faa7fa255e9695addfc947fc67975f68955，没有因记录结果修改生产代码，无需重编译。F16不等于真实行情、实际多tick或完整递归通过；8.1及完整8.5仍未完成，进度25/43。检查约定导入目录及默认下载目录，尚未发现BTC／ETH CSV；同源行情下一步仍先采BTC一小时。

## BTC一小时TradingView基准已冻结（2026-11-06）

用户回复“BTC1h已导出”，在约定导入目录找到304023字节的BTCUSDT-60.csv。执行`node tools/chanlun/import-market-csv.mjs BTCUSDT-60 'D:\Workspace\crypto\tmp\chanlun\market-import\BTCUSDT-60.csv'`成功，独立回读检查原CSV字节一致及冻结数据哈希一致。目标UTC窗口2026-09-20 00:00至2026-11-01 00:00（右端不含）恰好1008根连续、普通、已收盘的BINANCE:BTCUSDT 60分钟K线，tick 0.01；实际导出可用开盘范围2026-09-02 05:00至2026-11-06 15:00 UTC。时区明确的CSV转换为UTC；额外指标列不参与基准，窗口外未收盘末根未纳入。

原CSV SHA-256为91d0a8d75324d625c692953993d0bd8d2697109f4b9bb784817b661e9f39dc91，整数tick数据SHA-256为518cb958675ebe1dea5c34b9a18a8d808dbb9e029fad126d83c37945955d9bb9。原文、数据及回执在tests/fixtures/chanlun/market/baselines/BTCUSDT-60/，状态表已更新为1/6。元数据列成功导出可观察；回执的工作区辅助／生产哈希属于计划重放版本，不冒充独立核验的实际上传版本或图表参数。

2.4仍缺其余五组及参数核验，实际图表加载／回放／重载、多tick和压力检查也未完成。8.2～8.4不因冻结OHLC通过，总进度25/43；生产源码未改，无需重跑F16或正式指标。

## 六组TradingView OHLC全部冻结（2026-11-06）

用户回复“五组已导出，但是名字不和你给的一样”。在约定目录找到原生BINANCE文件名的五组文件，按audit_feed_code和audit_timeframe_seconds识别，不依赖文件名。BTC一小时原生名与已冻结文件相同，不重复计数。新增BTC240、ETH60、ETH240先通过；两组日线因时间字段为YYYY-MM-DD被旧工具拒绝，未把初次失败记作通过，也未要求用户改写原CSV。

导入器现仅对D／86400秒计划允许日线日期标签：UTC开盘由audit_close_time_ms减86400000还原，须为安全整数、UTC整日对齐，并与日期标签一致。通用时间解析及日内输入仍拒绝裸日期／无时区本地时间。新增2项独立输入测试及原7项检查均通过，包含显式UTC与日期形式得到相同冻结数据、错误周期／标签／收盘时钟拒绝；随后两份实际日线成功导入。BTC日线1231行、ETH日线1403行的日期解释已写入回执，目标窗口均只取1008根。

最终六组各1008根、共6048根，tick均0.01；feed、周期、普通、收盘、价格网格、OHLC合法性、时序及固定窗口连续性通过。每组source.csv与实际导入源逐字节哈希一致，bars.json与receipt.json的canonicalSha256一致，原文件保持不动。全清单及实际可用范围在tmp/chanlun/market-baseline-manifest.json；源文件到基准ID映射和成功结果在tmp/chanlun/market-import-results.json，market-capture-status.json已更新为6/6、剩余0。

冻结数据SHA-256：BTC60 518cb958675ebe1dea5c34b9a18a8d808dbb9e029fad126d83c37945955d9bb9；BTC240 0043065dabfe11e30058824ffb5d138f1fbb9d540d4c41723dd692bc3b21d44c；BTC-D d312d5d8094e995ffeb9a70521d33fdfd8da0699769225c38a1bef00b3453d0b；ETH60 8b830702186fe2f39abb6b36bb4c94082a6060721737c01a179012cbfe153604；ETH240 2c1e7895245eb2753ede9f57ff8dd978cd087f79fd456c9ba0e35f0c34897f2d；ETH-D ab930d2b13bc35716fdf45e80b666b553b725392416a90c1c6e790a8364a2365。

原始／冻结哈希、导出来源及辅助元数据是本次证据；实际正式指标参数和精确上传版本仍未独立观察，2.4保持未完成。六组实际加载／逐K回放／固定上下文重载、真实多tick和压力检查仍由8.2～8.4分别验收，不能用导入成功替代。生产源码未变，F16及正式指标不用重编译，总进度25/43。

### RT8.3 实时观测

运行 `node tools/chanlun/build-live-validation.mjs` 生成 `tmp/chanlun/live-validation.pine`。副本使用与正式指标相同的内核、绘图函数和末根投影，默认观察最近 300 根并打开分型标签。清单记录脚本及正式文件的 SHA-256。

退出回放，在 BINANCE:BTCUSDT 的 1 分钟普通 K 线图添加副本，保持默认设置。右下角显示盘中 tick 数、已核对收盘数及三类候选变化的覆盖状态。脚本只在实时更新中取证，逐次比较调度前后和绘图结束时的状态签名，并在绘图清理后读取候选线与标签的实际坐标。

每个计入证据的 K 线须经历至少两次未收盘更新，且收盘时正式输入与窗口各增加一次。观测到盘中候选出现、消失和移动后，下一根的开盘更新还须与前根收盘状态衔接才显示 PASS。Pine 日志记录样本时间、tick 数、提交次数与候选变化。切换品种、周期、设置或重载会开启新的观测会话。[TradingView 实时执行与 Pine 日志](https://www.tradingview.com/pine-script-docs/language/execution-model/)

运行时与绘图相关的 6 项本地检查通过。任务 8.3 等待实际 Pine 编译及实时日志，当前进度 26/43。

用户回传的实时面板截图显示盘中 4 tick、收盘 21、出现 true、消失 false、移动 false。面板已累计核对 21 根经历至少两次盘中更新的 K 线在收盘时各提交一次。截图归档在 `tmp/chanlun/live-validation-wait-21.png`。待同一会话记录候选消失和移动，并在下一根开盘衔接检查后取得 PASS 日志。

后续实时面板截图显示盘中 9 tick、收盘 140、出现 true、消失 false、移动 true。候选移动已捕获，仍待候选在同一根未收盘 K 线内消失，并取得最后的衔接检查及 PASS 日志。截图归档在 `tmp/chanlun/live-validation-wait-140.png`。

第三次面板截图显示盘中 15 tick、收盘 169、出现 true、消失 false、移动 true。截图归档在 `tmp/chanlun/live-validation-wait-169.png`。

候选消失按同一根 K 线的相邻两次未收盘更新比较绘图对象，证据在该根收盘检查通过后计入。盘中右侧 K 线先形成顶分型，随后价格区间扩展并包住中间 K 线时，包含合并可以使该顶分型消失。此前的候选身份必须确实在较早的盘中更新中出现。跨 K 线的变化单列，8.3 继续待真实盘中样本。

可以保留 BTC 原会话，同时用同一 RT8.3 脚本在独立的 BINANCE:ETHUSDT 1 分钟普通 K 线会话补采。两边日志按品种和会话分别归档。消失证据须包含非空的 `remove=`、至少两次未收盘更新和 `submissions=1`，并核对相邻开盘衔接。单个会话的 PASS 只反映该会话覆盖范围。

用户回传 BTC 1 分钟 PASS 面板，截图归档在 `tmp/chanlun/live-validation-pass-194.png`。面板显示盘中 1 tick、累计收盘 194、出现 true、消失 true、移动 true。脚本在下一根开盘核对正式状态与前一根收盘衔接后显示 PASS。当前已取得面板通过证据，待同一会话的 Pine 日志补齐候选事件时间、提交次数及 CORE 标签后关闭 8.3。

用户回传 BTC 1 分钟收盘日志。北京时间 2026-11-08 15:27 开盘的 K 线有 39 次未收盘更新，15:28 收盘日志显示提交 1 次，正式输入由 299 增至 300。此根的 add／remove／move 字段均为空。原文归档在 `tmp/chanlun/live-validation-btcusdt-1m-1794122820000.log`。

用户报告打开日志时会话已重置，随后截图显示收盘计数 5、三项均为 false，归档在 `tmp/chanlun/live-validation-reset-5.png`。该截图显示新会话，重置原因未独立确认。前一轮的 194 根 PASS 面板仍为实际平台证据，脚本在各盘中更新核对正式状态、在收盘核对单次提交，并在下一根开盘核对衔接后才显示 PASS。现存的单条收盘日志是补充证据，原会话的候选 ID、精确 tick 时刻与最终 PASS 日志未取得。根据面板及现存日志关闭 8.3，进度 28/43。

用户补交第二条 BTC 1 分钟实时日志，原文归档在 `tmp/chanlun/live-validation-btcusdt-1m-1794124080000.log`。北京时间 15:48 开盘的 K 线共收到 25 次未收盘更新，15:49 收盘提交一次，正式输入由 320 增至 321。第 13 次盘中更新出现候选顶分型，同时 P#11 候选线起点不变，端点从 75,871.01 移到 76,000.01。该条 remove 字段为空，消失证据由 194 根 PASS 面板留存。

### P5000 默认窗口资源观测

运行 `node tools/chanlun/build-pressure-validation.mjs` 生成 `tmp/chanlun/pressure-validation.pine`。副本保留正式指标的调度、内核及绘图区，在正式提交处记录前 5,000 根的 UTC 边界、OHLC 校验值、主要确认结构的数值校验值、结构计数及保留数组峰值。另核对当前绘图数量与注册表及预算是否一致。显示计数来自当前图表，累计结构和峰值绑定所记录的 5,000 根。

先用 BINANCE:BTCUSDT 1 分钟普通 K 线在非回放状态加载 P5000，保持默认近期窗口及普通视图。右下显示已记录 5,000 根后保存面板。若历史不足，向左补载；若显示 4,999 根且当前 K 线未收盘，等其收盘。已实现层资源停止情况单独记录，S 或 Z 停止时不按全层成功解读。

取得默认窗口面板后，用实测首根 UTC 时间锁定 5,000 根，再依次核对普通、研究及低标签上限的同窗口结果。先核对边界和 OHLC 校验值，再比较结构校验值与计数。校验值仅覆盖脚本列出的数值字段。完整运行时间另用 Pine Profiler 记录，平台给出的是估算值。[TradingView Pine Profiler](https://www.tradingview.com/pine-script-docs/writing/profiling-and-optimization/)

保留、预算及绘图控件的 9 项相关本地检查通过，核对了生成脚本与正式文件的内核、绘图函数及末根投影。8.4 待实际 Pine 运行，三层压力验收仍待 L2/L3 接入，当前进度 28/43。

用户回传 P5000 的默认近期普通视图截图，归档为 `tmp/chanlun/pressure-btcusdt-1m-recent-normal.png`。BTCUSDT 1 分钟标准图记录了 5,000 根，首根开盘 2026-11-04 21:31 UTC，最后收盘 2026-11-08 08:51 UTC，两个时间相差恰好 5,000 分钟。形态有效起点为 21:33 UTC，固定对照使用实际接收起点 21:31 UTC。

面板 CORE f66e1055，OHLC 校验值 178078817，结构校验值 353139727。F/P/S/L0/Z 分别为 1365/285/46/46/7。K 保留、待定笔、中枢历史及中枢来源峰值分别为 4/44/6/8，均在预算内。实图绘图数量 197 条线、7 个框、120 个标签，标签达到默认上限，未显示 S 或 Z 受限。

固定对照设 UTC 2026-11-04 21:31（北京时间 2026-11-05 05:31）并设样本上限 5,000，先保留普通视图。待两项校验值一致后切换研究及低标签上限，分别核对裁剪和结构。

首次固定窗口尝试截图归档在 `tmp/chanlun/pressure-btcusdt-1m-fixed-start-2213.png`。面板的请求与接收起点均为 2026-11-04 22:13 UTC，比默认基准晚 42 分钟。末次收盘 2026-11-08 08:54 UTC，累计 4961 根。窗口不同，校验值与结构计数暂不参与显示对照。待把请求时间设为 2026-11-04 21:31 UTC 并保持样本上限 5000。

用户回传校正起点后的固定普通视图，归档在 `tmp/chanlun/pressure-btcusdt-1m-fixed-normal.png`。窗口 2026-11-04 21:31 至 2026-11-08 08:51 UTC，共 5,000 根。与默认近期普通视图对照，OHLC 178078817、结构 353139727、F/P/S/L0/Z 1365/285/46/46/7、数组峰值 4/44/6/8 及绘图 197/7/120 全部一致。固定样本已截断，后续 K 线未进入此窗口。下次在此固定窗口开启研究视图、分型编号、线段特征及 L0 映射，并把全局研究标签上限降为 12。

用户回传同一固定窗口的研究视图，归档为 `tmp/chanlun/pressure-btcusdt-1m-fixed-research-12.png`。5,000 根、窗口边界、OHLC 178078817、结构 353139727、F/P/S/L0/Z 1365/285/46/46/7 及保留峰值 4/44/6/8 与普通视图一致。绘图由线/框/标签 197/7/120 变为 243/9/12，标签实际数量等于设置上限 12。预算断言未报错。下一步使用同一配置的 Pine Profiler 提示记录估算时间。普通样本的未完成笔峰值为 44，后续也可把依赖上限降为 16 单独核对真实行情受限提示，样本上限须高于已加载样本量，以免截断状态优先显示。

用户在固定研究配置回传 Pine Profiler，归档为 `tmp/chanlun/pressure-btcusdt-1m-fixed-research-profiler.png`。采样显示 P5000 估算总耗时 1.6 秒，1838–1868 行调度块约 1.2 秒，占 74.3%，其中 1840 行共享运行时调用显示 32.5%。工具显示调度块执行统计 29,352，包含历史各行的条件求值，5,000 是内核接收样本数。耗时为该次 P5000 性能分析的估算，包含观测代码和平台分析开销。下一步退出 Profiler，将固定样本上限设 20,000、未完成笔依赖上限设 16，保留固定起点，以观察实际行情的 S 受限提示和 5,000 根快照。

用户回传固定研究模式的资源受限截图，归档为 `tmp/chanlun/pressure-btcusdt-1m-pending-limit-16.png`。固定起点仍为 2026-11-04 21:31 UTC，样本上限 20,000，未完成笔依赖上限 16。前 5,000 根 OHLC 校验值仍为 178078817，分型 1365、笔 285 与正常预算相同，受限后的线段 1、L0 1、中枢 0。待定笔峰值 16，下方诊断为 S pending-strokes，上方状态明确显示“线段受限：未完成笔依赖上限”。当前接收已到 5015 根，分型增至 1366，笔仍为 285，段和 L0 仍为 1，L1 中枢仍为 0。结合 B5 的同核断言，记录已实现层的真实行情停止及上游持续推进。当前仍待 L2/L3 接入后的三层压力验收，8.4 保持未完成，进度 28/43。

## 当前CORE全量复验（2026-11-10）

目的：8.1 要求在当前 CORE 上完成全部共享内核验证。此前仍绑定旧 CORE `7846cec6…` 的 13 项，已由当前 `chanlun_original.pine`（SHA-256 `8d3b7e4ec761e49c91bbacad93a4e826f96da835d047710f58578eaa4bba0975`，CORE `7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`）重新生成并在 TradingView 重跑。

方法：BINANCE:BTCUSDT 4 小时标准K线图、专用布局 `chanlun-validation`；每个脚本先清空 Pine 编辑器，由用户执行 `pbcopy` 命令（核对输出字节数）并粘贴，核对粘贴后行数，再点“Update on chart”，在 1500x780 的模拟视口读取结果表。

| 脚本 | 文件哈希 | 预期 | 实际 | 结论 |
| --- | --- | --- | --- | --- |
| F16 | `6b08a394` | `PASS: F16, 101 prefixes` | 一致 | 通过 |
| Z13 | `26e567af` | `PASS: 13 Z cases, 91 prefixes` | 一致 | 通过 |
| Z 同前缀分岔 | `9776d3c1` | `PASS: 2 Z cases, 16 prefixes` | 一致 | 通过 |
| Z 回试边界 | `cadfedc2` | `PASS: 2 Z cases, 10 prefixes` | 一致 | 通过 |
| KF6 | `ab5ca1e0` | `PASS: KF6, 6 cases` | 一致 | 通过 |
| P5 | `90a50c39` | `PASS: P5, 5 cases` | 一致 | 通过 |
| P3A | `dd86c92b` | `PASS: P3A, 3 cases` | 一致 | 通过 |
| P3B | `5a6f821d` | `PASS: P3B, 3 cases` | 一致 | 通过 |
| S12 | `368ca559` | `PASS: 12 S case(s), 110 prefixes, budgets` | 一致 | 通过 |
| N5 | `27dc3782` | `PASS: 5 N cases, 59 prefixes` | 一致 | 通过 |
| T4 | `c3d3c783` | `PASS: T4, 38 prefixes` | 一致 | 通过 |
| W8 | `414cfaad` | `PASS: W8, 44 prefixes` | 一致 | 通过 |
| G3 | `1958d03c` | `PASS: G3, 338 prefixes` | 一致 | 通过 |

加上 2026-11-10 已通过的 B6、直接层级（9例133前缀）、层级链（3例84前缀）、D5、I1 与正式指标，8.1 要求的共享内核验证在当前 CORE 上全部有通过读数；B5 已由 B6 取代；R 完成与 L2/L3 断言已含在 LEVELS/CHAIN 内。

限制：编辑器内容只核对了字节数和行数，未取字节哈希；仅 S12、N5 面板打印 CORE 前缀，其余靠“生成文件含当前 CORE 文本”这一本地检查；中途数次剪贴板被覆盖，均已重做，不采用其结果；截图未归档；脚本为合成输入，不代替实际行情验收。证据：`tmp/chanlun/core-7bea4f3a-platform-results.json` 与 `tmp/chanlun/compiled/core7bea4f3a-*`。

## 5000根／三层／研究开关压力复验（2026-11-10）

目的：8.4 要求在默认5,000根、三层及研究开关场景检查时间、数组和绘图预算，并验证显示裁剪不改变结构、资源受限停止上报且明确提示。`tools/chanlun/build-pressure-validation.mjs` 在上一版基础上增加 L1～L3 走势、上层中枢的计数、保留数组峰值、事件校验值（层校验）和状态行，并检查走势成员、上层中枢历史与来源是否超预算（超出即 `runtime.error`）；除默认版外另生成固定起点基线及三个变体。

方法：BINANCE:BTCUSDT 4 小时标准K线，当前 CORE `7bea4f3a…`、正式指标 `8d3b7e4e…`；窗口为默认最近5,000根，起点 2024-07-30 00:00 UTC，终点 2026-11-10 08:00 UTC。固定起点变体把起点固定为同一时间，避免新K线开出后窗口移动。每个脚本由用户执行 `pbcopy` 命令后粘贴，Claude 添加到图表并在 1000x700 模拟视口读取面板。

| 运行 | 脚本哈希 | 设置 | OHLC／结构 | F/P/S/L0/Z | 走势 L1/L2/L3、Z2/Z3 | 图形 线/框/标签 | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 默认 | `d9dc4cc9` | 近期5,000根、普通、层数上限3 | 716222707／793799724 | 1670/366/54/54/9 | 4/0/0、1/0 | 210/10/120 | 形态预览运行中 |
| 固定基线 | `c7788bfe` | 固定起点、普通 | 716222707／793799724 | 同上 | 同上 | 210/10/120 | 形态预览运行中，层校验 598784396 |
| 研究视图 | `c83016e1` | 研究＋分型编号＋线段特征＋L0映射，标签上限12 | 716222707／793799724 | 同上 | 同上 | 264/13/12 | 层校验 598784396 |
| 层数上限1 | `ddcf6246` | levelLimit 1 | 716222707／793799724 | 同上 | 4/0/0、0/0；capped 1 | 210/9/120 | 已达层数上限：更高层未计算 |
| 依赖上限16 | `853a5cd6` | segmentPendingLimit 16 | 716222707／280911543 | 1670/366/7/7/1 | 0/0/0、0/0 | 159/1/120 | 线段受限：未完成笔依赖上限（诊断 S pending-strokes） |

数组峰值（K/S待定/Z历史/Z来源）默认 4/21/8/8，走势成员／上层中枢历史／上层来源 20/0/3，均在预算内，运行期间未触发任何预算断言；依赖上限16时为 4/16/1/5 与 7/0/0。图形注册表与预算每次一致。

结论：
1. 显示裁剪不改变结构：默认、固定基线与研究视图的 OHLC、结构、计数、峰值和层校验值完全一致，只有图形数量按标签上限变化（标签 120→12，线/框随研究内容增加）。
2. 层数上限只关闭更高层：L1 的 4 次走势及全部下层校验值不变，Z2 由 1 变 0、框由 10 变 9，面板与状态明确写出“更高层未计算”。
3. 资源受限停止上报：未完成笔依赖上限16时，OHLC、分型、笔与基线相同（1670/366），线段由54降为7、中枢与上层全部停止，状态和诊断明确提示，上游仍继续推进。
4. 5,000根在默认设置下完整加载并回放，没有运行期错误。

限制：本轮没有在当前核上跑 Pine Profiler，执行时间只按“编译并加载全部5,000根无运行期错误”判断，此前 1.6 秒的估算对应旧核和1分钟数据；4 小时实际行情中 L2、L3 走势完成数为 0，只形成 1 个 L2 中枢，三层预算触顶的情形由 B6／LEVELS／CHAIN 的合成断言覆盖，不由本轮实图覆盖；默认版使用的是较早的面板排版，层校验第一位被图线遮住，由固定基线完整读到同值；截图未归档，读数来自面板。证据：`tmp/chanlun/p5000-levels-platform-results.json` 与 `tmp/chanlun/compiled/core7bea4f3a-P5000-*`。

## 全历史与多周期实盘复验（2026-11-11）

目的：回应 8.4 记录里列出的限制——4 小时 5,000 根里 L2、L3 走势完成数为 0，三层只在合成样例里触顶；走势类型文字（盘整／上涨／下跌）没有在实图里逐一看到；默认设置下的资源受限停止没有在实盘里自然出现。

方法：`tools/chanlun/build-pressure-validation.mjs` 新增 `-deep` 变体（固定起点提前到 2017-07-14，样本上限 100,000，记录不再停在 5,000 根），当前 CORE `7bea4f3a…`、正式指标 `8d3b7e4e…` 不变，其余与 P5000 相同。用户粘贴一次后，由 Claude 在同一指标上切换品种和周期，在 800x620 的 1:1 视口读面板（此前一次用缩小截图读 15 分钟图，把 Z2/Z3 的 1/0 读成 2/1，已按 1:1 重读更正）。`-deep` 第二版（脚本 `9b7f61ae…`，146,799 字节）在面板末行加入对图上实际已画走势标签（含 `-M#` 的标签文字）的类型计数。读数与截图归档在 `tmp/chanlun/p-deep-evidence/`（`readings.md`、`index.json` 与 12 张面板截图及哈希）。

| 品种／周期 | 记录根数 | 起止（UTC） | F/P/S/L0/Z | 走势 L1/L2/L3 | Z2/Z3 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| BTCUSDT 4h | 20,220 | 2017-08-17 → 2026-11-11 | 7129/1570/234/234/35 | 14/0/0 | 3/0 | 无受限 |
| BTCUSDT 1h | 25,081 | 2024-01-01 → 2026-11-11 | 8747/2004/298/298/42 | 23/1/0 | 4/0 | 无受限 |
| BTCUSDT 30m | 32,594 | 2025-01-01 → 2026-11-11 | 11209/2619/167/167/23 | 15/0/0 | 3/0 | 线段受限：未完成笔依赖上限 |
| BTCUSDT 15m | 21,509 | 2026-04-01 → 2026-11-11 | 7330/1737/239/239/32 | 11/0/0 | 1/0 | 无受限 |
| BTCUSDT 5m | 20,753 | 2026-08-31 → 2026-11-11 | 6857/1577/112/112/10 | 4/0/0 | 1/0 | 线段受限：未完成笔依赖上限 |
| BTCUSDT 1m | 23,127 | 2026-10-26 → 2026-11-11 | 6610/1524/219/219/33 | 20/0/0 | 3/0 | 无受限 |
| ETHUSDT 1h | 25,081 | 2024-01-01 → 2026-11-11 | 8691/1970/287/287/43 | 21/2/0 | 4/0 | 无受限 |
| ETHUSDT 2h | 21,295 | 2022-01-01 → 2026-11-11 | 7479/1699/243/243/38 | 18/0/0 | 2/0 | 无受限 |

所有运行未触发任何预算断言（走势成员峰值最大 56、上层中枢历史最大 3、上层来源最大 9，均在预算内）；“历史不足：实际可用起点晚于请求”是因为请求起点早于可用数据，属预期状态。

结论：
1. L2 走势完成在真实行情中出现了：BTCUSDT 1 小时 1 次，ETHUSDT 1 小时 2 次，且这些运行的 L1 及下层校验值与计数在同设置下自洽。L3 走势完成和 L3 中枢在所有 8 个真实运行里仍为 0；每层大约要求前一层 3～5 倍的结构，当前平台单图最多 3 万多根，没有触发 L3，故 L3 的真实行情验证仍然缺失，只由合成样例覆盖。
2. 默认设置下的资源受限停止在真实行情中自然出现：BTCUSDT 5 分钟与 30 分钟因未完成笔达到默认依赖上限 64 停止线段，状态明确显示“线段受限：未完成笔依赖上限”，上游分型和笔继续推进。此前只在手动把上限降到 16 时见过。
3. 走势类型文字：面板直接统计图上已画走势标签，ETHUSDT 1 小时共 19 个，盘整／上涨／下跌／含扩展证据／待定为 9/1/0/7/2；BTCUSDT 1 小时共 18 个，为 6/1/2/7/2，各类型之和等于总数。两张图合起来五种文字都在真实图上画出过。统计的是标签文字，不是逐个目视位置与连线。

限制：L3 无实盘覆盖；类型计数只覆盖当前保留在图上的标签（受绘图预算限制，ETH 1 小时 23 次完成里画出 19 个）。Pine Profiler 读数见下一节。

### 当前核 Pine Profiler 读数（2026-11-11）

在 BINANCE:BTCUSDT 1 小时、全历史（`-deep2` 版，核 `7bea4f3a`，含压力记录代码）上，经 Pine 编辑器「⋯」菜单打开 Profiler mode 后读取。平台报告脚本总耗时 5.4 秒，主调度块（2295–2325 行）逐根执行 25,092 次，占 86.9%（4.7 秒）；其中共享运行时调用（2297 行）2.5 秒（46.8%），已提交结果处理块（2304–2325 行）2.0 秒（37.6%），笔绘制调用（2317–2318 行）1.3 秒（24.4%）。单行耗时均不超过 15 ms。

限制：Profiler 给出的是估算值，包含压力记录代码、全历史（约 2.5 万根）和平台分析自身的开销，属于上界；正式指标脚本没有单独采样，此前旧核在 5,000 根 1 分钟窗口曾记 1.6 秒。本次加载约 2.5 万根，运行未出现运行期超时报错。证据：`tmp/chanlun/p-deep-evidence/profiler-block-2295-4.7s.jpg`、`profiler-line-2297-2.5s.png`、`profiler-block-2304-2.0s.png`、`profiler-draw-2317-1.3s.jpg`。

说明：`tmp/chanlun/pressure-validation*.pine` 是生成器的最新输出（已含标签类型计数行），与 2026-11-10 记录的 P5000 各运行及本节第一版 `-deep`（脚本 `3b5e5870…`）实际运行的文件不同；实际运行的字节版本保存在 `tmp/chanlun/compiled/core7bea4f3a-P5000-*` 与 `core7bea4f3a-P-deep-*`，第二版 `-deep`（`9b7f61ae…`）为 `core7bea4f3a-P-deep2-*`。

## 背驰信号阶段：正式指标首次平台加载与实盘观察（2026-11-13，进行中）

助手在 Claude 应用内置浏览器、用户自己的 TradingView 账号下读取；脚本由用户从剪贴板粘贴进 Pine 编辑器。**任务 5.2 尚未满足，未勾选。**

已观察到的：

- `chanlun_original.pine` 整份（2859 行，165149 字节）在平台编译通过，无编译错误，无运行时错误，控制台无 Pine 报错。新增输入项（MACD 快 12／慢 26／信号 9，研究：显示候选信号）都出现在设置里。
- BINANCE:BTCUSDT 1 小时图，默认窗口 4999 根：普通视图面板 确认分型 1793／笔 388／线段 63／L0 标准部件 63／L1 中枢 7，走势完成 L1/L2/L3 为 3/0/0。切到“研究”视图后状态栏出现 `MACD前缀 4964/10000`（4999 根减去预热 35 根）和 `背驰信号 D1/D2/D3：10/0/0`。
- BTCUSDT 1 分钟图，同样设置：`背驰信号 D1/D2/D3：11/0/0`，`MACD前缀 4964/10000`。持续观察约 14 分钟，收盘 8 根 K 线，窗口 4999→5007 根，`MACD前缀` 4964→4972，始终等于窗口根数减 35 个预热，每根只加 1，没有重复提交；`背驰信号` 保持 11/0/0。候选开关一直打开，期间运行无错误。

未满足的：

- 观察期（约 14 分钟，期间价格从约 69,800 单边下跌到约 69,200）内没有出现空心候选标记，所以“候选出现与消失、收盘提交一次”没有直接看到；候选只在假设线段会形成背驰信号时才画，实盘里不常见。
- 固定起点重载与在线结果的逐字段比对未做。面板只暴露计数，逐字段一致目前只有本地样例和验证脚本（D5 PASS）覆盖。

### 2026-12-07 当前文件的桌面端补充观察

在 TradingView 桌面端独立布局中，从工作区 `chanlun_original.pine` 复制全文到新建 Pine 指标；工作区 SHA-256 为 `2f7c2e8dafb895a3b9fe60c67562c6ad508dac0d86144cc189782f6366907148`。指标编译并绘图；平台内部源码字节未独立校验。

BINANCE:BTCUSDT 1 分钟，近期窗口 5000、层数上限 3、研究视图及候选信号开关打开：面板显示接收起点 2026-12-03 18:28 UTC、4999 根、MACD 前缀 4964/10000、背驰信号 D1/D2/D3 为 10/0/0、买卖点标记买 3／卖 7、绘图线 208／框 9／标签 120。此为单次图表读数；未测量运行耗时和全部数组峰值，未触发资源上限验证隔离，也未观察到候选信号出现和消失，不能据此完成任务 5.2 或 8.1。

六组固定窗口的 R 端点面板初查见 [R 完成来源审计](r-completion-source-audit.md#2026-12-07-六组固定窗口的信号诊断初查)。六组均未观察到完成 R；逐 K 回放、固定起点重载及逐字段对照仍待做。

同日另用固定起点 2026-12-03 18:28 UTC、上限 5000，在 BTC 和 ETH 一分钟图各接收 5000 根。BTC 面板显示 D1/D2/D3 10/0/0，ETH 显示 11/0/0；ETH 切换周期后重新计算，汇总计数相同。仍未测量耗时、全部数组峰值及信号区超限隔离，不作为 8.1 或 8.2 的完成证据。

实时提醒准备：BTCUSDT 1 分钟、近期窗口、候选开关和提醒总开关已打开，提醒层级与类型均启用。首次创建时 TradingView 提示“警报保存失败。请再试一次”；将独立脚本保存为“缠论背驰信号验收”后再次创建成功，警报列表显示该指标的“任何 alert() 函数调用”，周期 1 分钟。失败原因不能仅凭重试结果确定。该测试提醒当前保留，创建时显示到期时间为 2027-01-07 13:55（图表界面时间）。

### 2026-12-10 任务 6.2：提醒日志与确认信号一一对应

布局「缠论信号验收」、BINANCE:BTCUSDT 1 分钟、指标「缠论原文·预览」、提醒条件「任何 alert() 函数调用」。助手在 TradingView 桌面端打开「日志」页，从 AX 树读取完整触发文案（窗口被遮挡时截图像素可能陈旧，以 AX 文本为准）。

同窗面板读数：买卖点标记 **买 5 / 卖 3**（合计 8）。日志可见 **8** 条触发，类型合计 三买×5、三卖×2、盘背卖×1，与面板一致。每条触发的本地时刻（UTC+8）恰等于文案中的「确认」UTC 时刻加 8 小时；同一信号 ID 只出现一次。

| 本地触发 | 类型 | 价格 | 发生 UTC | 确认 UTC |
| --- | --- | --- | --- | --- |
| 2026-12-10 07:49:00 | L1 三卖 | 49906.20 | 2026-12-09 21:50 | 2026-12-09 23:49 |
| 2026-12-10 00:31:00 | L1 三买 | 50495.00 | 2026-12-09 15:58 | 2026-12-09 16:31 |
| 2026-12-09 21:18:00 | L1 三买 | 48490.83 | 2026-12-09 11:25 | 2026-12-09 13:18 |
| 2026-12-09 17:10:00 | L1 三买 | 47990.01 | 2026-12-09 08:27 | 2026-12-09 09:10 |
| 2026-12-08 04:52:00 | L1 盘背卖 | 48266.67 | 2026-12-07 18:28 | 2026-12-07 20:52 |
| 2026-12-08 01:05:00 | L1 三买 | 47335.56 | 2026-12-07 16:30 | 2026-12-07 17:05 |
| 2026-12-07 22:46:00 | L1 三卖 | 46799.99 | 2026-12-07 13:35 | 2026-12-07 14:46 |
| 2026-12-07 16:27:00 | L1 三买 | 47741.88 | 2026-12-07 07:44 | 2026-12-07 08:27 |

完整文案与信号 ID 归档：`tmp/chanlun/signal-market-evidence/btcusdt-1m-alert-log-20261210.json`。据此勾选任务 6.2。

### 2026-12-07 BTC 1 小时固定窗口信号校验

在独立布局中运行由正式源码的形态核及 SIGNALS、DIVERGENCE 区段生成的独立校验脚本；生成脚本 SHA-256 为 `55ab034e3b606ef113226e1f08fa0b0f9e1549e4a836518dbd8b86b9f274cf8a`。BINANCE:BTCUSDT 1 小时固定起点 2026-09-20 00:00 UTC，窗口 1008 根；平台显示 PASS。切换 4 小时再切回 1 小时，导出两次图表 CSV，与冻结行情逐根核对：1008 根 OHLC、形态轨迹、信号累计数量和两个信号事件校验值均一致；最后累计 1 条信号。两份原始 CSV 位于 `tmp/chanlun/signal-market-evidence/btcusdt-60-before.csv` 和 `tmp/chanlun/signal-market-evidence/btcusdt-60-after.csv`，SHA-256 分别为 `21ff7ec214d36d06f9c174c91ba7434ef86a24567eed15833e9c6b9f56ee2491`、`7e7c3eccb4880a2ee694d6993c25ce7764faa1d3e039f81192fe42922f0`。

校验值覆盖信号 ID、类型、层级、方向、价格、发生时间、确认时间、规则和依赖；校验值相同不能替代逐条原始明细比对。该项仅覆盖一个市场、两个周期切换后的完整窗口，尚未逐 K 回放或验证其余五组；8.2 继续保持未完成。图表显示 PASS 只说明窗口接收完成，信号一致性以上述 CSV 对照为依据。

### 2026-12-11 BTC 1 小时回放面板观察

TradingView 桌面端的「缠论信号验收」布局，使用已加载的正式指标，BINANCE:BTCUSDT 1 小时、研究视图，固定起点 2026-09-20 00:00 UTC、上限 1008 根、三层。回放从窗口已接收 591 根时开始播放，推进至接收 1008 根后暂停。终点面板显示分型 359、笔 78、线段 13、L0 13、L1 中枢 1，D1/D2/D3 为 1/0/0，买 0 / 卖 1；与 2026-12-10 六组固定行情表的同窗汇总一致。

这是正式指标的回放面板观察，没有导出回放中的信号逐字段明细，也没有逐根比对信号类型、价格与时间；回放从第 591 根开始，不能称为完整窗口逐根回放。此次未独立校验平台实际加载的脚本源码字节。其余五组尚未完成回放，8.2 保持未完成。

同日 BTCUSDT 4 小时，固定起点 2026-05-17 00:00 UTC、上限 1008 根、三层、研究视图，从面板接收 639 根开始播放至 1008 根后暂停。过程中观察到 L1 三买，终点面板为分型 348、笔 66、线段 13、L0 13、L1 中枢 2，D1/D2/D3 为 1/0/0，买 1 / 卖 0；与 2026-12-10 固定行情表的汇总一致。同样未对回放信号的价格与时间逐字段核对，未覆盖起点前 639 根，也未独立校验平台源码字节；不能据此完成 8.2。

### 2026-12-10 任务 8.1：当前文件的 5,000 根正式指标读数（未完成）

布局「缠论信号验收」、BINANCE:BTCUSDT 现货、4 小时、固定起点关闭、近期窗口、层数上限 3。工作区 `chanlun_original.pine` 的 SHA-256 为 `3f2bd7e1d33a36ab23f5589b545c79dbaa542e169eb311506e418e73c5a862df`。当前 4 小时 K 线尚未收盘，面板接收 4999 根。

研究视图：状态「形态预览运行中」；有效起点 2024-08-29 08:00 UTC；确认分型 1677、确认笔 367、确认线段 52、L0 标准部件 52、L1 中枢 9；最近中枢 #9 为 2026-09-15 16:00 → 2026-10-21 16:00，价格 82563.00 ～ 87220.00，上移延续证据；走势完成 L1/L2/L3 为 4/0/0；上层中枢 L2/L3 为 1/0；绘图线 210 / 框 12 / 标签 120；MACD 前缀 4964/10000；背驰信号 D1/D2/D3 为 10/0/0；买卖点标记买 5 / 卖 5；R 端点确认/偏移/无/? 为 L1 0/0/4/0、L2 0/0/0/0、L3 0/0/0/0；未确认端点含 L1 2025-04-07 04:00 无、L1 2025-10-06 16:00 无、L1 2026-06-30 12:00；近期窗口：加载时固定；接收起点 2024-08-29 08:00 UTC · 4999 根。面板没有「信号受限」提示。标签停在默认上限 120，线与框低于各自上限，三层信号数都低于每层 128。

普通视图：同一结构计数 1677 / 367 / 52 / 52 / 9，走势完成 4/0/0，上层中枢 1/0，同一中枢与起点，4999 根，状态「形态预览运行中」，并显示「结构编号不是买卖点」。普通视图不显示绘图数和信号数。

截图：`tmp/chanlun/signal-market-evidence/p5000-btc4h-research-panel.png`（SHA-256 `61f8eb1a5bba551d96bdfea9132845e1285fc4a9ecd38e16675ce3c1cf52f6bb`）、`p5000-btc4h-normal-panel.png`（SHA-256 `c600bf2ee8796b6a2a372c3ddc268896d4b170b53cbcdf50f16ee911605b5d11`）、`p5000-btc4h-research.png`（SHA-256 `6df96432c4c946927625721f0693ff7b7108d812e454a8fb2ebd08264537d78a`）、`p5000-btc4h-normal.png`（SHA-256 `05fc34db1f7ca43e1225b4fab40f9b93230d49e9e753bf8fe82ffa44f8473f6f`）。

这组读数说明当前文件在约 5,000 根、三层、研究开关打开时，绘图计数仍在预算内，信号确认没有因超限停止。它没有给出 P5000 的数组峰值、绘图注册表断言或运行耗时，也没有观察到信号层满额后只停止该层确认。`tools/chanlun/build-pressure-validation.mjs` 已按当前文件重新生成，默认脚本 SHA-256 为 `bff6ba92ac74fde881e737c5fca10997e5c2120042e3f02c161b3f4831bae2a2`，尚未在图表上编译运行。任务 8.1 保持未完成。

同日 `node --test tools/chanlun/*.test.mjs` 为 141 项通过。本地测试不能代替平台压力结果。

### 2026-12-11 任务 8.1 准备：压力生成器补信号区审计（待平台运行）

`tools/chanlun/build-pressure-validation.mjs` 此前只审计形态核（K/F/P/S、L0、中枢、走势），不覆盖信号区，不满足 8.1「信号区不突破时间、数组与绘图上限，超限时只停止信号确认」的验证要求。本次扩展：

- 新增 `chan_pressure_signals` 审计，在每根已提交 K 线的 D1～D3 步进之后运行：MACD 前缀数组不超过容量、尺寸等于 `max(0, min(seen−warmup, capacity))`、峰值与回收计数；每层信号数不超过 `signalLimit`、计数与保留数组一致、recent≤6／memos≤8、blocked 层必须已满额；逐层增量混入已确认信号的类型／层级／方向／价格／发生与确认时间，得到信号校验值。超限即 `runtime.error`。
- 面板新增两行：MACD 前缀（当前/容量/峰值/回收）与信号校验值；背驰 D1/D2/D3、受限层数、丢弃数、recent/memos/waits 峰值、买卖点标记买/卖计数。
- 新增两个固定起点变体：`-fixed-signals-off`（signalsOn=false，形态校验值须与固定基线一致、MACD 与 D 层保持空）和 `-fixed-signallimit2`（signalLimit=2，D1 满额后 blocked，形态仍推进到 5000 根，验证超限只停止信号确认）。`-deep` 同步 lifting 信号记录上限。
- 生成器重构为可导出的 `buildPressureValidation()`，新增 `build-pressure-validation.test.mjs` 3 项：CORE 不变、审计代码与钩子顺序（信号步进之后）、变体只改各自开关、清单绑定生成字节且不声称平台已运行。

当前正式文件 SHA-256 `3f2bd7e1d33a36ab23f5589b545c79dbaa542e169eb311506e418e73c5a862df`、CORE `7bea4f3a…` 不变。重新生成后默认脚本 SHA-256 `cae09dbeeb7d2c46696104d63e80c07230894b8a5845401ef65d56d57a283de0`（198,563 字节），固定基线 `52c16f2c…`，signals-off `92df7784…`，signallimit2 `3918f218…`，全部 8 个变体见 `tmp/chanlun/pressure-validation.pine.json`。`node --test tools/chanlun/*.test.mjs` 144 项通过。所有脚本尚未在 TradingView 编译运行，任务 8.1 保持未完成。

另核对 2026-12-10 的 5.2 实盘观察存档（`tmp/chanlun/signal-market-evidence/live-5.2/` 含 dense 共约 50 分钟截图与 OCR）：期间只出现形态候选（S#60 候选、P#393 候选），没有任何「候选L…」信号候选标记。5.2 的「实时观测到候选出现与消失」在自然行情下尚未满足，需要决定观测方式（继续等待自然候选／用注入假设部件的实时脚本在实盘 tick 上驱动真实预览路径）。

### 2026-12-12 任务 5.2 准备：实时验收脚本 RT5.2（待平台运行）

用户选定「实时验收脚本」作为 5.2 的观测方式。新增 `tools/chanlun/build-signal-live-validation.mjs`（沿用 RT8.3 实时模式，只读注册表与信号运行时），生成 `tmp/chanlun/signal-live-validation.pine`：

| 项 | 值 |
| --- | --- |
| 脚本 SHA-256 | `579d04e8f3c1f881baef01e7b53ac20c265bcb106e1ec4f1027cea31fe826e5d`（192,032 字节） |
| CORE | `7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`（不变） |
| 正式文件 | `3f2bd7e1d33a36ab23f5589b545c79dbaa542e169eb311506e418e73c5a862df` |
| 与正式指标的唯一差异 | 初始根数 300、候选信号开关打开（候选绘制不受研究视图门控） |
| 状态 | `awaiting live TradingView run` |

检查内容与判定见 [信号阶段验证](signal-validation.md) 的「5.2 实时验收脚本 RT5.2」一节：盘中 tick 改动已确认序列、候选标签失主、同一 ID 两次提交、新信号确认时刻不是本条收盘、盘中已消失的候选在收盘被提交、下一根开盘与上一根收盘不一致，任一项即 FAIL；PASS 要求 ≥30 根有两 tick 以上的收盘，且候选出现过并盘中消失过。本地 `node --test tools/chanlun/*.test.mjs` 147 项通过（新增 3 项只校验生成器与清单，不代表平台结果）。

### 2026-12-12 任务 8.1 准备：压力变体的固定起点已重钉，清单哈希与本文旧记录不同

当天按近期窗口重钉 `-fixed` 系列的固定起点为 `2024-08-31 00:00 UTC`（生成器注释标注，重钉后窗口滑动仍需再钉），`node tools/chanlun/build-pressure-validation.mjs` 重新生成后与 `tmp/chanlun/pressure-validation.pine.json` 逐字节一致。默认变体仍为 `cae09dbe…`，但四个固定起点变体的字节随之改变：`-fixed` `f38ce7bb…`、`-fixed-signals-off` `25fbc5c6…`、`-fixed-signallimit2` `027975a2…`。2026-12-11 记录的 `52c16f2c…`／`92df7784…`／`3918f218…` 对应旧钉值，平台运行必须以当前清单为准，不能沿用旧字节哈希。全部变体仍未在 TradingView 编译运行，任务 8.1 保持未完成。

（后续修正：平台首轮跑完后发现 00:00 比默认窗口的实际首根早一根 K 线，同日把 `requestedStart` 再钉到 `1725076800000`（04:00）。本节记的 `f38ce7bb…`／`25fbc5c6…`／`027975a2…` 相应作废，当前有效哈希见文末「任务 8.1 复跑」一节。）

### 2026-12-12 任务 8.1 平台运行：五个压力变体在 TradingView 桌面端跑通（完成）

桌面端取得辅助功能授权后，用真实按键把压力脚本粘进 Pine 编辑器（`Cmd+A` → `Cmd+V`，粘完回读字节数逐一核对），点「添加到图表」编译，逐行读面板。同一时刻图表只保留一个 P5000 实例：每次换变体先点图例行末的垃圾桶删掉旧实例，再贴新脚本添加，避免两张面板重叠。BTCUSDT 现货、4 小时、「缠论信号验收」布局，全部读数为面板原样，截图存 `tmp/chanlun/platform-evidence/2026-12-12/`。

| 变体 | 脚本 SHA-256 | 接收 | 起点 → 终点（UTC） | OHLC / 结构 / CORE | 峰值 K/S待定/Z历史/Z来源 | 图形 线/框/标签（上限） | 走势 L1/L2/L3 · Z2/Z3 · capped | 层校验 | 走势标签 盘整/上涨/下跌/含扩展/待定 | MACD 前缀/容量 · 峰值 · 回收 · 信号校验 | 背驰 D1/D2/D3 · 受限 · 丢弃 · recent/memos/waits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 默认（近期） | `cae09dbe…` | 4999/5000 · 普通 · 近期 | 2024-08-31 04:00 → 2026-12-12 08:00 | 566592708 / 820020798 / `7bea4f3a` | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 963060910 | 5 · 1/0/0/3/1 | 4964/10000 · 4964 · 0 · 72721975 | 10/0/0 · 0 · 0 · 6/8/1 |
| `-fixed` | `f38ce7bb…` | 5000 · 普通 · 固定 | 2024-08-31 00:00 → 2026-12-12 08:00 | 910776717 / 820020798 / `7bea4f3a` | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 381503509 | 5 · 1/0/0/3/1 | 4965/20000 · 4965 · 0 · 72721975 | 10/0/0 · 0 · 0 · 6/8/1 |
| `-fixed-research` | `8fcf11a0…` | 5000 · 研究 · 固定 | 2024-08-31 00:00 → 2026-12-12 08:00 | 910776717 / 820020798 / `7bea4f3a` | 4/26/8/8 | 262/22/12（12） | 4/0/0 · 1/0 · 0 | 381503509 | 5 · 1/0/0/3/1 | 4965/20000 · 4965 · 0 · 72721975 | 10/0/0 · 0 · 0 · 6/8/1 |
| `-fixed-signals-off` | `25fbc5c6…` | 5000 · 普通 · 固定 | 2024-08-31 00:00 → 2026-12-12 08:00 | 910776717 / 820020798 / `7bea4f3a` | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 381503509 | 5 · 1/0/0/3/1 | 0/20000 · 0 · 0 · 0 | 0/0/0 · 0 · 0 · 0/0/0 |
| `-fixed-signallimit2` | `027975a2…` | 5000 · 普通 · 固定 | 2024-08-31 00:00 → 2026-12-12 08:00 | 910776717 / 820020798 / `7bea4f3a` | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 381503509 | 5 · 1/0/0/3/1 | 4965/20000 · 4965 · 0 · 104277288 | 2/0/0 · 1 · 1 · 6/3/0 |

截图（SHA-256 前 16 位）：默认 `cebe353b04e5701f`、`-fixed` `8868ae64686fec44`、`-fixed-research` `fcf1f7153d61e87e`、`-fixed-signals-off` `a4c15881c4360b81`、`-fixed-signallimit2` `01ad68e3372817db`，文件名分别是 `8.1-<变体>-full.png` 与同前缀的 `-panel-*.png` 面板局部。

结论（对应 8.1 的三条验证要求）：

1. **不突破上限**：五个变体的线 / 框 / 标签都在预算内（默认与两个固定变体 208/10/120，上限 120；研究变体把标签预算压到 12，画到 262/22/12 就停在 12），`capped` 恒为 0，没有出现 `runtime.error("P5000: drawing registry or drawing budget mismatch")`，也没有「信号受限」以外的运行中断。
2. **超限只停止信号确认**：`-fixed-signallimit2` 把 `signalLimit` 压到 2，D1 只记 2 条并出现 1 次受限、1 次丢弃，MACD 前缀仍推进到 4965/20000，形态侧（OHLC / 结构 / 层校验 / F-P-S-L0-Z / 走势 / 走势标签）与 `-fixed` 基线逐字段相同，说明信号层封顶没有回头影响形态。
3. **信号关闭只清空信号区**：`-fixed-signals-off` 的 MACD 前缀、信号校验值、D1/D2/D3、标记计数全为 0，而形态侧与基线逐字段相同（含层校验 381503509），确认信号区与形态核解耦。

另：`-fixed-signallimit2` 面板最后一行「标记 买1/卖…」被图表右边界截断，卖计数未读到；该行不影响上面三条结论，但复跑时应把图表调宽或改成两列表格再读全。

上表记录的是**重钉前**的一次运行：`-fixed` 把起点钉在 2024-08-31 00:00 UTC，比默认近期窗口的实际首根（04:00）早一根 K 线，因此层校验、OHLC 校验与 MACD 前缀计数都与默认窗口差一格。该差异已在同日复跑中消除，见下一节；上表固定变体的四行读数与脚本哈希均被下一节取代，仅作为「旧钉值」留档。

### 2026-12-12 任务 8.1 复跑：固定起点重钉 04:00 UTC 后四个固定变体重跑（完成，取代上表固定变体四行）

生成器 `fixedWindow` 的 `requestedStart` 由 `1725062400000`（00:00）改为 `1725076800000`（04:00），重生成后默认变体字节不变（`cae09dbe…`），四个固定变体全部换哈希。按同一流程（粘贴前 `Cmd+A`→`Cmd+C` 回读编辑器全文并与文件比哈希，确认逐字节一致后才点「添加到图表」）逐个重跑，每次只留一个 P5000 实例。

| 变体 | 脚本 SHA-256 | 接收 | 起点 → 终点（UTC） | OHLC / 结构 / CORE | F/P/S/L0/Z | 峰值 K/S待定/Z历史/Z来源 | 图形 线/框/标签（上限） | 走势 L1/L2/L3 · Z2/Z3 · capped | 层峰值 成员/历史/来源 | 层校验 | 走势标签 盘整/上涨/下跌/含扩展/待定 | MACD 前缀/容量 · 峰值 · 回收 · 信号校验 | 背驰 D1/D2/D3 · 受限 · 丢弃 · recent/memos/waits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `-fixed` | `6ebacf13…` | 4999/5000 · 普通 · 固定 | 2024-08-31 04:00 → 2026-12-12 08:00 | 566592708 / 820020798 / `7bea4f3a` | 1677/367/52/52/9 | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 20/0/3 | 963060910 | 5 · 1/0/0/3/1 | 4964/20000 · 4964 · 0 · 72721975 | 10/0/0 · 0 · 0 · 6/8/1 |
| `-fixed-research` | `61a77c7c…` | 4999/5000 · 研究 · 固定 | 2024-08-31 04:00 → 2026-12-12 08:00 | 566592708 / 820020798 / `7bea4f3a` | 1677/367/52/52/9 | 4/26/8/8 | 262/22/12（12） | 4/0/0 · 1/0 · 0 | 20/0/3 | 963060910 | 1 · 0/0/0/0/1 | 4964/20000 · 4964 · 0 · 72721975 | 10/0/0 · 0 · 0 · 6/8/1 |
| `-fixed-signals-off` | `8c9d5a65…` | 4999/5000 · 普通 · 固定 | 2024-08-31 04:00 → 2026-12-12 08:00 | 566592708 / 820020798 / `7bea4f3a` | 1677/367/52/52/9 | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 20/0/3 | 963060910 | 5 · 1/0/0/3/1 | 0/20000 · 0 · 0 · 0 | 0/0/0 · 0 · 0 · 0/0/0 |
| `-fixed-signallimit2` | `aee1e6ec…` | 4999/5000 · 普通 · 固定 | 2024-08-31 04:00 → 2026-12-12 08:00 | 566592708 / 820020798 / `7bea4f3a` | 1677/367/52/52/9 | 4/26/8/8 | 208/10/120（120） | 4/0/0 · 1/0 · 0 | 20/0/3 | 963060910 | 5 · 1/0/0/3/1 | 4964/20000 · 4964 · 0 · 104277288 | 2/0/0 · 1 · 1 · 6/3/0 |

截图（SHA-256 前 16 位，全部为 `8.1b-<变体>-0400-*.png`）：`-fixed` `6911ad09da274f39`、`-fixed-research` `ee1670a55bd44a73`、`-fixed-signals-off` `9f150f34505d3720`、`-fixed-signallimit2` `3a38b0475197ff58`。

重钉后的对齐结果：

1. **与默认窗口逐字段一致**：`-fixed` 的接收根数（4999/5000）、时间区间（04:00 → 08:00）、OHLC 校验 566592708、结构校验 820020798、层校验 963060910、F/P/S/L0/Z（1677/367/52/52/9）、峰值（4/26/8/8）、图形（208/10/120）、走势（4/0/0 · 1/0 · 0）、走势标签（5 · 1/0/0/3/1）、MACD 前缀 4964、信号校验 72721975、背驰 10/0/0 与默认变体**全部相同**；唯一差异是 MACD 容量 20000 对 10000，属变体设计（固定变体用 `sampleLimit`，默认用 `2 × initialBars`）。
2. **三条验收要求在新钉值下依旧成立**：`capped` 全 0、线/框/标签不破预算；`signalLimit=2` 时 D1 记满 2 条、受限 1、丢弃 1，形态侧与 `-fixed` 逐字段相同、信号校验值变为 104277288；信号关闭时信号区四项全 0，形态侧（含层校验 963060910）与 `-fixed` 逐字段相同。
3. **一处读数修正**：`-fixed-research` 把标签预算压到 12 后，走势标签只画得出 1 条（`1 · 0/0/0/0/1`），上一节表里记的 `5 · 1/0/0/3/1` 是误读（那一行与被覆盖的 `-fixed` 面板行同形）。线/框/标签 262/22/12 不变，仍卡在 12 这一预算上。
4. **仍未读全的一处**：`-fixed-signallimit2` 的最后一行「标记 买2/卖…」仍被图表下边界裁掉卖计数，与上一节同样处理——不影响结论，需要时可把面板改两列再读。

### 2026-12-13 任务 8.2 平台运行：六组固定窗口的信号加载与重载对照（完成）

本版 TradingView 桌面端（3.5.1）的数据窗口没有「导出图表数据」入口，六组窗口无法再产出 CSV 轨迹。因此把对照点放进面板：`tools/chanlun/build-signal-market-validation.mjs` 在原有两个校验流之外，于前缀 252／504／756／1008 各记一次 `(信号数, 信号校验A, 信号校验B, 事件校验A)`，再加一行「末信号」，把最后一条信号的 `类型@价格tick@确认时间` 直接写出来。检查点用 `gate.state.count` 判定（首版用 `window.count`，永远到不了 1008，读数恒为 0，已修正后重生成）。

信号校验是累计滚动校验，覆盖 `类型|层级|方向|价格tick|发生时间|确认时间|规则ID|依赖` 全字段；因此同一前缀上两次数值相同即表示该前缀之前的每条信号记录逐字段一致，`末信号` 行再给出一次可直读的类型、价格与确认时间。

每组做法：粘贴脚本 → 保存 → 添加到图表（首次加载，脚本内建窗口步进，每个确认 K 线消费一根冻结 K 线，即逐 K 回放）→ 读面板 → 右键「移除N个指标」→ 从已保存脚本重新添加（固定起点重载）→ 再读面板。六组均为先移除干净再添加，图表上只留一个同源校验指标，避免面板和数据窗口列重叠。

| 组别 | 脚本 SHA-256（前 8 位） | 面板 | 前缀 252（信号/A/B/事件A） | 504 | 756 | 1008 | 末信号 类型@价格tick@确认时间 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| BTCUSDT-60 | `706d8909` | PASS 1008 · P=78 S=13 L0=13 Z=1 | 0/0/0/744910228 | 0/0/0/319278912 | 0/0/0/313932063 | 1/317901223/191980919/357914871 | `third@8197100@1793419200000`（2026-10-31 04:00 UTC，81971.00） |
| BTCUSDT-240 | `91d52575` | PASS 1008 · P=66 S=13 L0=13 Z=2 | 0/0/0/160315061 | 0/0/0/869745405 | 0/0/0/446044241 | 1/481136542/251176553/437648117 | `third@7496797@1790164800000`（2026-09-23 12:00 UTC，74967.97） |
| BTCUSDT-D | `e9b160d7` | PASS 1008 · P=65 S=6 L0=6 Z=2 | 0/0/0/536171810 | 1/993853924/922340203/394631274 | 1/993853924/922340203/582617985 | 1/993853924/922340203/943726390 | `third@7450800@1748995200000`（2025-06-04 00:00 UTC，74508.00） |
| ETHUSDT-60 | `91379a69` | PASS 1008 · P=82 S=15 L0=15 Z=2 | 0/0/0/482319507 | 0/0/0/61581458 | 1/638621607/412434667/753546678 | 2/638987125/24254436/185200828 | `third@239155@1793368800000`（2026-10-30 14:00 UTC，2391.55） |
| ETHUSDT-240 | `dcb136d8` | PASS 1008 · P=72 S=9 L0=9 Z=2 | 0/0/0/510679475 | 0/0/0/605754823 | 1/380643645/59184804/151295498 | 1/380643645/59184804/185047572 | `third@235641@1789574400000`（2026-09-16 16:00 UTC，2356.41） |
| ETHUSDT-D | `16479e10` | PASS 1008 · P=75 S=8 L0=8 Z=1 | 0/0/0/707051940 | 0/0/0/485196210 | 0/0/0/913845175 | 0/0/0/102089188 | 无 |

截图存 `tmp/chanlun/platform-evidence/2026-12-12/8.2/`，命名 `<组>-load-full.png`／`<组>-load-panel.png`／`<组>-reload-full.png`／`<组>-reload-panel.png`。五组（BTC-60、BTC-240、BTC-D、ETH-240、ETH-D）加载与重载的面板区域截图 **逐像素相同**，SHA-256 分别为 `199fbe44…`、`686309eb…`、`81d09099…`、`77e5ec55…`、`bdda7c8f…`。ETH-60 重载后图表布局变化使面板整体位移，两轮截图哈希不同（`902751f4…` 对 `885cc82e…`），但六行数值与末信号逐项相同。

结论（对应 8.2 的三条要求）：

1. **加载**：六组都在各自冻结窗口上以固定起点 `2026-09-20`（1h）、`2026-05-17`（4h）、`2024-01-28`（日线）对齐，面板均读到 `PASS: M-<组>, 1008 input bars`，接收 1008 根、CORE `7bea4f3a` 不变，说明固定起点与冻结 OHLC 在同一张图上逐根对上。
2. **逐 K 回放**：脚本按窗口门控每根确认 K 线只消费一根冻结 K 线，`window.count` 与 `engine.morphology.inputCount` 每根相等（内建断言），因此检查点即回放到该前缀时的状态；四个检查点的信号校验随前缀单调累积，未出现回退或重复。
3. **固定起点重载**：五组两轮面板逐像素相同；ETH-60 位移后逐值相同。末信号行的类型（均为第三类买卖点 `third`）、价格 tick、确认时间在两轮一致，即重载后信号集合与字段未变。

范围与遗留：

- 本版无 CSV 导出，未生成逐根轨迹文件；上面的对照是前缀检查点加末信号，不是 1008 根逐行的 CSV 比对。若后续桌面端恢复导出，可用 `tools/chanlun/compare-signal-market-traces.mjs` 对两轮 CSV 逐前缀复核（比较工具与 3 项本地测试已就位）。
- ETH 日线窗口（2026-01-28 → 2026-11-01，1008 根）没有任何确认信号（信号数恒 0、末信号「无」），这一组的「信号类型／价格／时间」对照为空，只能核对结构计数与事件校验；其余五组至少各有一条信号。
- 面板位置随图表布局浮动，`ethusdt-60` 的重载截图需按内容比对；逐像素等值只在布局不变时成立。

### 2026-12-16 任务 5.2 平台运行：RT5.2 实时观测、固定起点重载与注入假设部件（完成）

在 TradingView 桌面端（chrome-devtools 控制用户账号，BTCUSDT 现货 1 分钟、布局「缠论压力独立验证」）完成三组验证。正式文件 `chanlun_original.pine` SHA-256 `3f2bd7e1…`、CORE `7bea4f3a…` 不变；本地 `node --test tools/chanlun/*.test.mjs` 160 项通过（新增注入验证 5 项）。

**1. RT5.2 自然行情实时观测（2026-12-16 02:02–03:18 UTC）**

- 脚本 `tmp/chanlun/signal-live-validation.pine`（`tools/chanlun/build-signal-live-validation.mjs` 生成，SHA-256 `15166711…`，195,987 字节；初始 2000 根、打开候选信号）。修复了此前的两个平台问题：`chan_runtime_signature` 原始文本超过 Pine 40960 字符上限（RE10000），改为两段滚动校验 `chan_live_fold`；参数名 `text` 与命名空间冲突（CE10150），改为 `sourceText`。
- 在 BTCUSDT 1 分钟图上从 02:02 UTC 连续运行到 03:18:26 UTC，每根实时 K 线读面板并留档（`tmp/chanlun/platform-evidence/2026-12-16/live52/readings.log`、`round01-start.png`、`stop-76of76-full.png`）。读数从 `收盘 4/4`（首条读数 02:06:46）单调到 `76/76`；全程无 FAIL；`已提交 5 · 重复 0`；`结构 L0 25→26 · L1中枢 6 · D1/D2/D3 5/0/0`；快照恒为 `5:930307516:412123570`（起点 12-14 16:43 UTC）。自然行情下候选出现／盘中消失始终 `false／false`，按用户决定停止空等并归档；PASS 待注入验证补足。

**2. 固定起点重载对照（2026-12-16 03:23 UTC）**

- 以同一 RT5.2 生成固定起点变体 `tmp/chanlun/signal-live-validation-fixed.pine`（SHA-256 `c4483a85…`，195,986 字节；`fixedStart=true`、`requestedStart=1797266580000`=2026-12-14 16:43:00 UTC）。
- 平台面板读到 `快照 5:930307516:412123570 · 固定起点 · 起点 12-14 16:43`、`结构 L0 26 · L1中枢 6 · D1/D2/D3 5/0/0`（`fixed-reload-full.png`）；日志输出完整 5 条记录（`fixed-reload-snapshot.log`，时间戳 2026-12-16T11:23:01.669+08:00）。本地按 `chan_signal_live_digest` 的 95 字符字母表与两段滚动公式对 5 条记录的 `id|type|layer|side|priceTicks|occurredAt|confirmedAt|ruleId|dependencies` 重算，摘要为 `5:930307516:412123570`，与在线面板快照一致；全部记录均为 `third|L1`、规则 `B-003/E-010`、3 个依赖。

**3. 注入假设部件实时脚本与逐字段重载对照（2026-12-16 03:47–04:19 UTC）**

- 新增 `tools/chanlun/build-signal-inject-validation.mjs` 与 5 项单测 `tools/chanlun/signal-inject-validation.test.mjs`。生成 `tmp/chanlun/signal-inject-validation.pine`（SHA-256 `1478b569…`，194,681 字节；CORE `7bea4f3a…`）。脚本在真实 tick 上用 `close >= 上一 tick close` 门控，在活动中心上构造 1～2 个连续假设 L0 部件（中心已有 `pendingLeave` 离开时只补不触核的回试部件；否则先补离开部件再不触核回试），仅当生产 `candidateParts.size()==0` 时注入候选预览路径；注入在 `signals.copy()` 的探针副本上阻断高层走势/中枢、只跑 L1 中枢与 D1 信号层，沿用生产 `chan_signal_candidates`、`chan_signal_allowed`、`chan_draw_put`，从不写回 `engine`／`analysisWindow`／`macd`／`signals`。压缩后通过 Pine 编译（未再触发 CE10117）。
- 平台运行：BTCUSDT 现货 1 分钟、初始 2000 根，起点 2026-12-14 18:28 UTC。首屏 `盘中 10 tick · 收盘 0 · 出现 true · 消失 true · 注入 true · 本根 1买/0`，`已提交 0 · 重复 0 · 证据 升至 1/0 @44797.03 → 降至 0/0 @44797.03`，`L0 26 · L1 6 · D 5/0/0`，快照 `5:591028204:686949816 · 实时 · 12-14 18:28`（`inject-check.png`、`inject-progress-0354.png`、`inject-progress-0402.png`）。04:17:00.441 UTC（日志本地时间 12:17:00.441+08:00）达到 30 根收盘并输出 `RT5.2 PASS | closed=30 | 候选出现与盘中消失 | 收盘无重复提交 | 证据 升至 1/0 @44797.03 → 降至 0/0 @44797.03 | CORE 7bea4f3a`，同帧输出 `RT5.2 在线完整记录 | 起点 2026-12-14 18:28 | 摘要 5:591028204:686949816` 与 5 条完整记录（`inject-pass-full.png`、`inject-online-log.txt`）。
- 逐字段重载：用同起点固定变体 `tmp/chanlun/signal-live-validation-fixed-1828.pine`（从 RT5.2 基脚本改 `fixedStart=true`、`requestedStart=1797272880000`=2026-12-14T18:28:00Z；SHA-256 `4cac9300…`，195,986 字节）在 04:19:24 UTC 输出 `RT5.2 固定重载快照 | 起点 2026-12-14 18:28 | 摘要 5:591028204:686949816 | CORE 7bea4f3a` 与 5 条完整记录（`fixed1828-reload-log.txt`、`fixed1828-reload-full.png`，面板 `快照 5:591028204:686949816 · 固定起点 · 起点 12-14 18:28`）。本地比较报告 `inject-vs-fixed1828-compare.txt`：两侧记录数 5、数组逐字节相同、按 `chan_signal_live_digest` 重算均为 `5:591028204:686949816`，每条字段（id/type/layer/side/priceTicks/occurredAt/confirmedAt/ruleId/3 个 dependencies）全部相同。重载面板在 04:19 显示 `L0 27 · L1 6 · D 5/0/0`，为实时 PASS 后又推进两根 K 线所致，不影响 5 条已提交信号的逐字段一致。
- 结论：BTC 1 分钟真实 tick 上观测到候选出现与盘中消失；收盘只提交一次（重复 0、未收盘不提交、新信号确认时刻等于上一根收盘）；固定起点重载与在线结果逐字段一致（含依赖字段）。任务 5.2 完成。
