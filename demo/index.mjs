// 端到端演练：两张临时调度单、空驶接班、相反方向并单、晚到更正、换班证实与结算。
// 运行：node demo/index.mjs

import { CharterService } from '../src/service.js';
import { loadRecords } from '../inspect.mjs';

const yuan = cents => `¥${(cents / 100).toFixed(2)}`;
const heading = title => console.log(`\n=== ${title} ===`);

const records = await loadRecords();
// 演练在干净的运单上进行；原始 records.json 的 R1-R4 保留给资料校验与单元测试
const fresh = { ...records, logs: [] };
const svc = new CharterService(fresh);

heading('1. 两家航司递交整车任务（乘客名单各自保管，不进入本服务）');
const ha = svc.submitRequest({
  airlineId: 'H-A',
  route: [['F', 'A'], ['A', 'F']],
  windows: [[550, 650], [725, 820]],
  capacityFloor: 40,
  joint: true,
  decideBy: 520,
});
const hb = svc.submitRequest({
  airlineId: 'H-B',
  route: [['A', 'F']],
  windows: [[730, 825]],
  capacityFloor: 40,
  joint: true,
  decideBy: 700,
});
console.log('H-A 请求', ha.id, '；H-B 请求', hb.id);

heading('2. H-C 不许联营且没有够运力的车，报价被拒');
const hc = svc.submitRequest({
  airlineId: 'H-C',
  route: [['F', 'B']],
  windows: [[600, 690]],
  capacityFloor: 40,
});
const hcQuote = svc.quote(hc.id);
console.log('可行车辆数：', hcQuote.options.length);
console.log('驳回原因：', hcQuote.rejections);

heading('3. H-A 报价：去回程必须能回始发站，V1/V2 均给出闭合方案（K1 去程，K2 回程）');
const haQuote = svc.quote(ha.id);
for (const o of haQuote.options) {
  console.log(`车辆 ${o.vehicle}（${o.type}/${o.capacity} 座）回始发站=${o.backToOrigin}，合同=${o.terms.join(',')}`);
  for (const leg of o.legs) {
    console.log(`  段 ${leg.from}->${leg.to} ${leg.window.join('-')}：`,
      leg.segments.map(s => `${s.driver}${s.relay ? `@${s.relay} 接力` : ''}`).join(' → '));
  }
}
console.log('并单候选：', JSON.stringify(haQuote.joint, null, 2));

heading('4. 派车：两承诺落到同一运单 36 的 V1，各自带独立保底与取消上限');
const pa = svc.dispatch(ha.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 520 });
const pb = svc.dispatch(hb.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 700 });
console.log('H-A 承诺', pa.id, '保底', pa.minimumKm, 'km / 取消上限', yuan(pa.cancelLimit));
console.log('H-B 承诺', pb.id, '保底', pb.minimumKm, 'km / 取消上限', pb.cancelLimit);

heading('5. 车队回报：先报 R1 空驶，随后原班组晚到 R4 更正；K1 在 M 换班给 K2');
svc.reportFact({ id: 'R1', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'empty', actual: 531, arrived: 545, km: 33, consent_ref: 'H-A' });
svc.reportFact({ id: 'R2', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'relay', actual: 689, arrived: 700, km: 56, consent_ref: 'H-A' });
svc.reportFact({ id: 'R3', vehicle: 'V1', driver: 'K2', waybill: '36', stage: 'occupied', actual: 701, arrived: 749, km: 48, consent_ref: 'H-B' });
svc.reportFact({ id: 'R4', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'replace_empty', actual: 531, arrived: 796, km: 31, consent_ref: 'H-A' });
console.log('作废链：', svc.corrections().map(c => `${c.superseded} -> ${c.by}（里程 ${c.deltaKm} km）`));
console.log('换班证实：', JSON.stringify(svc.handovers('36'), null, 2));
console.log('时间线冲突：', JSON.stringify(svc.ledger.timelineConflicts('36'), null, 2));

heading('6. 值班台视图');
console.log('未获证实的换班：', JSON.stringify(svc.unconfirmedHandovers()));
console.log('可承诺车辆（时刻 800）：', svc.openVehicles(800).map(v => `${v.vehicle}:open=${v.open}`));

heading('7. 结算（CT1 shared=true，公共空驶按保底里程 180:100 分摊）');
const run = svc.settle('36', { runId: 'run-1' });
console.log('共享池：', JSON.stringify(run.sharedPool, null, 2));
for (const bill of run.bills) {
  console.log(`${bill.carrier}（${bill.stage}）合计 ${yuan(bill.totalCents)}`);
  for (const line of bill.lines) console.log('  -', line.kind, line.km ?? '', line);
}

heading('8. 航司逐趟责任视图：保底里程与取消上限各自独立可查');
console.log(JSON.stringify(svc.airlineView('H-A'), null, 2));

heading('9. 合同不允许共享时：同一事实重算，空驶各自承担（仅演示，不污染 run-1）');
const isolated = new CharterService({ ...fresh, terms: fresh.terms.map(t => t.id === 'CT1' ? { ...t, shared: false } : t) });
const ra = isolated.submitRequest({ airlineId: 'H-A', route: [['F', 'A'], ['A', 'F']], windows: [[550, 650], [725, 820]], capacityFloor: 40 });
const rb = isolated.submitRequest({ airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40 });
isolated.dispatch(ra.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 520 });
isolated.dispatch(rb.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 700 });
for (const f of [
  { id: 'R1', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'empty', actual: 531, arrived: 545, km: 33, consent_ref: 'H-A' },
  { id: 'R2', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'relay', actual: 689, arrived: 700, km: 56, consent_ref: 'H-A' },
  { id: 'R3', vehicle: 'V1', driver: 'K2', waybill: '36', stage: 'occupied', actual: 701, arrived: 749, km: 48, consent_ref: 'H-B' },
]) isolated.reportFact(f);
const run2 = isolated.settle('36', { runId: 'run-isolated' });
console.log('共享池：', run2.sharedPool);
for (const bill of run2.bills) console.log(`${bill.carrier} 合计 ${yuan(bill.totalCents)}（${bill.lines.map(l => l.kind).join(', ')}）`);

heading('10. 调度前放弃不收费');
const hc2 = svc.submitRequest({ airlineId: 'H-C', route: [['F', 'B']], windows: [[600, 690]], capacityFloor: 20 });
const pc2 = svc.dispatch(hc2.id, { vehicleId: 'V1', termId: 'CT1', waybill: '77', at: 590 });
console.log(svc.abandon(pc2.id, { at: 595 }));
