import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from '../inspect.mjs';
import { buildCatalog } from '../src/catalog.js';
import { FactLedger } from '../src/facts.js';

const records = await loadRecords();
const catalog = buildCatalog(records);

test('原始来件编号与引用由目录校验把关', () => {
  assert.throws(() => buildCatalog({ ...records, logs: [{ ...records.logs[0], driver: 'NOPE' }] }), /司机.*无来源/);
  assert.throws(
    () => buildCatalog({ ...records, stations: [...records.stations, { id: 'X', distance: -5, relay: false }] }),
    /距离不合法/,
  );
});

test('R4 晚到回报作废 R1 的空驶事实，原始记录仍可复查', () => {
  const ledger = new FactLedger(catalog);
  // 种子事实（R1-R4）在台账中可见，其中 R1 已被 R4 作废
  assert.ok(ledger.getFact('R1'));
  assert.equal(ledger.isSuperseded('R1'), true);
  assert.equal(ledger.isSuperseded('R4'), false);

  const effective = ledger.effectiveFacts('36').map(f => f.id);
  assert.deepEqual(effective.sort(), ['R2', 'R3', 'R4']);

  const chain = ledger.correctionChains().find(c => c.superseded === 'R1');
  assert.equal(chain.by, 'R4');
  assert.equal(chain.deltaKm, 31 - 33);
});

test('有效里程按更正后计算：H-A 定位 31+56=87km，H-B 载客 48km', () => {
  const ledger = new FactLedger(catalog);
  assert.equal(ledger.effectiveKm('36', 'H-A', 'positioning'), 31 + 56);
  assert.equal(ledger.effectiveKm('36', 'H-B', 'occupied'), 48);
  assert.equal(ledger.effectiveKm('36', 'H-A', 'occupied'), 0);
});

test('原队晚到回报不能覆盖接班人的载客时段，只标时间线冲突', () => {
  const ledger = new FactLedger(catalog);
  const conflicts = ledger.timelineConflicts('36');
  const r4 = conflicts.find(c => c.fact === 'R4');
  assert.ok(r4);
  assert.equal(r4.overlapsOccupied, 'R3');
  // 载客归属仍是接班人 K2 / H-B
  const occupied = ledger.occupiedFacts('36');
  assert.equal(occupied.length, 1);
  assert.equal(occupied[0].driver, 'K2');
  assert.equal(occupied[0].consent_ref, 'H-B');
});

test('载客事实只允许同司机同承诺方更正', () => {
  const ledger = new FactLedger(catalog);
  assert.throws(() => ledger.addFact({
    id: 'X1', vehicle: 'V1', driver: 'K1', waybill: '36', stage: 'correction',
    actual: 705, arrived: 740, km: 40, consent_ref: 'H-A', corrects: 'R3',
  }), /不能覆盖他人的载客事实/);

  const ok = ledger.addFact({
    id: 'X2', vehicle: 'V1', driver: 'K2', waybill: '36', stage: 'correction',
    actual: 701, arrived: 749, km: 50, consent_ref: 'H-B', corrects: 'R3',
  });
  assert.equal(ok.id, 'X2');
  assert.equal(ledger.isSuperseded('R3'), true);
});

test('换班证实：R2 在 M 站（56km 接力站）由 K1 交给 K2', () => {
  const ledger = new FactLedger(catalog);
  const [handover] = ledger.handovers('36');
  assert.equal(handover.status, 'confirmed');
  assert.equal(handover.station, 'M');
  assert.equal(handover.outgoingDriver, 'K1');
  assert.equal(handover.incomingDriver, 'K2');
  assert.equal(ledger.unconfirmedHandovers().length, 0);
});

test('缺少 relay 回报的司机切换属于未获证实换班', () => {
  const lean = {
    ...records,
    logs: records.logs.filter(r => !['R2', 'R4'].includes(r.id)),
  };
  const ledger = new FactLedger(buildCatalog(lean));
  const pending = ledger.unconfirmedHandovers();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending');
  assert.match(pending[0].reasons[0], /缺少 relay/);
});

test('时刻倒挂、重复编号与悬空引用被拒绝', () => {
  const ledger = new FactLedger(catalog);
  assert.throws(() => ledger.addFact({
    id: 'Z1', vehicle: 'V1', driver: 'K1', waybill: '9', stage: 'empty',
    actual: 800, arrived: 700, km: 10, consent_ref: 'H-A',
  }), /时刻不合法/);
  assert.throws(() => ledger.addFact({
    id: 'R1', vehicle: 'V1', driver: 'K1', waybill: '9', stage: 'empty',
    actual: 500, arrived: 510, km: 10, consent_ref: 'H-A',
  }), /编号重复/);
  assert.throws(() => new FactLedger(buildCatalog({ ...records, logs: [] })).addFact({
    id: 'Z2', vehicle: 'V9', driver: 'K1', waybill: '9', stage: 'empty',
    actual: 500, arrived: 510, km: 10, consent_ref: 'H-A',
  }), /车辆无来源/);
});
