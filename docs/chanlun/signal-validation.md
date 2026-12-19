# 信号阶段验证（变更 add-chanlun-divergence-signals）

本页随各任务组增补。规则文字见 [rules.md](rules.md#md／b：macd-面积背驰与买卖点)，来源见 [sources.md](sources.md)。

## 第 3 组：MACD 前缀和与段面积（任务 3.1、3.2）

**状态（2026-11-12）**：同核验证脚本已在 TradingView（BTCUSDT 1 小时，25112 根）PASS，任务 3.1、3.2 已勾选。该结果由助手在 Claude 应用内置浏览器中、用用户自己的 TradingView 账号读取，不是用户回传；证据见 `tmp/chanlun/macd-platform-results.json` 与 `tmp/chanlun/macd-btcusdt-60-pass.jpg`（截图里开头的 `PASS: MACD,` 被指标标题盖住，PASS 由绿色文字判断）。**`chanlun_original.pine` 本身尚未在平台加载**：SIGNALS 区段随验证脚本编译通过，但新增的输入、`chan_macd_push` 调用和研究视图状态行还没在正式指标里验证。

### 代码位置

- `chanlun_original.pine` 新增 `// BEGIN CHANLUN SIGNALS` … `// END CHANLUN SIGNALS` 区段（CORE 之后、RENDERER 之前）。CORE 的 SHA-256 与本变更前一致：`7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`。
- 区段内容：`ChanMacd`（EMA 状态与五个前缀数组）、`chan_macd_peek`（预览，不改状态）、`chan_macd_push`（只收更晚的已收盘 K 线）、`chan_macd_area`（二分查找 + 前缀差）。没有用 `bar_index` 偏移。
- 正式入口：输入组“MACD（信号阶段）”（12／26／9），与分析窗口同一道门，只在 `barstate.isconfirmed` 追加；目前只在研究视图的状态栏显示“MACD前缀 已存/容量”，尚无任何信号读取它。

### 预算

| 项 | 上限 |
| --- | --- |
| 每个数组 | 容量 ≤ 100,000（固定起点取样本上限，最大 100,000；默认窗口 2×初始根数，最大 10,000） |
| 数组个数 | 5（time、cumPos、cumNeg、dif、dea） |
| 回收 | 满后每进一根丢最旧一根；被丢弃的区间面积不可用 |

### 验证

```bash
node tools/chanlun/build-macd-validation.mjs
node --test tools/chanlun/macd-validation.test.mjs
```

生成 `tmp/chanlun/macd-validation.pine` 及清单。在 TradingView 新建指标粘贴该脚本，加载到至少 150 根已收盘 K 线的图表，预期右上显示 `PASS: MACD, …`。内容：

1. 手算用例（`tests/fixtures/chanlun/macd/cases.json`）：EMA 递推（按平台 `ta.ema`：前 length−1 个为 na、第 length 个取简单平均作种子）、重复／更早时间被拒、预览不改状态；带符号面积、预热、仅预热、回收四组共 22 个查询。
2. 19 个独立信号样例的全部 A／C 段（26 个不同区间）：在终点所在 K 线收盘时和全部写入后各查一次，结果必须一致，且与样例记录的 `areaUnits`（含 null＝不可用）一致。
3. 实盘部分：12/26/9 与 5/35/5 两套参数逐根对照内置 `ta.macd`（dif、dea、hist 容差 1e-9，且 na 的位置必须相同）；120 个确定性随机区间（五分之四落在保留窗口内、含落在两根 K 线之间的端点，五分之一伸向已回收的历史）与对内置柱值的朴素累加比较，要求至少 60 个可用、5 个不可用，并核对回收计数。

本地测试用一份逐行对应的 JS 模型（只用来提前发现逻辑错误，不代替平台）核对了 1、2，并与随机数据的朴素扫描对照；`node --test tools/chanlun/*.test.mjs` 共 115 项通过。

### 平台结果与过程

- 第一次运行 FAIL（`LIVE/builtin-na bar=0`）：我最初让 EMA 首值取源值，而 `ta.macd` 在第 slow−1 根之前是 na。探针实测 macd 自第 25 根、signal 与 hist 自第 33 根有值，据此改为 SMA 种子起算。
- 第二次 PASS 但探测全部落在已回收区域（0 可用 / 120 不可用），面积数值没有真正比对；改为大部分探测落在保留窗口内并要求至少 60 个可用后，结果为 `25112 bars vs ta.macd, 120 probes (96 available / 24 unavailable), recycled 24077, worst gap 0.0000000001019`。
- 平台上粘贴的是生成文件去掉注释和空行的版本（421 行、字符和与本地一致），代码与生成文件相同。

证据登记到 [validation.md](validation.md) 的验收矩阵留待第 3 组确认后一并处理。

## 第 4 组：背驰判定（任务 4.1、4.2）

**状态（2026-11-12）**：同核验证脚本 `tmp/chanlun/divergence-validation.pine` 在 TradingView 一次 PASS：19 个样例、154 个前缀、7 个信号 / 22 条未成立记录逐前缀一致。读取方式同第 3 组（助手在内置浏览器里、用用户自己的账号），证据见 `tmp/chanlun/divergence-platform-results.json` 与 `tmp/chanlun/divergence-btcusdt-60-pass.jpg`。**`chanlun_original.pine` 本身仍未在平台加载**（新增的信号运行时变量、逐部件调用、研究视图状态行未经平台编译）。

### 4.1 只读接入

- 形态 CORE **逐字节不变**（SHA-256 仍为 `7bea4f3a…`），所以此前登记的 K/F/P/S、N、Z、T4、W8、G3、B5、D4 等共享内核平台 PASS 的 CORE 部分仍然对应同一份源码；这次**没有**重跑那些脚本，本地 `tools/chanlun/*.test.mjs` 121 项通过。
- 新区段 `// BEGIN CHANLUN DIVERGENCE`（在 SIGNALS 之后、RENDERER 之前）。它在自己的镜像栈上调用 CORE 的 `chan_stack_step`（与引擎用的是同一个函数），逐部件读取 Z／R 状态，不向任何 CORE 状态赋值；测试检查了这一点。
- 同批顺序：L0 → Z1 → R1 → D1 → Z2 → R2 → D2 → Z3 → R3 → D3，由 `chan_signal_part` 一个函数定义。
- 正式入口：每个确认部件之后、MACD 已追加当根柱之后调用 `chan_signal_part`；研究视图状态栏显示 D1/D2/D3 信号数。目前只有趋势背驰（第一类点）与盘整背驰点两种类型，第二、三类点在第 5 组。
- 代价：镜像栈让中枢／走势状态多保存一份（有界，与引擎同预算）。

### 4.2 判定

- 触发：某层某个部件成为本层中枢的待定离开部件（E-010 的 `pendingLeave`）时判一次。中枢集取 R 已跟踪的中枢，加上尚未被 R 跟踪的活动中枢。
- 趋势背驰（D-002）：中枢集至少 2 个，前一中枢同向关闭且新旧中枢严格分离，C 与走势同向；A 取前一中枢离开部件到新中枢首个形成部件之前的部件链。
- 盘整背驰（D-003）：中枢集恰为 1 个；进入段是首个形成部件之前的那个部件，在中枢形成时记下。
- 硬条件按固定顺序判：C 终点严格越过 A 的范围极值 → 两段面积都可用 → C 面积严格小于 A；不成立时记录原因（`not-new-extreme`、`area-unavailable`、`area-not-smaller`），无进入段记 `no-entry-segment`，方向相反记 `no-same-direction-entry`。每个中枢至多一个背驰类信号。
- 样例范围：只比对 `first` 与 `consolidation-divergence-point` 两类；样例里的第二、三类点要到第 5 组才有实现。

## 第 5 组：买卖点与预览（任务 5.1、5.2）

**状态（2026-11-13）**：任务 5.1 已勾选：同核验证脚本在 TradingView（BTCUSDT 1 小时）PASS，19 个样例、154 个前缀、25 个信号 / 28 条未成立记录逐前缀一致，含预览、重复、重载、预览部件转换检查。读取方式同前（用户把脚本粘进 Pine 编辑器，助手点击更新并读图），证据见 `tmp/chanlun/divergence-platform-results.json` 与 `tmp/chanlun/divergence-btcusdt-60-pass.jpg`（开头的 `PASS: D5,` 被指标标题盖住，由绿色文字和其余各行判断）。**任务 5.2 未勾选**：`chanlun_original.pine` 本身仍未在平台加载，BTC 1 分钟实盘观测未做。本地 `tools/chanlun/*.test.mjs` 共 121 项通过。

首次粘贴平台报编译错误 `Could not find function … 'chan_normalization_new'`：生成器算 CORE 依赖时没把验证代码自身算进去。已修生成器并加测试（脚本里用到的每个 `chan_*` 函数和 `Chan*` 类型都必须在脚本中定义），重新生成后一次通过。

### 5.1 第二、三类买卖点

- 第三类（B-003）：取 Z 关闭事件，回抽部件完全在核心上方为买点、下方为卖点，价格为回抽部件终点，依赖为中枢、离开部件、回抽部件。回抽部件的低点（高点）恰等于核心边界时记一条 `touch-edge` 未成立记录，不出信号。
- 第二类（B-002）：第一类提交后，取其后第二个同向部件 r2，终点价不越过第一类价格（相等不算越过）才出信号，依赖为第一类信号 ID、r1、r2；越过则记 `breaks-first-class-price`，此后不再找。
- 同批顺序（B-005）：同一部件上先第一类／盘整背驰点，再第二类，最后第三类；`sig-second-third-coincide` 检查了第二类在第三类之前。
- 同核验证脚本改为比对全部四类信号：19 个样例、154 个前缀、25 个信号、28 条未成立记录（原因含 `breaks-first-class-price`、`touch-edge`）。

### 5.2 预览与重载一致性

- `chan_signal_candidates` 与 `chan_macd_preview` 是纯函数：在副本上走一遍判定，已提交的信号运行时和 MACD 序列只读。`chan_signal_preview_parts` 把开盘 K 线上的假设线段在标准化状态的副本上转成部件，假设线段本身也先复制。
- 样例驱动对每个前缀检查：预览结果等于之后确认的结果；预览后引擎的输入计数、信号数不变（隔离）；同一部件再次收盘不产生第二次提交（重复）；整段重放得到与逐前缀在线完全相同的信号与记录（重载）；另用两个合成假设线段检查转换函数。
- 正式入口：输入项“研究：显示候选信号（实时预览，未收盘K线）”，**默认关闭**，打开后在最后一根未收盘 K 线上画空心候选标记，收盘不成立即消失。实盘路径（假设线段取自引擎预览）只在打开该项时执行，目前未经平台运行。
- **实盘观测（2026-12-16 完成）**：BTC 1 分钟图上由注入假设部件的实时脚本驱动真实预览路径，观测到候选出现与盘中消失、收盘只提交一次，固定起点重载与在线结果逐字段一致；详见下文「5.2 平台运行记录（2026-12-16，注入假设部件与逐字段重载对照）」。

### 5.2 实时验收脚本 RT5.2（2026-12-14 平台试跑，2026-12-16 平台运行完成）

`node tools/chanlun/build-signal-live-validation.mjs` 生成 `tmp/chanlun/signal-live-validation.pine`（SHA-256 `12334a077297f873bfbeb92e4383f2ca027f59d97a2b1b1863c1971e96dfb499`，192,916 字节；CORE `7bea4f3a…` 不变，正式文件 `3f2bd7e1…`）。沿用 RT8.3（`build-live-validation.mjs`）的模式：只读绘图注册表与信号运行时，不写回任何生产状态。与正式指标只差三处设置：初始根数 2000、打开“显示候选信号”，以及下面的窗口下限门控。候选绘制不受研究视图门控，故视图保持默认“普通”，把标签预算留给候选。

**观测窗口（2026-12-14 修正）**：初版把初始根数设为 300，平台实测证明这个窗口没有任何信号候选的可能——BTC 1 分钟 330 根只产出确认笔 24、确认线段 2、L0 部件 2、L1 中枢 0。信号候选必须先有中枢，而中枢至少需要三个确认线段，故 300 根窗口下候选在结构上不可能出现，“候选出现／盘中消失”永远无法满足。现将默认窗口改为 2000 根，并在 `liveReady` 上加 `initialBars >= 1500` 下限门控，防止在过窄窗口里空等。面板新增第 4 行输出 `结构 L0 n · L1中枢 m`，中枢为 0 时直接显示“中枢未成，候选不可能出现”，避免把空观测窗口误读成通过。

**两个已知挤占风险（重跑前先看这里）**：

1. **标签预算**。候选标签走 `chan_draw_put`，注册表标签上限取 `labelBudget`（默认 120，`max_labels_count = 500`）。2000 根图上的分型／笔端／线段确认／特征等已确认标签会持续占位，`chan_draw_put` 每写一个新对象先按类别淘汰最旧的，候选的 `groupLimit` 只有 8，通常能挤进去；但若面板第 2 行长期显示 `本根最高 0 买 / 0 卖` 而第 4 行中枢非零，需先怀疑候选标签被同帧淘汰而非候选不存在。
2. **候选只在未收盘 bar 上绘制**（`not barstate.isconfirmed`，见 `chanlun_original.pine` 的候选区段），而 `liveWatch` 也要求未收盘。两者一致，但如果 2000 根窗口的首屏刚好停在已收盘位置，需等下一个 tick 才有候选。

每根实时 K 线上：

- 每 tick 比对 `chan_signal_live_state`（三层 count／signals.size／lastOrdinal／blocked／dropped、最后 ID，加形态签名、窗口签名、MACD 前缀尺寸与回收数）。同一未收盘 bar 内该状态变化即 FAIL。
- 从绘图注册表读 `D-candidate-buy`／`D-candidate-sell` 的空心候选标签（生产末根投影本帧写入的对象），逐 tick 求差集，记录候选出现、盘中消失与移动；标签不存在、同帧重复或 `touched` 不是本帧即 FAIL。
- 收盘时取三层已提交信号的全部 ID 与记录：同一 ID 两次即 FAIL；新提交信号的 `confirmedAt` 必须等于本条 K 线时间；最后一次盘中 tick 已不在候选集合里的 ID 若在收盘被提交即 FAIL；层计数与保留记录数必须相等。
- 下一根开盘比对上一根收盘后的状态签名，验证逐 K 推进的衔接。
- PASS 条件：至少 30 根有两 tick 以上的收盘、候选出现过且盘中消失过、其余检查无失败；面板显示 `RT5.2 PASS`，日志打一行带候选 ID 的证据。

未覆盖（2026-12-16 已补齐，见下一节「5.2 平台运行记录」）：在线结果与固定起点重载的逐字段对照仍需另做。**已覆盖的部分**：任务 8.2（2026-12-13）用 `build-signal-market-validation.mjs` 在六组固定窗口上做过「加载 → 移除 → 从已保存脚本重新添加」的两轮对照，前缀 252／504／756／1008 的 `(信号数, 信号校验A, 信号校验B, 事件校验A)` 与「末信号」行两轮一致，五组面板逐像素相同（明细见 [validation.md](validation.md#2026-12-13-任务-82-平台运行六组固定窗口的信号加载与重载对照完成)）。**但那一轮的两侧都是冻结回放**：脚本按窗口门控每根确认 K 线只消费一根冻结 K 线，因此它证明的是「同一冻结窗口重放可复现」，不是「实时累积结果与固定起点重放一致」。剩下要补的是后者：先在实时图上让 RT5.2 累积出若干已提交信号，再用同一起点固定窗口重放一遍，比对信号集合与全字段。校验值机制可直接复用（信号校验覆盖 `类型|层级|方向|价格tick|发生时间|确认时间|规则ID|依赖`）。

### 5.2 平台试跑记录（2026-12-14，300 根窗口）

旧版脚本（`c10afeef…`，191,858 字节）以图例名 `RT5.2b` 挂到 BTC 1 分钟图后连续观测约 32 分钟、39 轮采样，结果为：

| 观察项 | 读数 | 判定 |
| --- | --- | --- |
| 面板首行 | `RT5.2 等待实时候选证据`，全程无 FAIL | 隔离判定生效，旧缺陷已修 |
| 收盘计数 | `1/1` 单调递增至 `33/33`（越过 PASS 门槛 30） | 收盘路径正常推进，未误判 |
| 盘中 tick | 每根 1～24 tick，跨 K 线归零 | 跨 bar 隔离成立 |
| 已提交／重复 | `0 · 0` | 无重复提交 |
| 候选出现／盘中消失 | 全程 `false · false` | **未达成** |
| 图表结构 | 确认笔 24、线段 2、L0 2、L1 中枢 0 | 无中枢，候选不可能出现 |

18:57 后图表被切换为季节性图，面板消失，观测终止；此前 33 根收盘的两 tick 门槛已满足，唯一缺口是候选证据。

结论：隔离与收盘唯一提交两项在实际 tick 上成立；候选出现与消失受窗口过窄限制而不可达，属脚本配置缺陷而非内核缺陷。证据见 `tmp/chanlun/platform-evidence/2026-12-14/live52/`（含 `first-success-收盘1of1.png`、`close-progress-round{3,8,15,22,25}.png`）。任务 5.2 保持未完成，待 2000 根窗口重跑。

### 5.2 平台运行记录（2026-12-16，注入假设部件与逐字段重载对照）

**RT5.2 自然行情（02:02–03:18 UTC）**：`tmp/chanlun/signal-live-validation.pine`（SHA-256 `15166711…`，195,987 字节，CORE `7bea4f3a…`）在 BTCUSDT 现货 1 分钟、初始 2000 根上运行；修复 `chan_runtime_signature` 超 40960 字符上限（改为 `chan_live_fold` 两段滚动校验）与参数名 `text` 冲突（改 `sourceText`）后编译通过。读数 `收盘 4/4 → 76/76`，全程无 FAIL，`已提交 5 · 重复 0`，结构 `L0 25→26 · L1 6 · D 5/0/0`，快照恒为 `5:930307516:412123570`（起点 12-14 16:43）；自然行情候选出现／盘中消失始终 `false／false`，按用户决定停止空等并归档。

**固定起点重载（03:23 UTC）**：`tmp/chanlun/signal-live-validation-fixed.pine`（SHA-256 `c4483a85…`，195,986 字节，`fixedStart=true`、`requestedStart=1797266580000`=2026-12-14 16:43 UTC）面板读到 `快照 5:930307516:412123570 · 固定起点 · 起点 12-14 16:43`、结构 `L0 26 · L1 6 · D 5/0/0`；日志 `fixed-reload-snapshot.log` 输出 5 条完整记录，本地按 `chan_signal_live_digest` 字母表与滚动公式重算摘要为 `5:930307516:412123570`，与在线面板快照一致。

**注入假设部件实时脚本**：新增 `tools/chanlun/build-signal-inject-validation.mjs`（生成 `tmp/chanlun/signal-inject-validation.pine`，SHA-256 `1478b569…`，194,681 字节；CORE `7bea4f3a…`）与 `tools/chanlun/signal-inject-validation.test.mjs` 5 项单测。脚本用真实 tick 的 `close >= 上一 tick close` 门控，在活动中心上构造 1～2 个连续假设 L0 部件（已有 `pendingLeave` 时只补不触核回试；否则补离开＋不触核回试），只在 `candidateParts.size()==0` 时注入生产候选预览路径；探针使用 `signals.copy()`，阻断高层走势/中枢、只跑 L1 中枢与 D1 信号层，不写回任何生产状态，沿用生产 `chan_signal_candidates` 与 `chan_draw_put`。平台 BTCUSDT 1 分钟、起点 2026-12-14 18:28 UTC：首屏 `盘中 10 tick · 收盘 0 · 出现 true · 消失 true · 注入 true · 本根 1买/0`，证据 `升至 1/0 @44797.03 → 降至 0/0 @44797.03`，`已提交 0 · 重复 0`，快照 `5:591028204:686949816 · 实时 · 12-14 18:28`；04:17:00.441 UTC 达到 30 根收盘并输出 `RT5.2 PASS | closed=30 | 候选出现与盘中消失 | 收盘无重复提交 | 证据 升至 1/0 @44797.03 → 降至 0/0 @44797.03 | CORE 7bea4f3a` 与 `RT5.2 在线完整记录 | 起点 2026-12-14 18:28 | 摘要 5:591028204:686949816`（5 条完整记录）。

**逐字段重载对照（04:19 UTC）**：从 RT5.2 基脚本生成 `tmp/chanlun/signal-live-validation-fixed-1828.pine`（SHA-256 `4cac9300…`，195,986 字节，`requestedStart=1797272880000`=2026-12-14T18:28:00Z），平台日志 `RT5.2 固定重载快照 | 起点 2026-12-14 18:28 | 摘要 5:591028204:686949816 | CORE 7bea4f3a` 与在线完整记录一致；`inject-vs-fixed1828-compare.txt` 逐字段比较 5 条记录数组完全相同（id/type/layer/side/priceTicks/occurredAt/confirmedAt/ruleId/3 个 dependencies），重算摘要两侧同为 `5:591028204:686949816`。

证据目录：`tmp/chanlun/platform-evidence/2026-12-16/live52/`（`readings.log`、`round01-start.png`、`stop-76of76-full.png`、`fixed-reload-full.png`、`fixed-reload-snapshot.log`、`inject-check.png`、`inject-progress-0354.png`、`inject-progress-0402.png`、`inject-pass-full.png`、`inject-online-log.txt`、`fixed1828-reload-full.png`、`fixed1828-reload-log.txt`、`inject-vs-fixed1828-compare.txt`）。本地 `node --test tools/chanlun/*.test.mjs` 160 项通过。据此可勾选任务 5.2。


### 需要在平台做的两件事

1. 运行 `tmp/chanlun/divergence-validation.pine`（用 `node tools/chanlun/build-divergence-validation.mjs` 生成）。预期右上显示 `PASS: D5, 19 fixtures, …`，出错会显示 `FAIL: <样例>/prefix-N/…`。
2. 加载 `chanlun_original.pine`（整份，约 2800 行），确认编译通过、右上面板正常；研究视图的状态栏应有“MACD前缀”和“背驰信号 D1/D2/D3”两行。再在 BTC 1 分钟图上打开候选信号开关观察。

## 第 6 组：显示与提醒（任务 6.1～6.3）

**状态（2026-12-10）**：代码、本地检查和文档完成；**正式指标已在平台编译并出图，实图已归档，标记数与信号数核对一致；任务 6.1、6.2、6.3 已勾选**。本地 `tools/chanlun/*.test.mjs` 共 132 项通过（新增 `signal-display.test.mjs` 11 项）。

平台读取方式同前：用户把脚本粘进 Pine 编辑器，助手点击更新并读图。过程记录：

- 首次编译报错 `"text" cannot be used as a variable or function name (CE10150)`：研究视图面积对比里的局部变量 `text` 与内置命名空间冲突。改名为 `compareText`，并新增测试禁止显示块里出现与 Pine 内置命名空间同名的变量或参数。另有 `low`、`high` 被遮蔽的两条警告，早已存在，与本组无关。
- 修正后 2966 行整份文件编译通过，无运行时错误，新增的“买卖点（信号阶段）”“提醒（信号阶段）”设置和研究视图选项都在。
- BTCUSDT 1 小时图（`BINANCE:BTCUSDT`，默认窗口 4999 根，起点 2026-04-18 20:00 UTC），研究视图状态栏 `背驰信号 D1/D2/D3：10/0/0`、`MACD前缀 4964/10000`，面板结构计数与第 5 组一致（分型 1793、笔 388、线段 63）。
- **普通视图**（[signals-normal-btcusdt-60.jpg](../../tmp/chanlun/signals-normal-btcusdt-60.jpg)）：在 3 个月范围内看到两个实心标记——绿色“L1 盘背买”（价格下方向上指）和一个红色的“三卖”标记（价格上方向下指）；它被相邻的 P#372 笔编号压住了一部分，我只能确认“三卖”二字，层级数字在截图里看不清，所以这里不写层级——这也是标签密度的一个实例：端点附近结构编号与买卖点标记会重叠。结构编号 P#／S# 仍是无底色的彩色文字，两类标记一眼可分。普通视图不画比较线。
- **研究视图**（[signals-research-btcusdt-60.jpg](../../tmp/chanlun/signals-research-btcusdt-60.jpg)、[放大图](../../tmp/chanlun/signals-research-btcusdt-60-zoom.png)）：同一个“L1 盘背买”多出一条虚线，连接 A 段与 C 段端点极值，并标出“…C面积 2605.11”。
- **候选**：1 分钟图上开着候选开关，约 14 分钟没有候选出现（见 validation.md），所以空心候选的实图没有拍到。

**逐个核对（2026-11-13 补做）**：研究状态栏新增 `买卖点标记 买x / 卖y`，直接数绘图注册表里 `D-signal-buy`／`D-signal-sell` 的标签数。重新粘贴 2967 行版本、同一数据（BTCUSDT 1 小时，起点 2026-04-18 22:00 UTC，4999 根）读到 `背驰信号 D1/D2/D3：10/0/0` 与 `买卖点标记 买5 / 卖5`（[截图](../../tmp/chanlun/signals-marks-count-btcusdt-60.jpg)、[读数放大](../../tmp/chanlun/signals-marks-count-zoom.png)）。5＋5＝10，等于 D1 信号数，所以每个确认信号在注册表里恰有一个标记，没有多也没有少。同一时刻标签总数 `标签 120` 已满（全局上限），这 10 个买卖点标记仍全部留着，说明标签预算吃紧时买卖点标记确实被保护。这是注册表层面的核对；屏幕上我另外在 1 小时图上翻看并确认了其中 5 个（9 月 8 日左右盘背卖、9 月 24 日左右三买、10 月 16 日三卖、10 月 30 日左右盘背买、11 月 2 日左右三卖），其余 5 个在更早的历史里，没有逐个在屏幕上找到，原因是 TradingView 往前翻需要边翻边加载历史，我的截图经常落后一步，状态栏面板又盖住图的右上部分。操作中还试了“All”“6M”范围按钮，它们会同时改变图表周期，导致指标换周期重算，已切回 1 小时，数据没有影响。

### 6.1 标记、研究视图与设置

- CORE、SIGNALS、DIVERGENCE 三个区段与 D5 平台 PASS 时的版本**逐字节相同**（测试里钉死哈希），所以 D5 的结论仍对应这份源码。本组只改了 RENDERER 区段与图表调度部分。
- 买卖点标记走统一绘图注册表：类别 `D-signal-buy`／`D-signal-sell` 是实心带箭头标签（文字“层级＋类型＋买／卖”），候选 `D-candidate-buy`／`-sell` 是空心；结构编号仍是无底色的彩色文字。全局标签预算收紧时，买卖点标记最后才被淘汰。
- 设置分组：“买卖点（信号阶段）”（总开关、显示、L1／L2／L3、四种类型、买卖点颜色）与“提醒（信号阶段）”；研究视图新增“显示面积对比与比较段”“显示未成立原因”。默认值：计算与显示开启，未成立原因、候选、提醒关闭。
- 研究视图的面积对比：每个背驰类信号画 A、C 两段端点极值的连线，中点标“A面积／C面积”。未成立原因按原因文字标在对应位置，不触发提醒。
- **没有实现的**：规则 D-004 的其余研究标签（B 段黄白线回拉零轴、C 段黄白线极值是否超过 A、C 终点是否越过 Zk 已归属部件极值、提交后 Zk 的后续走向）；区间套只在悬浮提示里写“可用低级别区间套细化”。这些需要保存 DIF／DEA 极值与后续走向，超出本任务验证的范围，待用户决定是否另做。

### 6.2 提醒

- 用 `alert(..., alert.freq_all)`，每个信号一条；只在“已确认帧里、实时行情、层级与类型两个开关都开着”时调用。候选、未成立记录、历史 K 线都不调用。同一根 K 线确认多个信号时，各自过滤后每个发一条。
- 本地静态检查（`signal-display.test.mjs`：全文只有一个 `alert(`，位置、守卫和消息字段）已通过。
- **平台（2026-12-10）**：布局「缠论信号验收」、BINANCE:BTCUSDT 1 分钟、「任何 alert() 函数调用」。日志 8 条与面板买卖点标记买 5／卖 3 一一对应；每条本地触发时刻 = 确认 UTC + 8h；信号 ID 不重复。归档 `tmp/chanlun/signal-market-evidence/btcusdt-1m-alert-log-20261210.json`，细节见 [validation.md](validation.md#2026-12-10-任务-62提醒日志与确认信号一一对应)。

### 6.3 文档

- [user-guide.md](user-guide.md#买卖点与背驰信号信号阶段) 新增“买卖点与背驰信号”一节：标记含义、设置、研究视图、提醒创建步骤、未实现项；[reference-comparison.md](reference-comparison.md#买卖点功能对照) 新增对照表。文中规则 ID（M-001～M-003、D-001～D-004、B-001～B-005、E-010）与 [rules.md](rules.md) 逐一核对过存在。

## 第 7 组：R 端点诊断（任务 7.1、7.2）

**状态（2026-12-07）**：任务 7.1 已勾选；7.2 尚未做。依据：整份指标在平台编译、研究视图读到诊断统计、目视确认了一个诊断标签（R2），并在当前文件上重跑了 R 相关的 LEVELS 与 CHAIN 平台验证，结果与变更前一致（见下）。R1 的标签没有目视确认。

**R 相关平台验证复跑**（BINANCE:BTCUSDT 1 小时，同一浏览器，由助手粘贴后“Update on chart”读图；生成命令 `node tools/chanlun/build-recursion-validation.mjs` 与 `… --chain tests/fixtures/chanlun/recursion/level-chain.json tmp/chanlun/recursion-chain-validation.pine`，生成时正式文件 SHA-256 为 `2f7c2e8d…`）：

| 脚本 | 脚本 SHA-256 前 8 位 | 读数 | 与变更前 |
| --- | --- | --- | --- |
| 直接层级（9 例） | `d4a337c7` | `PASS: 9 R cases, 133 prefixes` | 脚本哈希与读数都与 [validation.md](validation.md) 里 2026-11-10 的记录相同 |
| 层级链（3 例） | `b9603247` | `PASS: 3 chain cases, 84 prefixes` | 同上 |

截图：[LEVELS](../../tmp/chanlun/levels-platform-btcusdt-60-pass.png)、[CHAIN](../../tmp/chanlun/chain-platform-btcusdt-60.png)。两张图里开头的 `PASS:` 被指标标题压住一部分，PASS 由绿色文字与其余各行判断，与第 3 组同样的读法。这两份脚本的 CORE 与上次相同，是因为 CORE 逐字节未变，这次的复跑说明新增的信号区没有改变 R 的行为，但不是对新增信号区代码的验证。

### 7.1 平台读数

- 读取方式：chrome-devtools 控制的浏览器，用户自己的 TradingView 账号。整份 `chanlun_original.pine`（3038 行、176,089 字符，SHA-256 `2f7c2e8dafb895a3b9fe60c67562c6ad508dac0d86144cc189782f6366907148`）由助手分 58 块写入 Pine 编辑器后“添加到图表”，没有经过剪贴板（沙盒里剪贴板写不进去）。编译通过，没有编译或运行时报错。CORE 的 SHA-256 为 `7bea4f3a789c862e6beaa3ea2f21e60843f21b52c13cc4e7f9a7db61ba5479d0`，与变更前一致。
- 图表：BINANCE:BTCUSDT 1 小时，近期窗口，接收起点 2026-05-12 20:00 UTC，4999 根，视图选“研究”。状态栏读数：确认分型 1774、确认笔 383、确认线段 58、L0 标准部件 58、L1 中枢 7，走势完成 L1/L2/L3 为 2/0/0，背驰信号 D1/D2/D3 为 8/0/0，买卖点标记 买3／卖5，`R端点 确认/偏移/无/?` 为 L1 0/0/2/0、L2 0/0/0/0、L3 0/0/0/0，未确认端点为 `L1 2026-06-25 13:00 无；L1 2026-09-23 04:00 无`。证据：[状态栏截图](../../tmp/chanlun/r-diagnostic-btcusdt-60-research.png)、[图上标签截图](../../tmp/chanlun/r-diagnostic-btcusdt-60-noids.png)。
- 图上标签：9 月 23 日附近、`L1-M#2` 上方有灰色标签“L1 R2 端点未经背驰确认·末中枢无一类点”，与 `chan_r_verdict_text("none")` 的文字一致。6 月 25 日的那个端点（R1）的标签我没有在屏幕上找到，只确认了 R2 一个；悬浮提示没有读。
- 为让标签留在图上，我在这个新添加的指标实例上关了“显示笔结构编号”和“显示线段结构编号”（标签 120 → 80）。这只是显示设置，不影响计算；用户原有的 `ChanLun` 指标没有动。标签满额时按 `chan_draw_oldest` 先淘汰最旧的标签，只有 `D-signal` 类受保护，所以诊断标签在默认 120 的预算下可能被挤掉，这点已写进 [user-guide.md](user-guide.md)。
- “R 完成记录不变”的依据：CORE 逐字节不变，此前登记的 LEVELS、CHAIN 等 R 相关共享内核平台 PASS（见 [validation.md](validation.md)）仍对应同一份源码；本地 `node --test tools/chanlun/*.test.mjs` 138 项通过，其中 `signal-r-diagnostic.test.mjs` 检查诊断只读、不写引擎、信号运行时和走势记录。**这次没有重跑那些平台脚本。**
- 局限：只看了这一组行情的一个窗口；同一窗口里 R1 的标签和悬浮提示没有目视确认，状态栏计数里的 2 个“无”与列出的两个端点时间一致。
