// 规划域：航司整车任务（请求/承诺）与车队排班的撮合。
//
// 关键规则：
// - 运力下限、车型/准驾、司机当班窗口、换班枢纽逐项校验。
// - 去回程承诺必须能回始发站：车的停放站与线路闭合，或存在合法接力链。
//   拿一台回不了始发站的车冒充完整报价会被剔除。
// - 已承诺给一方的司机当班，对另一方只能给出不重叠的组合。
// - 双方都允许联营且窗口允许时，才能给出并单候选（来回拼车省一次空驶）。

import { overlaps, disjointAll } from './time.js';

export class PlanningError extends Error {}

/** 航司递交的整车任务 */
export function validateRequest(catalog, input) {
  const airline = catalog.airlines.get(input.airlineId);
  if (!airline) throw new PlanningError(`航司无来源：${input.airlineId}`);
  if (!Array.isArray(input.route) || input.route.length === 0) {
    throw new PlanningError('请求缺少线路');
  }
  for (const [from, to] of input.route) {
    if (!catalog.stations.has(from) || !catalog.stations.has(to)) {
      throw new PlanningError(`线路站点无来源：${from}-${to}`);
    }
  }
  if (input.route.length !== (input.windows ?? airline.windows).length) {
    throw new PlanningError('线路段数与取车时段数不一致');
  }
  for (const w of input.windows ?? airline.windows) {
    if (!Array.isArray(w) || w[0] >= w[1]) throw new PlanningError('取车时段不合法');
  }
  if (input.capacityFloor != null && (!Number.isInteger(input.capacityFloor) || input.capacityFloor <= 0)) {
    throw new PlanningError('运力下限不合法');
  }
  if (input.decideBy != null && !Number.isInteger(input.decideBy)) {
    throw new PlanningError('最迟决定时刻不合法');
  }
  return {
    airlineId: airline.id,
    route: input.route.map(([from, to]) => [from, to]),
    windows: (input.windows ?? airline.windows).map(w => [w[0], w[1]]),
    capacityFloor: input.capacityFloor ?? 0,
    joint: input.joint ?? airline.joint,
    decideBy: input.decideBy ?? null,
    submittedAt: input.submittedAt ?? null,
  };
}

function legKm(catalog, from, to) {
  return Math.abs(catalog.stations.get(to).distance - catalog.stations.get(from).distance);
}

/** 车辆是否满足运力下限（合同门槛只在选费率时才适用，不构成车辆硬门槛） */
function busFits(catalog, bus, request) {
  return bus.capacity >= request.capacityFloor;
}

/** 适用的合同费率（运力达到合同门槛） */
export function applicableTerms(catalog, bus, request) {
  return [...catalog.terms.values()]
    .filter(t => bus.capacity >= t.minimum_capacity)
    .map(t => t.id);
}

/**
 * 一辆车在某个线路段上的司机接力链；走不通返回 null。
 * 规则（以演练资料 R1-R3 为准：V1 属 fleet-rose，接班司机 K2 属 fleet-pine）：
 * - 司机不强制与车辆同车队，持对应准驾车型即可；
 * - 当班时段与取车窗口有交集即可，实际执行时刻落在窗口内（交接时刻由回报证实）；
 * - 枢纽只在接力站强制双方覆盖；线路终点站由车辆停放站/闭合线路负责。
 */
function driverChain(catalog, bus, from, to, window, takenWindows) {
  const candidates = [...catalog.drivers.values()].filter(d =>
    d.licensed.includes(bus.type) &&
    overlaps(d.available, window) &&
    disjointAll([window], takenWindows.get(d.id) ?? []),
  );

  // 直达：单个司机，且其枢纽覆盖始发站（终点站由车辆停放站闭合）
  const direct = candidates.find(d => d.hubs.includes(from));
  if (direct) {
    return [{ driver: direct.id, from, to, window, relay: null }];
  }

  // 接力：只允许在 relay 站交接，交接双方枢纽都覆盖该站
  for (const relay of catalog.stations.values()) {
    if (!relay.relay || relay.id === from || relay.id === to) continue;
    const between = (a, b) => Math.min(
      catalog.stations.get(a).distance,
      catalog.stations.get(b).distance,
    ) < relay.distance && relay.distance < Math.max(
      catalog.stations.get(a).distance,
      catalog.stations.get(b).distance,
    );
    if (!between(from, to)) continue;

    const first = candidates.find(d => d.hubs.includes(from) && d.hubs.includes(relay.id));
    const second = candidates.find(d => d.hubs.includes(relay.id));
    if (first && second && first.id !== second.id) {
      return [
        { driver: first.id, from, to: relay.id, window, relay: relay.id },
        { driver: second.id, from: relay.id, to, window, relay: relay.id },
      ];
    }
  }
  return null;
}

/**
 * 枚举还能接班的车辆/司机组合。
 * @param commitments 已生效的承诺（dispatch 后冻结）
 * @param options.allowJointWith 与本请求可联营的承诺 id：其车辆/司机窗口重叠不再算排他冲突
 */
export function buildOptions(catalog, commitments, request, atMinute = null, { allowJointWith = [] } = {}) {
  const jointSet = new Set(allowJointWith);
  const takenWindows = new Map(); // driverId -> 已占窗口
  const takenBusWindows = new Map(); // vehicleId -> 已占窗口
  for (const c of commitments) {
    if (atMinute != null && c.decideBy != null && c.decideBy < atMinute) continue;
    if (jointSet.has(c.id)) continue; // 联营共用：窗口重叠由并单候选负责，不做排他拦截
    for (const leg of c.legs) {
      takenBusWindows.set(c.vehicleId, [...(takenBusWindows.get(c.vehicleId) ?? []), leg.window]);
      for (const seg of leg.segments) {
        takenWindows.set(seg.driver, [...(takenWindows.get(seg.driver) ?? []), seg.window]);
      }
    }
  }

  const options = [];
  const rejections = [];

  for (const bus of catalog.buses.values()) {
    if (!busFits(catalog, bus, request)) {
      rejections.push({ vehicle: bus.id, reason: `运力 ${bus.capacity} 低于下限 ${request.capacityFloor}` });
      continue;
    }

    const legs = [];
    let feasible = true;
    for (let i = 0; i < request.route.length; i++) {
      const [from, to] = request.route[i];
      const window = request.windows[i];
      if ((takenBusWindows.get(bus.id) ?? []).some(w => overlaps(w, window))) {
        feasible = false;
        rejections.push({ vehicle: bus.id, reason: `车辆在窗口 ${window.join('-')} 已有承诺` });
        break;
      }
      const chain = driverChain(catalog, bus, from, to, window, takenWindows);
      if (!chain) {
        feasible = false;
        rejections.push({ vehicle: bus.id, reason: `段 ${from}-${to} 无可用司机接力链` });
        break;
      }
      legs.push({ from, to, km: legKm(catalog, from, to), window, segments: chain });
    }
    if (!feasible) continue;

    // 去回程闭合校验：线路终点必须能回到始发站（环回线路或末段即始发站）
    const origin = request.route[0][0];
    const lastStop = request.route.at(-1)[1];
    const backToOrigin = lastStop === origin || bus.depot === origin;
    if (request.route.length > 1 && !backToOrigin) {
      rejections.push({ vehicle: bus.id, reason: `去回程无法回到始发站 ${origin}（末站 ${lastStop}，停放 ${bus.depot}）` });
      continue;
    }

    options.push({
      vehicle: bus.id,
      fleet: bus.fleet,
      type: bus.type,
      capacity: bus.capacity,
      depot: bus.depot,
      terms: applicableTerms(catalog, bus, request),
      backToOrigin,
      legs,
    });
  }

  return { options, rejections };
}

/**
 * 并单候选：两家航司都允许联营，存在窗口重叠且线路能在同一台车上衔接。
 * 每方仍各自保留独立保底里程与取消上限（结算域处理）。
 */
export function jointCandidates(catalog, commitments, request, otherRequests, atMinute = null) {
  if (!request.joint) return [];
  const own = buildOptions(catalog, commitments, request, atMinute);
  const result = [];

  for (const other of otherRequests) {
    if (other.airlineId === request.airlineId || !other.joint) continue;
    if (atMinute != null && other.decideBy != null && other.decideBy < atMinute) continue;

    const sharedWindows = [];
    for (const a of request.windows) {
      for (const b of other.windows) {
        if (overlaps(a, b)) {
          sharedWindows.push([Math.max(a[0], b[0]), Math.min(a[1], b[1])]);
        }
      }
    }
    if (sharedWindows.length === 0) continue;

    const ownStations = new Set(request.route.flat());
    const sharedStations = other.route.flat().filter(s => ownStations.has(s));
    if (sharedStations.length === 0) continue;

    const otherPlan = buildOptions(catalog, commitments, other, atMinute);
    const mergeableVehicles = own.options
      .filter(o => otherPlan.options.some(p => p.vehicle === o.vehicle))
      .map(o => o.vehicle);
    if (mergeableVehicles.length === 0) continue;

    result.push({
      withAirline: other.airlineId,
      sharedWindows,
      sharedStations: [...new Set(sharedStations)],
      oppositeDirection: request.route.some(([f, t], i) => {
        const rev = other.route.find(([f2, t2]) => f2 === t && t2 === f);
        return Boolean(rev);
      }),
      mergeableVehicles,
      note: '来回拼车只共享实际发生且有证据的公共空驶；保底与取消上限各自独立',
    });
  }
  return result;
}

/** 值班台：哪些车还可以提交承诺 */
export function openVehicles(catalog, commitments, atMinute) {
  return [...catalog.buses.values()].map(bus => {
    const blocking = commitments.filter(c =>
      c.vehicleId === bus.id &&
      c.legs.some(l => overlaps(l.window, [atMinute, atMinute + 1]) || l.window[0] >= atMinute),
    );
    const driverAvailable = [...catalog.drivers.values()].some(
      d => d.fleet === bus.fleet && d.licensed.includes(bus.type) && d.available[1] > atMinute,
    );
    return {
      vehicle: bus.id,
      fleet: bus.fleet,
      open: blocking.length === 0 && driverAvailable,
      blockingCommitments: blocking.map(c => c.id),
      driverAvailable,
    };
  });
}
