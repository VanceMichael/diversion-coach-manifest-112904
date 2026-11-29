// 车队回报台账（Fact Ledger）
//
// 规则落地：
// - 回报只追加、不修改；车队标识 + waybill 定位一条运单，原始编号永远保留。
// - replace_empty 是原班组对「已完成空驶」的晚到更正：作废同一运单+车辆上
//   本司机早先的 empty 事实（如 R4 替换 R1），但作废链可复查。
// - correction 可带 corrects 指向被更正的事实；载客事实只允许同司机、同承诺方更正，
//   原队的晚到回报不能覆盖接班人的载客时段。
// - 时间线含首不含尾：空驶区间与他人载客区间相交时只标记冲突，载客归属不变，
//   晚到空驶仍可证明自己那部分空驶里程。
// - 换班证实：relay 事实 + 同运单同车辆的后继司机 + 时刻衔接 + 接力站可解析
//   （显式 station，或里程恰好落在接力站）+ 双方枢纽覆盖该站。

import { isWindow } from './time.js';

const POSITIONING_STAGES = new Set(['empty', 'replace_empty', 'relay']);

export class FactError extends Error {}

export class FactLedger {
  constructor(catalog) {
    this.catalog = catalog;
    /** @type {Array<object>} 运行期追加的事实，按收件顺序 */
    this.facts = [];
    this.#byId = new Map();
    /** factId -> 作废它的 factId */
    this.#supersededBy = new Map();
    // 资料目录里的种子回报登记为只读事实，并按收件顺序回放其替换/更正关系
    for (const seed of [...catalog.logs.values()].sort((a, b) => a.actual - b.actual)) {
      this.#byId.set(seed.id, seed);
      this.#applyCorrection(seed);
    }
  }

  #byId;
  #supersededBy;

  /** 追加一条车队回报；输入字段对齐演练资料 logs，可额外带 corrects/station/fleet */
  addFact(input) {
    const c = this.catalog;
    const id = input.id;
    if (!id || typeof id !== 'string') throw new FactError('回报缺少编号');
    if (this.#byId.has(id)) throw new FactError(`回报编号重复：${id}`);

    const vehicle = c.buses.get(input.vehicle);
    if (!vehicle) throw new FactError(`车辆无来源：${input.vehicle}`);
    const driver = c.drivers.get(input.driver);
    if (!driver) throw new FactError(`司机无来源：${input.driver}`);
    if (!c.airlines.has(input.consent_ref)) {
      throw new FactError(`承诺方无来源：${input.consent_ref}`);
    }
    if (!['empty', 'replace_empty', 'relay', 'occupied', 'correction'].includes(input.stage)) {
      throw new FactError(`阶段未知：${input.stage}`);
    }
    if (!Number.isInteger(input.km) || input.km < 0) throw new FactError(`回报 ${id} 里程不合法`);
    if (!isWindow([input.actual, input.arrived])) throw new FactError(`回报 ${id} 时刻不合法`);

    const fact = Object.freeze({
      id,
      vehicle: vehicle.id,
      driver: driver.id,
      fleet: input.fleet ?? vehicle.fleet,
      waybill: String(input.waybill),
      stage: input.stage,
      actual: input.actual,
      arrived: input.arrived,
      km: input.km,
      consent_ref: input.consent_ref,
      corrects: input.corrects ?? null,
      station: input.station ?? null,
      receivedAt: input.receivedAt ?? null,
    });

    this.#applyCorrection(fact);
    this.facts.push(fact);
    this.#byId.set(id, fact);
    return fact;
  }

  #applyCorrection(fact) {
    if (fact.stage === 'replace_empty') {
      // 原班组晚到的完整空驶回报：只作废同运单+车辆上本司机早先的 empty 事实。
      // relay 是独立的换班事实（对应接力站里程），不得被空驶更正覆盖。
      for (const earlier of this.#byId.values()) {
        if (
          earlier.waybill === fact.waybill &&
          earlier.vehicle === fact.vehicle &&
          earlier.driver === fact.driver &&
          earlier.stage === 'empty' &&
          !this.#supersededBy.has(earlier.id)
        ) {
          this.#supersededBy.set(earlier.id, fact.id);
        }
      }
      return;
    }

    if (fact.stage === 'correction' && fact.corrects) {
      const target = this.#byId.get(fact.corrects);
      if (!target) throw new FactError(`更正指向的事实不存在：${fact.corrects}`);
      if (target.waybill !== fact.waybill || target.vehicle !== fact.vehicle) {
        throw new FactError(`更正 ${fact.id} 与被更正事实不属于同一运单/车辆`);
      }
      if (target.stage === 'occupied' && (target.driver !== fact.driver || target.consent_ref !== fact.consent_ref)) {
        // 接班人的载客时段只能由接班人自己更正
        throw new FactError(`更正 ${fact.id} 不能覆盖他人的载客事实 ${target.id}`);
      }
      this.#supersededBy.set(target.id, fact.id);
    }
  }

  getFact(id) {
    return this.#byId.get(id) ?? this.catalog.logs.get(id);
  }

  isSuperseded(factId) {
    return this.#supersededBy.has(factId);
  }

  /** 作废链：[{ superseded, by, deltaKm }]，供更正账本复查 */
  correctionChains() {
    return [...this.#supersededBy.entries()].map(([superseded, by]) => {
      const oldFact = this.getFact(superseded);
      const newFact = this.getFact(by);
      return {
        superseded,
        by,
        waybill: oldFact.waybill,
        consent_ref: oldFact.consent_ref,
        deltaKm: newFact.km - oldFact.km,
      };
    });
  }

  factsOfWaybill(waybill) {
    const key = String(waybill);
    const seed = [...this.catalog.logs.values()].filter(r => String(r.waybill) === key);
    return [...seed, ...this.facts.filter(f => f.waybill === key)].sort((a, b) => a.actual - b.actual);
  }

  waybills() {
    const set = new Set();
    for (const r of this.catalog.logs.values()) set.add(String(r.waybill));
    for (const f of this.facts) set.add(f.waybill);
    return [...set].sort();
  }

  /** 有效事实：未被作废链替换的事实 */
  effectiveFacts(waybill) {
    return this.factsOfWaybill(waybill).filter(f => !this.#supersededBy.has(f.id));
  }

  /**
   * 时间线冲突：定位/空驶事实的区间与他人载客区间相交。
   * 载客事实保持干净；晚到空驶仍计入空驶里程，只是不能覆盖载客时段。
   */
  timelineConflicts(waybill) {
    const effective = this.effectiveFacts(waybill);
    const occupied = effective.filter(f => f.stage === 'occupied');
    const conflicts = [];
    for (const f of effective) {
      if (f.stage === 'occupied') continue;
      const hit = occupied.find(
        o => f.actual < o.arrived && o.actual < f.arrived,
      );
      if (hit) {
        conflicts.push({
          fact: f.id,
          overlapsOccupied: hit.id,
          waybill,
          note: '晚到/定位回报与载客时段相交，仅证明自身空驶，不改变载客归属',
        });
      }
    }
    return conflicts;
  }

  /** 解析接力站：显式 station 优先，否则用里程匹配接力站距离 */
  #resolveRelayStation(relayFact) {
    if (relayFact.station) {
      const s = this.catalog.stations.get(relayFact.station);
      return s && s.relay ? s.id : null;
    }
    for (const s of this.catalog.stations.values()) {
      if (s.relay && s.distance === relayFact.km) return s.id;
    }
    return null;
  }

  /**
   * 换班证实。对运单上每一次司机交接给出 confirmed / pending / denied。
   * 值班台据此回答「哪次换班未获证实」。
   */
  handovers(waybill) {
    const effective = this.effectiveFacts(waybill);
    const result = [];

    for (const relay of effective.filter(f => f.stage === 'relay')) {
      const station = this.#resolveRelayStation(relay);
      const successor = effective
        .filter(f => f.vehicle === relay.vehicle && f.driver !== relay.driver)
        .sort((a, b) => a.actual - b.actual)[0];

      const reasons = [];
      if (!station) reasons.push('接力站无法解析（非接力站或里程不符）');
      if (!successor) reasons.push('缺少后继司机的回报');
      if (station) {
        const outgoing = this.catalog.drivers.get(relay.driver);
        if (!outgoing.hubs.includes(station)) reasons.push(`交出司机 ${outgoing.id} 不覆盖接力站 ${station}`);
        if (successor) {
          const incoming = this.catalog.drivers.get(successor.driver);
          if (!incoming.hubs.includes(station)) reasons.push(`接车司机 ${incoming.id} 不覆盖接力站 ${station}`);
        }
      }
      if (successor && successor.actual < relay.arrived) {
        reasons.push('接班时刻早于交车到达时刻，时刻不衔接');
      }

      const status = reasons.length === 0 ? 'confirmed' : successor ? 'denied' : 'pending';
      result.push({
        waybill,
        station,
        relayLog: relay.id,
        outgoingDriver: relay.driver,
        incomingDriver: successor?.driver ?? null,
        successorLog: successor?.id ?? null,
        status,
        reasons,
      });
    }

    // 没有 relay 事实但司机发生了切换：同样属于未获证实的换班
    const drivers = [...new Set(effective.map(f => f.driver))];
    const knownRelayPairs = new Set(result.map(h => `${h.outgoingDriver}>${h.incomingDriver}`));
    if (drivers.length > 1 && result.length === 0) {
      result.push({
        waybill,
        station: null,
        relayLog: null,
        outgoingDriver: null,
        incomingDriver: null,
        successorLog: null,
        status: 'pending',
        reasons: ['司机已切换但缺少 relay 交接回报'],
      });
    } else if (drivers.length > 1) {
      for (const h of result) {
        if (h.status !== 'confirmed' && !knownRelayPairs.has(`${h.outgoingDriver}>${h.incomingDriver}`)) {
          h.status = 'pending';
        }
      }
    }
    return result;
  }

  unconfirmedHandovers() {
    return this.waybills()
      .flatMap(w => this.handovers(w))
      .filter(h => h.status !== 'confirmed');
  }

  /** 有效定位（空驶/接力）事实 */
  positioningFacts(waybill) {
    return this.effectiveFacts(waybill).filter(f => POSITIONING_STAGES.has(f.stage));
  }

  /** 有效载客事实 */
  occupiedFacts(waybill) {
    return this.effectiveFacts(waybill).filter(f => f.stage === 'occupied');
  }

  /** 某承诺方在某运单上的有效里程（按事实类别） */
  effectiveKm(waybill, consentRef, kind) {
    const facts = kind === 'occupied' ? this.occupiedFacts(waybill) : this.positioningFacts(waybill);
    return facts
      .filter(f => f.consent_ref === consentRef)
      .reduce((sum, f) => sum + f.km, 0);
  }
}
