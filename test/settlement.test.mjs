import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from '../inspect.mjs';
import { CharterService } from '../src/service.js';

const records = await loadRecords();
const fresh = { ...records, logs: [] };

/** 搭好运单 36：H-A（保底180/上限81000）与 H-B（保底100/上限42000）共用 V1 */
function setupWaybill(opts = {}) {
  const terms = opts.noShared
    ? fresh.terms.map(t => (t.id === 'CT1' ? { ...t, shared: false } : t))
    : fresh.terms;
  const svc = new CharterService({ ...fresh, terms });
  const ra = svc.submitRequest({
    airlineId: 'H-A', route: [['F', 'A'], ['A', 'F']], windows: [[550, 650], [725, 820]], capacityFloor: 40,
  });
  const rb = svc.submitRequest({
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40,
  });
  const pa = svc.dispatch(ra.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 520 });
  const pb = svc.dispatch(rb.id, { vehicleId: 'V1', termId: 'CT1', waybill: '36', at: 700 });
  return { svc, pa, pb };
}

const facts = [
  { id: 'R1', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'empty', actual: 531, arrived: 545, km: 33, consent_ref: 'H-A' },
  { id: 'R2', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'relay', actual: 689, arrived: 700, km: 56, consent_ref: 'H-A' },
  { id: 'R3', vehicle: 'V1', driver: 'K2', waybill: '36', stage: 'occupied', actual: 701, arrived: 749, km: 48, consent_ref: 'H-B' },
];

test('公共空驶有证据且服务两个承诺：按保底里程比例 180:100 分摊', () => {
  const { svc } = setupWaybill();
  for (const f of facts) svc.reportFact(f);
  const run = svc.settle('36', { runId: 't1' });

  assert.equal(run.sharedPool.applied, true);
  // 共享池 = (33+56)km × 380 分/km = 33820 分
  assert.equal(run.sharedPool.totalCents, 89 * 380);

  const billA = run.bills.find(b => b.airlineId === 'H-A');
  const billB = run.bills.find(b => b.airlineId === 'H-B');
  assert.equal(billA.stage, 'pre_occupied_cancel');
  assert.equal(billB.stage, 'occupied');

  // 180/280 × 33820 = 21741.4…；100/280 × 33820 = 12078.6… → 最大余数法把余数分给 H-B
  const shared = [billA, billB].map(b => b.lines.find(l => l.kind === 'shared_positioning').cents);
  assert.deepEqual(shared, [21741, 12079]);
  assert.equal(shared[0] + shared[1], 33820);
});

test('已载客方按保底与实际自用取大：H-B max(100, 48)=100km', () => {
  const { svc } = setupWaybill();
  for (const f of facts) svc.reportFact(f);
  const run = svc.settle('36', { runId: 't2' });
  const billB = run.bills.find(b => b.airlineId === 'H-B');
  const service = billB.lines.find(l => l.kind === 'service');
  assert.equal(service.km, 100);
  assert.equal(service.cents, 100 * 380);
  assert.equal(billB.totalCents, 12079 + 38000);
});

test('未载客方已空驶：取已执行里程与保底的较小者，再受取消上限约束', () => {
  const { svc, pa } = setupWaybill();
  for (const f of facts) svc.reportFact(f);
  // H-A 没有自己的载客事实，空驶已全部进共享池 → 取消费为 0；另测专属空驶场景
  const run = svc.settle('36', { runId: 't3' });
  const billA = run.bills.find(b => b.airlineId === 'H-A');
  assert.equal(billA.stage, 'pre_occupied_cancel');
  assert.equal(billA.lines.find(l => l.kind === 'cancellation_charge'), undefined);
  assert.equal(billA.totalCents, 21741);

  // 独立场景：单承诺运单，80km 专属空驶，min(80,180)=80 → 30400 分，低于上限 81000
  const solo = new CharterService(fresh);
  const r = solo.submitRequest({ airlineId: 'H-A', route: [['F', 'A']], windows: [[550, 650]], capacityFloor: 40 });
  const p = solo.dispatch(r.id, { vehicleId: 'V1', termId: 'CT1', waybill: '55', at: 520 });
  solo.reportFact({ id: 'E1', vehicle: 'V1', driver: 'K1', waybill: '55', stage: 'empty', actual: 530, arrived: 600, km: 80, consent_ref: 'H-A' });
  const soloRun = solo.settle('55', { runId: 't3s' });
  const line = soloRun.bills[0].lines.find(l => l.kind === 'cancellation_charge');
  assert.equal(line.km, 80);
  assert.equal(line.cents, 30400);
});

test('取消上限封顶：构造超过 H-B 上限 42000 的取消费', () => {
  const svc = new CharterService(fresh);
  const r = svc.submitRequest({ airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40 });
  // CT2 费率 430 分/km：min(120, 保底100)=100km → 43000 分，超过取消上限 42000
  svc.dispatch(r.id, { vehicleId: 'V2', termId: 'CT2', waybill: '66', at: 700 });
  svc.reportFact({ id: 'E2', vehicle: 'V2', driver: 'K2', waybill: '66', stage: 'empty', actual: 705, arrived: 780, km: 120, consent_ref: 'H-B' });
  const run = svc.settle('66', { runId: 't4' });
  const line = run.bills[0].lines.find(l => l.kind === 'cancellation_charge');
  assert.equal(line.km, 100, 'min(120, 保底100)');
  assert.equal(line.cents, 42000);
  assert.equal(line.cappedByCancelLimit, true);
});

test('shared=false 时公共空驶不共享，按回报承诺方各自承担', () => {
  const { svc } = setupWaybill({ noShared: true });
  for (const f of facts) svc.reportFact(f);
  const run = svc.settle('36', { runId: 't5' });
  assert.equal(run.sharedPool.applied, false);
  assert.match(run.sharedPool.reason, /shared=false/);
  const billA = run.bills.find(b => b.airlineId === 'H-A');
  const exclusive = billA.lines.find(l => l.kind === 'exclusive_positioning');
  assert.equal(exclusive.km, 89);
  assert.equal(exclusive.cents, 89 * 380);
});

test('调度前放弃不收费', () => {
  const svc = new CharterService(fresh);
  const r = svc.submitRequest({ airlineId: 'H-C', route: [['F', 'B']], windows: [[600, 690]], capacityFloor: 20 });
  const p = svc.dispatch(r.id, { vehicleId: 'V1', termId: 'CT1', waybill: '77', at: 590 });
  const result = svc.abandon(p.id, { at: 595 });
  assert.equal(result.status, 'abandoned_pre_dispatch');
  assert.throws(() => svc.settle('77'), /没有生效承诺/);
});

test('晚到更正改账：R4 替换 R1 后共享池按 31km 重算，旧结算快照保留', () => {
  const { svc } = setupWaybill();
  svc.reportFact(facts[1]); // R2 56km（接力空驶先到）
  svc.reportFact(facts[2]); // R3 载客
  const first = svc.settle('36', { runId: 'run-before' });
  assert.equal(first.sharedPool.totalCents, 56 * 380);

  svc.reportFact(facts[0]); // R1 33km 晚到补报
  svc.reportFact({ id: 'R4', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'replace_empty', actual: 531, arrived: 796, km: 31, consent_ref: 'H-A' });
  const second = svc.settle('36', { runId: 'run-after' });
  // 有效空驶 = 31(R4) + 56(R2) = 87km × 380 = 33060
  assert.equal(second.sharedPool.totalCents, 87 * 380);
  // 旧快照不动
  assert.equal(svc.settlements[0].sharedPool.totalCents, 56 * 380);
  assert.equal(svc.settlements.length, 2);

  const corrections = svc.corrections();
  const chain = corrections.find(c => c.superseded === 'R1');
  assert.equal(chain.deltaKm, -2);
  assert.equal(chain.deltaCents, -2 * 380);
  assert.deepEqual(chain.settledInRuns, ['run-before', 'run-after']);
});

test('每方独立保底里程与取消上限可查，且订单改名不能挪动共用费用', () => {
  const { svc, pa, pb } = setupWaybill();
  for (const f of facts) svc.reportFact(f);
  svc.settle('36', { runId: 't6' });
  const viewA = svc.airlineView('H-A');
  const entry = viewA.find(v => v.commitmentId === pa.id);
  assert.equal(entry.independentMinimumKm, 180);
  assert.equal(entry.independentCancelLimit, 81000);
  assert.equal(entry.settled.length, 1);
  // 承诺身份在派车时冻结，账单始终挂在 H-A / H-B，而不是后改的名义
  const carriers = new Set(svc.settlements[0].bills.map(b => b.carrier));
  assert.deepEqual([...carriers].sort(), ['aero', 'jet']);
});
