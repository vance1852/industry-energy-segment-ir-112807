# 产线能耗公式的时间语义与补抄结算

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

日期用同一生产日的分钟数。事件 issue 表示该笔已记入结算，不是计划。读数 serial 变化表示换表，reset 与计数回卷是不同事件。费率及分摊窗口左闭右开。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
