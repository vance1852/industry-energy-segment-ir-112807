# 产线能耗公式的时间语义、补抄与车间分摊

把"小表累计读数 / 分表区间报量 / 换表回卷 / 跨费率边界 / 月内补抄 / 车间分摊"写成一套
**可编译、可复跑、证据可回查**的 Node.js 工程。全部计算用 `bigint` 有理数，无浮点误差；
资料原始字节用 SHA-256 锁定，同一份输入任何机器复跑结论逐字节一致。

## 要解决的问题

- 小表给的是固件启动以来的**累计计数**，分表有时直接报**区间用量**，两者语义不能混。
- 夜班跨表换表时，对两个 serial 的累计读数直接求差，会把新电表底数算成**负耗电**。
- 计量段跨费率边界、值班员只看到一个总量时，不能凭时间把这一度电**均匀拆**给两个班组。
- 补抄到来后，已确认关账的部分**不能静默重写**，只能产生带来源的调整；独立窗口继续可结。

## 四种计量语义（在 DSL 与引擎里显式区分）

| 语义 | 含义 | DSL 体现 |
| --- | --- | --- |
| 读取瞬间 | 某一时刻小表的瞬时计数 | `observed[].time/count` |
| 计量覆盖区间 | 左闭右开 `[from,to)` 的分钟窗 | 窗口字面量 `[10, 40)`、`span` |
| 累计计数 | 固件以来的计数器（可回卷、可换表） | `meter A : cumulative kWh modulo 1000` |
| 已换算用量 | 从计数/报量换算出的 kWh | `delta(A)`、`energy(B)` |

窗口一律**左闭右开**，时间用同一生产日的分钟数。相邻窗 `[a,b)+[b,c)` 可直接相加；
重叠窗相加会在编译期报 `OVERLAP_SUM`，指出具体重叠区间，防止同一度电重复归属。

## DSL 规程（`program.txt`）

```text
meter A : cumulative kWh modulo 1000      # 累计表，modulo 是回卷整圈值
meter B : interval kWh                    # 区间表，直接报用量
meter L1 : cumulative kWh of Common       # 子线挂公用段
usage Main  = delta(A)                    # 累计计数求差 -> 用量
usage Bench = energy(B)                   # 区间报量 -> 用量
usage Peak  = power(delta(A), [10, 40))   # 功率（要求正时长且证据全覆盖）
usage Slice = delta(A)[20, 30)            # 窗口投影
usage Shared = delta(Common) - delta(L1)  # 公用段 = 总表 - 子线
allocation East = Main share east_by_shift  # 按公开比例分摊到车间
```

编译期检查：`delta/energy` 与表类型匹配、单位一致、引用必须存在且不成环、加减窗口可加性、
减法窗口包含关系、功率时长为正且用量证据完整、`modulo` 合法性、父子段存在性。

## 不确定纪律（核心）

读数不足以判断费率区间或车间归属时，引擎给的是**可证明的下界 `lo` 与上界 `hi`**，
`hi` 为 `+∞` 表示存在无任何读数的覆盖空洞；**绝不按时间比例或班组数均匀拆分**。

- 区间表一笔报量跨过费率边界且无边界读数：每个费率格给 `[0, 报量]`，总额仍精确可证。
- 分摊规则窗切过 atom 中点：该 atom 对车间只能给 `[0, atom×份额]`。
- 缺换表事件的跨 serial 读数：生成 `cumulative-gap` 未知片，而不是负耗电。
- 工位停用时段：份额保留为"无归属残余"，不自动转给其它车间。
- 公开比例之和不足 1：残余进无归属，不补凑。

## 补抄与关账

- `late[].replaces` 表示纠正某条现行读数；其余补抄是新增读数（常落在换表点/费率边界）。
- 每条读数带 `sources`（`observed[i]` / `late[i]` / `replace:...`），变更留痕可回查。
- `issued[].confirmed === true` 的已结算记录原样保留，任何重算只生成独立
  `ADJ-*` 调整：含原用量、重算量、差额上下界、受影响费率窗与车间、证据来源。
- 与补抄证据无时间相交的独立窗口不受牵连，`pending` 单照常产出 `ready` 结算建议；
  仍有未知片的窗口标记 `insufficient-evidence`，并在 `evidenceGaps` 列出缺什么。

## 目录结构

```text
input.mjs              交换资料读取 + SHA-256 清单校验（可传任意资料目录）
cli.mjs                值班员入口（compile/report/stream/settle/manifest）
src/
  rational.mjs         bigint 有理数
  windows.mjs          左闭右开窗代数、重叠/可加/切分
  quantities.mjs       用量数量（精确/有界/未知）与区间运算
  diagnostics.mjs      结构化诊断袋
  parser.mjs           DSL 词法语法（错误带行号，不中断后续解析）
  compiler.mjs         语义编译、类型与窗口合法性、引用 DAG
  series.mjs           回卷/换表/补抄合成观测序列与 atom
  tariffs.mjs          费率窗、分摊比例、工位台账校验
  evaluator.mjs        区间查询、表达式 DAG、费率投影、车间分摊
  settlement.mjs       关账不可变、补抄调整、待结建议、证据缺口
  pipeline.mjs         源声明 -> 编译 -> 求值 -> 结算
fixtures/              基线档（回卷+换表+费率边界补抄+已关账 K7/待结 K8）
fixtures-power/        功率与窗口切片
fixtures-split/        多车间比例、工位启停、部分时间有效
fixtures-overlap/      编译期拒绝样例（重叠相加/类型混用/零时长功率）
fixtures-subline/      子线与公用段扣减
```

## 用法

```bash
node --test                  # 35 个测试，覆盖编译纪律、引擎数值、补抄结算、CLI 退出码
node cli.mjs report          # 全量报告（默认读 fixtures/）
node cli.mjs report <目录>   # 值班员把新表读数目录交给项目
node cli.mjs compile <目录>  # 只编译规程看诊断
node cli.mjs stream Main <目录>
node cli.mjs settle <目录>   # 关账/调整/待结/证据缺口的 JSON
node cli.mjs manifest <目录> # 重新生成 manifest.json 的 SHA-256
```

退出码：`0` 无 error；`1` 存在编译/运行 error（如重叠相加）；`2` 资料读取失败（哈希不符等）。

## 交换约定

日期用同一生产日的分钟数。`issue`/`confirmed` 表示该笔已记入结算，不是计划。
读数 `serial` 变化表示换表，`rollover` 回卷与计数清零是不同事件。费率及分摊窗口左闭右开。
`manifest.json` 保存 `program.txt` 与 `records.json` 原始字节的 SHA-256，篡改即拒绝读取。
