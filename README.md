# 备降机场的航司包车合同、换班窗口与分段里程

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

车队标识和 `waybill` 才能惟一定位回报。时刻统一以机场业务日分钟表示，时间区间含首不含尾。报价和账单用分，里程用整千米。调度前取消不收费，发车后但未载客的取消方承担自己的已执行里程与合同保底中的较小者，已进入载客段的承诺按保底与实际自用价中的较大者结算。实际已被两个承诺共同使用的空驶费用按双方合同保底里程比例分摊，其他费项不参与共享。

- `stations` 包含 `id`, `distance`, `relay`。
- `airlines` 包含 `id`, `carrier`, `route`, `windows`, `joint`, `minimum`, `cancel_limit`。
- `drivers` 包含 `id`, `fleet`, `licensed`, `available`, `hubs`。
- `buses` 包含 `id`, `fleet`, `type`, `capacity`, `depot`。
- `terms` 包含 `id`, `rate`, `minimum_capacity`, `shared`。
- `logs` 包含 `id`, `vehicle`, `driver`, `waybill`, `stage`, `actual`, `arrived`, `km`, `consent_ref`。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- stations` 查看一组原始内容，`npm test` 检查记录编号及引用。
