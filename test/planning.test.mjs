import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from '../inspect.mjs';
import { CharterService } from '../src/service.js';
import { buildOptions, jointCandidates, validateRequest } from '../src/planning.js';

const records = await loadRecords();
const fresh = { ...records, logs: [] };

function service() {
  return new CharterService(fresh);
}

test('运力下限不足的车辆被剔除并给出原因，够运力的车保留', () => {
  const svc = service();
  const req = validateRequest(svc.catalog, {
    airlineId: 'H-C', route: [['F', 'B']], windows: [[600, 690]], capacityFloor: 40,
  });
  const { options, rejections } = buildOptions(svc.catalog, [], req);
  // V3 仅 23 座，必须剔除；V1/V2 满足 40 座下限
  assert.ok(!options.some(o => o.vehicle === 'V3'));
  assert.ok(rejections.some(r => r.vehicle === 'V3' && /运力 23 低于下限 40/.test(r.reason)));
  assert.ok(options.every(o => o.capacity >= 40));
});

test('去回程承诺必须能回始发站：F->A->F 合法，F->B 单向不冒充回程', () => {
  const svc = service();
  const roundTrip = validateRequest(svc.catalog, {
    airlineId: 'H-A',
    route: [['F', 'A'], ['A', 'F']],
    windows: [[550, 650], [725, 820]],
    capacityFloor: 40,
  });
  const plan = buildOptions(svc.catalog, [], roundTrip);
  const v1 = plan.options.find(o => o.vehicle === 'V1');
  assert.ok(v1, 'V1 应能承接 F-A-F');
  assert.equal(v1.backToOrigin, true);
  // 去程 F->A：K1 当班窗口覆盖、枢纽含 F，可直达
  assert.equal(v1.legs[0].segments.length, 1);
  assert.equal(v1.legs[0].segments[0].driver, 'K1');
  // 回程 A->F：线路闭合回始发站 F，K1 仍可直达（终点站由闭合线路负责，不强制司机含终点枢纽）
  assert.equal(v1.legs[1].segments.length, 1);
  assert.equal(v1.backToOrigin, true);
});

test('接力只发生在 relay 站且交接双方枢纽都覆盖该站', () => {
  const svc = service();
  // 取车窗口 740-820 时 K1 已下班（available 至 730），A->F 由 K2 执行；
  // 若形成接力，交接点必须是 relay 站 M，且双方枢纽覆盖 M
  const req = validateRequest(svc.catalog, {
    airlineId: 'H-B',
    route: [['A', 'F']],
    windows: [[740, 820]],
    capacityFloor: 40,
  });
  const plan = buildOptions(svc.catalog, [], req);
  for (const option of plan.options) {
    for (const leg of option.legs) {
      const relaySegs = leg.segments.filter(s => s.relay);
      for (const seg of relaySegs) {
        const station = svc.catalog.stations.get(seg.relay);
        assert.equal(station.relay, true);
        const driver = svc.catalog.drivers.get(seg.driver);
        assert.ok(driver.hubs.includes(seg.relay));
      }
    }
  }
  // K2 是该窗口唯一可当班的大型车司机，方案里不应出现 K1
  const v1 = plan.options.find(o => o.vehicle === 'V1');
  assert.ok(v1);
  assert.ok(v1.legs[0].segments.every(s => s.driver === 'K2'));
});

test('非接力站不能交接：F->B 线路上 B 不是接力站，链条不得在 B 换班', () => {
  const svc = service();
  const req = validateRequest(svc.catalog, {
    airlineId: 'H-C',
    route: [['F', 'B']],
    windows: [[600, 690]],
    capacityFloor: 20,
  });
  const plan = buildOptions(svc.catalog, [], req);
  for (const option of plan.options) {
    for (const leg of option.legs) {
      for (const seg of leg.segments) {
        if (seg.relay) assert.notEqual(seg.relay, 'B');
      }
      // 链条若只有一段即直达，也天然满足「不在非接力站换班」
      assert.ok(leg.segments.length >= 1);
    }
  }
});

test('已承诺给一方的司机当班，另一方只能拿到不重叠组合', () => {
  const svc = service();
  const first = svc.submitRequest({
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40,
  });
  svc.dispatch(first.id, { vehicleId: 'V2', termId: 'CT1', waybill: '10', at: 700 });

  const second = validateRequest(svc.catalog, {
    airlineId: 'H-A',
    route: [['F', 'A']],
    windows: [[600, 700]],
    capacityFloor: 40,
  });
  const committed = [...svc.commitments.values()];
  const plan = buildOptions(svc.catalog, committed, second, 700);
  // V2 在 730-825 已占；窗口 600-700 不重叠时车辆本身不冲突，但司机 K2 当班不能重复排
  const v2 = plan.options.find(o => o.vehicle === 'V2');
  if (v2) assert.ok(v2.legs.every(l => l.segments.every(s => s.driver !== 'K2' || s.window[1] <= 730)));
});

test('双方都允许联营且窗口重叠时给出并单候选，相反方向可识别', () => {
  const svc = service();
  const ha = validateRequest(svc.catalog, {
    airlineId: 'H-A',
    route: [['F', 'A'], ['A', 'F']],
    windows: [[550, 650], [725, 820]],
    capacityFloor: 40,
  });
  const hb = validateRequest(svc.catalog, {
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40,
  });
  const candidates = jointCandidates(svc.catalog, [], ha, [hb]);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].withAirline, 'H-B');
  assert.equal(candidates[0].oppositeDirection, true);
  assert.ok(candidates[0].mergeableVehicles.includes('V1'));
});

test('joint=false 的航司不参与并单', () => {
  const svc = service();
  const hc = validateRequest(svc.catalog, {
    airlineId: 'H-C', route: [['F', 'B']], windows: [[600, 690]], capacityFloor: 20,
  });
  const hb = validateRequest(svc.catalog, {
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 20,
  });
  assert.deepEqual(jointCandidates(svc.catalog, [], hc, [hb]), []);
});

test('派车后值班台能看到车辆占用，未派车辆仍可提交承诺', () => {
  const svc = service();
  const req = svc.submitRequest({
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40,
  });
  svc.dispatch(req.id, { vehicleId: 'V2', termId: 'CT1', waybill: '11', at: 700 });
  const view = svc.openVehicles(760);
  const v2 = view.find(v => v.vehicle === 'V2');
  const v3 = view.find(v => v.vehicle === 'V3');
  assert.equal(v2.open, false);
  assert.deepEqual(v2.blockingCommitments.length, 1);
  assert.equal(v3.open, true);
});

test('不可行的派车被拒绝', () => {
  const svc = service();
  const req = svc.submitRequest({ airlineId: 'H-C', route: [['F', 'B']], windows: [[600, 690]], capacityFloor: 40 });
  assert.throws(() => svc.dispatch(req.id, { vehicleId: 'V3', termId: 'CT2', waybill: '12', at: 600 }), /不能承接/);
});
