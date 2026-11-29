// 应用服务门面：航司包车服务的唯一用例入口。
// 乘客名单不由本服务保管 —— 这里只处理整车任务、车队回报与费用归属。

import { buildCatalog } from './catalog.js';
import { FactLedger } from './facts.js';
import { validateRequest, buildOptions, jointCandidates, openVehicles } from './planning.js';
import { settleWaybill, correctionLedger } from './settlement.js';
import { EventStore } from './store.js';

export class ServiceError extends Error {}

export class CharterService {
  constructor(records, { store = new EventStore(), idPrefix = 'C' } = {}) {
    this.catalog = buildCatalog(records);
    this.ledger = new FactLedger(this.catalog);
    this.store = store;
    this.idPrefix = idPrefix;
    /** @type {Map<string, object>} requestId -> request */
    this.requests = new Map();
    /** @type {Map<string, object>} commitmentId -> commitment */
    this.commitments = new Map();
    /** @type {Array<object>} 不可变结算快照 */
    this.settlements = [];
  }

  #id(kind) {
    return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  // ---------- 航司侧 ----------

  /** 航司递交整车任务：取车时段、线路、车型/运力下限、联营与最迟决定时刻 */
  submitRequest(input) {
    const request = validateRequest(this.catalog, input);
    const id = this.#id(this.idPrefix);
    const record = Object.freeze({ id, status: 'open', ...request });
    this.requests.set(id, record);
    this.store.append('request.submitted', { ...record, at: input.submittedAt });
    return record;
  }

  /** 查询一台车（或全部可行车辆）的接班组合 */
  quote(requestId, atMinute = null) {
    const request = this.#requireRequest(requestId);
    const committed = [...this.commitments.values()].filter(c => c.status === 'active');
    const plan = buildOptions(this.catalog, committed, request, atMinute);
    return {
      requestId,
      options: plan.options,
      rejections: plan.rejections,
      joint: jointCandidates(
        this.catalog,
        committed,
        request,
        [...this.requests.values()].filter(r => r.status === 'open' && r.id !== requestId),
        atMinute,
      ),
    };
  }

  /** 按选定车辆与合同生成承诺并派车；承诺身份自此冻结，后续订单改名不影响结算 */
  dispatch(requestId, { vehicleId, termId, waybill, at, decideBy = null }) {
    const request = this.#requireRequest(requestId);
    const committed = [...this.commitments.values()].filter(c => c.status === 'active');
    // 同一运单上双方都允许联营时，既有承诺不再按排他占用拦截（窗口重叠正是拼车场景）
    const allowJointWith = committed
      .filter(c =>
        c.waybill === String(waybill) &&
        request.joint &&
        this.requests.get(c.requestId)?.joint,
      )
      .map(c => c.id);
    const plan = buildOptions(this.catalog, committed, request, at, { allowJointWith });
    const option = plan.options.find(o => o.vehicle === vehicleId);
    if (!option) {
      const reason = plan.rejections.find(r => r.vehicle === vehicleId)?.reason ?? '无可行组合';
      throw new ServiceError(`车辆 ${vehicleId} 不能承接该任务：${reason}`);
    }
    if (termId && !option.terms.includes(termId)) {
      throw new ServiceError(`合同 ${termId} 不适用于车辆 ${vehicleId}`);
    }
    if (!termId && option.terms.length === 0) throw new ServiceError('缺少适用合同费率');
    const finalTerm = termId ?? option.terms[0];

    const airline = this.catalog.airlines.get(request.airlineId);
    const id = this.#id('P');
    const commitment = Object.freeze({
      id,
      requestId,
      airlineId: request.airlineId,
      termId: finalTerm,
      vehicleId,
      waybill: String(waybill),
      minimumKm: airline.minimum,
      cancelLimit: airline.cancel_limit,
      decideBy: decideBy ?? request.decideBy,
      dispatchedAt: at,
      status: 'active',
      legs: option.legs,
    });
    this.commitments.set(id, commitment);
    this.requests.set(requestId, Object.freeze({ ...request, status: 'dispatched' }));
    this.store.append('commitment.dispatched', { ...commitment, at });
    return commitment;
  }

  /**
   * 放弃车辆尚未开始的本方段。
   * 无任何本方回报事实 = 调度前放弃，免费；已发生事实则保留承诺，由结算按阶段计费。
   */
  abandon(commitmentId, { at } = {}) {
    const commitment = this.#requireCommitment(commitmentId);
    const ownFacts = this.ledger
      .factsOfWaybill(commitment.waybill)
      .filter(f => f.consent_ref === commitment.airlineId && !this.ledger.isSuperseded(f.id));
    if (ownFacts.length === 0) {
      const updated = Object.freeze({ ...commitment, status: 'abandoned_pre_dispatch', abandonedAt: at ?? null });
      this.commitments.set(commitmentId, updated);
      this.store.append('commitment.abandoned', { commitmentId, waybill: commitment.waybill, at });
      return { commitmentId, status: updated.status, charge: null };
    }
    return {
      commitmentId,
      status: commitment.status,
      charge: '车辆已开始本方段，放弃请求已登记，费用按包车合同阶段在结算时确认',
    };
  }

  /** 航司逐趟查看本方当前责任（未结口径）与已结更正 */
  airlineView(airlineId) {
    if (!this.catalog.airlines.has(airlineId)) throw new ServiceError(`航司无来源：${airlineId}`);
    const own = [...this.commitments.values()].filter(c => c.airlineId === airlineId);
    return own.map(c => {
      const waybill = c.waybill;
      const positioningKm = this.ledger.effectiveKm(waybill, airlineId, 'positioning');
      const occupiedKm = this.ledger.effectiveKm(waybill, airlineId, 'occupied');
      const settledBills = this.settlements.flatMap(s => s.bills).filter(b => b.commitmentId === c.id);
      return {
        commitmentId: c.id,
        waybill,
        status: c.status,
        independentMinimumKm: c.minimumKm,
        independentCancelLimit: c.cancelLimit,
        currentLiability: {
          effectivePositioningKm: positioningKm,
          effectiveOccupiedKm: occupiedKm,
          stage: occupiedKm > 0 ? 'occupied' : positioningKm > 0 ? 'pre_occupied_cancel' : 'pre_dispatch_cancel',
        },
        settled: settledBills,
        settledCorrections: correctionLedger(
          this.catalog,
          this.ledger,
          this.settlements,
          [...this.commitments.values()],
        )
          .filter(x => x.consent_ref === airlineId),
      };
    });
  }

  // ---------- 车队侧 ----------

  /** 车队按运单号回报驾驶员、车辆、班组与里程事实（只追加） */
  reportFact(input) {
    const fact = this.ledger.addFact(input);
    this.store.append('fact.recorded', { ...fact, at: fact.receivedAt });
    return fact;
  }

  // ---------- 值班台 ----------

  /** 哪些车还可以提交承诺 */
  openVehicles(atMinute) {
    return openVehicles(
      this.catalog,
      [...this.commitments.values()].filter(c => c.status === 'active'),
      atMinute,
    );
  }

  /** 哪次换班未获证实 */
  unconfirmedHandovers() {
    return this.ledger.unconfirmedHandovers();
  }

  handovers(waybill) {
    return this.ledger.handovers(waybill);
  }

  // ---------- 联营主办方结算 ----------

  /** 对一条运单做结算并留不可变快照；新结算只能另开 runId，旧快照保留 */
  settle(waybill, { runId = this.#id('run') } = {}) {
    const key = String(waybill);
    const list = [...this.commitments.values()].filter(
      c => c.waybill === key && c.status !== 'abandoned_pre_dispatch',
    );
    if (list.length === 0) throw new ServiceError(`运单 ${waybill} 上没有生效承诺`);
    const result = settleWaybill(this.catalog, this.ledger, key, list, runId);
    this.settlements.push(Object.freeze(result));
    this.store.append('settlement.run', { runId, waybill: key, at: null });
    return result;
  }

  /** 已结更正（支持「对上月数据的更正」复查） */
  corrections() {
    return correctionLedger(
      this.catalog,
      this.ledger,
      this.settlements,
      [...this.commitments.values()],
    );
  }

  #requireRequest(id) {
    const r = this.requests.get(id);
    if (!r) throw new ServiceError(`请求不存在：${id}`);
    return r;
  }

  #requireCommitment(id) {
    const c = this.commitments.get(id);
    if (!c) throw new ServiceError(`承诺不存在：${id}`);
    return c;
  }
}
