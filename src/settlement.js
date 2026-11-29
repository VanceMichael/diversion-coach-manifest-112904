// 结算域：按实际执行过的路线与双方合约确认费用归属。
//
// 费用规则（金额单位：分；里程：整千米）：
// 1. 调度前取消：不收费。
// 2. 发车后、未进入载客段的取消：承担自己的已执行里程与合同保底的较小者，再受取消上限约束。
// 3. 已进入载客段：按保底与实际自用里程的较大者结算（不受取消上限约束）。
// 4. 公共空驶：必须有实际回报证据、且该运单实际服务两个及以上承诺，
//    且各方合同 shared=true；按各航司合同保底里程比例分摊。其他费项不共享。
// 5. 结算只认承诺身份与回报事实；后改的订单名义不能挪动已经发生的共用费用。

export class SettlementError extends Error {}

function rateFor(catalog, commitment) {
  const term = catalog.terms.get(commitment.termId);
  if (!term) throw new SettlementError(`合同无来源：${commitment.termId}`);
  return term;
}

function airlineFor(catalog, commitment) {
  const airline = catalog.airlines.get(commitment.airlineId);
  if (!airline) throw new SettlementError(`航司无来源：${commitment.airlineId}`);
  return airline;
}

/** 按保底里程比例分摊公共空驶费（最大余数法保证分毫不差） */
function allocatePool(totalCents, commitments) {
  const totalMinimum = commitments.reduce((s, c) => s + c.minimumKm, 0);
  const exact = commitments.map(c => (totalCents * c.minimumKm) / totalMinimum);
  const floored = exact.map(v => Math.floor(v));
  let remainder = totalCents - floored.reduce((s, v) => s + v, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - floored[i] }))
    .sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (remainder === 0) break;
    floored[i] += 1;
    remainder -= 1;
  }
  return floored;
}

/**
 * 对单个运单做一次结算。
 * @param ledger FactLedger
 * @param waybillCommitments 该运单上已生效的承诺（dispatch 时冻结）
 */
export function settleWaybill(catalog, ledger, waybill, waybillCommitments, runId) {
  const commitments = waybillCommitments.map(c => ({
    ...c,
    minimumKm: c.minimumKm ?? airlineFor(catalog, c).minimum,
  }));

  const positioning = ledger.positioningFacts(waybill);
  const occupied = ledger.occupiedFacts(waybill);
  const consentSet = new Set(commitments.map(c => c.airlineId));
  const sharedAllowed = commitments.every(c => rateFor(catalog, c).shared);
  const multiParty = new Set(positioning.map(f => f.consent_ref)).size >= 2 || commitments.length >= 2;

  // 公共空驶池：有证据 + 多承诺 + 各方合同允许共享
  const poolFacts = positioning.filter(
    f => consentSet.has(f.consent_ref) && multiParty && sharedAllowed,
  );
  const poolCents = poolFacts.reduce((sum, f) => sum + f.km * rateFor(
    catalog,
    commitments.find(c => c.airlineId === f.consent_ref),
  ).rate, 0);
  const shares = poolCents > 0 ? allocatePool(poolCents, commitments) : commitments.map(() => 0);

  // 专属定位：不属于共享池的定位事实，按回报上的承诺方各自承担
  const exclusiveFacts = positioning.filter(f => !poolFacts.includes(f));
  const exclusiveKm = new Map();
  for (const c of commitments) exclusiveKm.set(c.airlineId, 0);
  for (const f of exclusiveFacts) {
    if (!exclusiveKm.has(f.consent_ref)) exclusiveKm.set(f.consent_ref, 0);
    exclusiveKm.set(f.consent_ref, exclusiveKm.get(f.consent_ref) + f.km);
  }

  const bills = commitments.map((c, index) => {
    const airline = airlineFor(catalog, c);
    const term = rateFor(catalog, c);
    const ownOccupiedKm = occupied
      .filter(f => f.consent_ref === c.airlineId)
      .reduce((s, f) => s + f.km, 0);
    const hasOwnOccupied = ownOccupiedKm > 0;
    const noFactsAtAll = positioning.length === 0 && occupied.length === 0;

    const lines = [];
    const sharedCents = shares[index];
    if (sharedCents > 0) {
      lines.push({
        kind: 'shared_positioning',
        cents: sharedCents,
        basis: { poolKm: poolFacts.reduce((s, f) => s + f.km, 0), ratio: c.minimumKm },
      });
    }

    const ownExclusiveKm = exclusiveKm.get(c.airlineId) ?? 0;
    const exclusiveCents = ownExclusiveKm * term.rate;
    if (exclusiveCents > 0) {
      lines.push({ kind: 'exclusive_positioning', km: ownExclusiveKm, cents: exclusiveCents });
    }

    let stage;
    if (noFactsAtAll) {
      // 规则 1：车辆尚未开始本方段，调度前放弃 —— 不收费
      stage = 'pre_dispatch_cancel';
    } else if (!hasOwnOccupied) {
      // 规则 2：已空驶但未载客
      stage = 'pre_occupied_cancel';
      const serviceKm = Math.min(ownExclusiveKm, c.minimumKm);
      const raw = serviceKm * term.rate;
      const serviceCents = Math.min(raw, airline.cancel_limit);
      if (serviceCents > 0) {
        lines.push({
          kind: 'cancellation_charge',
          km: serviceKm,
          cents: serviceCents,
          cappedByCancelLimit: raw > airline.cancel_limit,
        });
      }
    } else {
      // 规则 3：已载客，保底与实际自用取大
      stage = 'occupied';
      const serviceKm = Math.max(c.minimumKm, ownOccupiedKm);
      lines.push({
        kind: 'service',
        km: serviceKm,
        cents: serviceKm * term.rate,
        minimumKm: c.minimumKm,
        actualOccupiedKm: ownOccupiedKm,
      });
    }

    return {
      runId,
      waybill,
      commitmentId: c.id,
      airlineId: c.airlineId,
      carrier: airline.carrier,
      termId: term.id,
      stage,
      minimumKm: c.minimumKm,
      cancelLimit: airline.cancel_limit,
      lines,
      totalCents: lines.reduce((s, l) => s + l.cents, 0),
    };
  });

  return {
    runId,
    waybill,
    sharedPool: {
      applied: poolCents > 0,
      reason: poolCents > 0 ? null : !multiParty
        ? '运单未实际服务多个承诺，空驶不共享'
        : !sharedAllowed
          ? '存在 shared=false 的合同，公共空驶不得共享'
          : '无定位回报证据',
      facts: poolFacts.map(f => f.id),
      totalCents: poolCents,
    },
    bills,
    conflicts: ledger.timelineConflicts(waybill),
  };
}

/** 更正账本：作废链带来的里程/金额变化，逐航司可查「已结更正」 */
export function correctionLedger(catalog, ledger, previousRuns = [], commitments = []) {
  const rateByAirline = new Map();
  for (const c of commitments) {
    if (!rateByAirline.has(c.airlineId)) {
      rateByAirline.set(c.airlineId, catalog.terms.get(c.termId)?.rate ?? 0);
    }
  }
  // 没有承诺上下文时退回到任一可用合同费率（资料层面的估算）
  if (rateByAirline.size === 0 && catalog.terms.size > 0) {
    const fallback = [...catalog.terms.values()][0].rate;
    for (const airline of catalog.airlines.values()) rateByAirline.set(airline.id, fallback);
  }

  const chains = ledger.correctionChains();

  return chains.map(chain => {
    const airline = catalog.airlines.get(chain.consent_ref);
    const rate = rateByAirline.get(chain.consent_ref);
    const settledInRuns = previousRuns
      .filter(run => run.waybill === chain.waybill)
      .map(run => run.runId);
    return {
      ...chain,
      carrier: airline?.carrier ?? null,
      deltaCents: chain.deltaKm * rate,
      settledInRuns,
      note: '原始来件保留；更正只改变有效里程，不改变载客归属与承诺身份',
    };
  });
}
