# 备降机场的航司包车合同、换班窗口与分段里程

多家航司在同一备降机场共用两家大巴供应商。本服务按运务组报的**整车任务**办理撮合、派车、
车队回报与联营结算；**乘客名单由各航司自行保管，不进入本服务**。

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、
部分确认或有争议的原始来件。

车队标识和 `waybill` 才能惟一定位回报。时刻统一以机场业务日分钟表示，时间区间含首不含尾。
报价和账单用分，里程用整千米。

## 结算口径（合同规则）

- 调度前取消：不收费。
- 发车后但未载客的取消：承担自己的**已执行里程与合同保底中的较小者**，再受取消上限封顶。
- 已进入载客段的承诺：按**保底与实际自用里程的较大者**结算。
- 实际已被两个承诺共同使用的空驶（公共空驶）：必须有回报证据、运单实际服务两个及以上承诺、
  且各方合同 `shared=true`，才按双方**合同保底里程比例**分摊；其他费项不参与共享。
- 结算只认派车时冻结的承诺身份与回报事实；后改的订单名义不能挪动已经发生的共用费用。
  每次结算生成不可变快照（runId），对上月数据的更正另开新 run，旧快照保留。

## 资料字段

- `stations` 包含 `id`, `distance`, `relay`（只有接力站允许换班交接）。
- `airlines` 包含 `id`, `carrier`, `route`, `windows`, `joint`, `minimum`, `cancel_limit`。
- `drivers` 包含 `id`, `fleet`, `licensed`, `available`, `hubs`。
- `buses` 包含 `id`, `fleet`, `type`, `capacity`, `depot`。
- `terms` 包含 `id`, `rate`, `minimum_capacity`, `shared`。
- `logs` 包含 `id`, `vehicle`, `driver`, `waybill`, `stage`, `actual`, `arrived`, `km`, `consent_ref`。
  - `stage=empty` 空驶；`replace_empty` 原班组晚到的完整空驶回报，只作废旧 `empty`，
    不覆盖独立的 `relay` 接力事实；`relay` 换班交接；`occupied` 载客；`correction` 带
    `corrects` 的通用更正。载客事实只允许同司机、同承诺方更正。

## 架构（零依赖，Node.js 内置模块，ESM）

| 模块 | 职责 |
| --- | --- |
| `src/time.js` | 半开区间、窗口重叠/包含判定 |
| `src/catalog.js` | 演练资料字段级校验与索引 |
| `src/planning.js` | 请求校验、车辆/司机接力链、去回程闭合、并单候选、可承诺车辆 |
| `src/facts.js` | 只追加回报台账、晚到作废链、时间线冲突、换班证实、有效里程 |
| `src/settlement.js` | 三阶段计费、公共空逝池与保底比例分摊、更正账本 |
| `src/store.js` | 只追加事件存储（内存或 JSONL 文件），状态由回放得到 |
| `src/service.js` | 应用服务门面（航司/车队/值班台/主办方用例） |
| `src/server.js` | 薄 HTTP 适配层（`node:http`），业务规则全在领域模块 |
| `demo/index.mjs` | 端到端演练：并单、空驶、晚到更正、换班证实、两种共享口径、放弃 |

### 撮合规则要点

- 运力下限是车辆硬门槛；合同 `minimum_capacity` 只在选费率时适用。
- 司机持对应准驾车型即可，不强制与车辆同车队（样本中 V1 属 fleet-rose，接班 K2 属 fleet-pine）。
- 当班时段与取车窗口有交集即可；司机已承诺给一方的当班，对另一方只给不重叠组合。
- 接力只在 `relay` 站发生，交接双方枢纽都覆盖该站；终点站由车辆停放站/闭合线路负责。
- 去回程承诺必须能回始发站，回不了始发站的车不会出现在完整报价里。
- 双方 `joint=true`、窗口重叠且线路在同车可衔接时才给并单候选；保底里程与取消上限始终各自独立。

## HTTP 路由

| 方法与路径 | 用途 |
| --- | --- |
| `POST /requests` | 航司递交整车任务 |
| `GET /requests/:id/quote?at=` | 可行车辆/司机组合与并单候选 |
| `POST /requests/:id/dispatch` | 选定车辆与合同派车，生成冻结承诺 |
| `POST /commitments/:id/abandon` | 放弃车辆尚未开始的本方段 |
| `GET /airlines/:id/view` | 航司逐趟责任、独立保底/取消上限、已结更正 |
| `POST /facts` | 车队按运单号回报（只追加） |
| `GET /duty/open-vehicles?at=` | 值班台：哪些车还可提交承诺 |
| `GET /duty/handovers` | 值班台：未获证实的换班 |
| `POST /waybills/:id/settle` | 联营主办方结算（不可变快照） |
| `GET /corrections` | 更正账本（含对上月数据的更正） |

## 使用

Node.js 22.23.4，无第三方依赖。

```bash
npm run records            # 查看资料类别和数量
npm run records -- stations # 查看一组原始内容
npm test                   # 全部领域规则测试（37 个）
npm run demo               # 端到端业务演练
npm start                  # 启动 HTTP 服务（默认 3000 端口）
```
