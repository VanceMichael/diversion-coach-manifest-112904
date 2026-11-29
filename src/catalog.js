// 资料目录：把演练资料（records.json）按领域归类，并做字段级校验。
// 目录中的记录都是「来件事实」，保留原始编号，不做任何就地修改。

const STAGE_KINDS = {
  empty: 'positioning',
  replace_empty: 'positioning',
  relay: 'positioning',
  occupied: 'occupied',
  correction: 'correction',
};

export class CatalogError extends Error {}

/** 校验并索引演练资料，返回只读目录对象 */
export function buildCatalog(records) {
  const required = ['stations', 'airlines', 'drivers', 'buses', 'terms', 'logs'];
  for (const kind of required) {
    if (!Array.isArray(records[kind])) throw new CatalogError(`资料缺少类别：${kind}`);
  }

  const byId = new Map();
  const index = rows => {
    const map = new Map();
    for (const row of rows) {
      if (!row.id || typeof row.id !== 'string') throw new CatalogError('存在没有编号的原始记录');
      if (map.has(row.id)) throw new CatalogError(`编号重复：${row.id}`);
      map.set(row.id, row);
      byId.set(row.id, row);
    }
    return map;
  };

  const stations = index(records.stations);
  const airlines = index(records.airlines);
  const drivers = index(records.drivers);
  const buses = index(records.buses);
  const terms = index(records.terms);
  const logs = index(records.logs);

  // 站点：距离必须单调，接力站才能用于交接
  let prevDistance = -Infinity;
  for (const s of stations.values()) {
    if (!Number.isInteger(s.distance) || s.distance < prevDistance) {
      throw new CatalogError(`站点 ${s.id} 距离不合法`);
    }
    prevDistance = s.distance;
  }

  // 航司：窗口、最低运力、保底里程与取消上限
  for (const a of airlines.values()) {
    if (!Array.isArray(a.windows) || a.windows.length === 0) {
      throw new CatalogError(`航司 ${a.id} 缺少取车时段`);
    }
    for (const w of a.windows) {
      if (!Array.isArray(w) || w[0] >= w[1]) throw new CatalogError(`航司 ${a.id} 窗口不合法`);
    }
    if (!Number.isInteger(a.minimum) || a.minimum <= 0) {
      throw new CatalogError(`航司 ${a.id} 保底里程不合法`);
    }
    if (!Number.isInteger(a.cancel_limit) || a.cancel_limit < 0) {
      throw new CatalogError(`航司 ${a.id} 取消上限不合法`);
    }
  }

  // 司机：执照、可当班时段、换班枢纽
  for (const d of drivers.values()) {
    if (!Array.isArray(d.licensed) || d.licensed.length === 0) {
      throw new CatalogError(`司机 ${d.id} 缺少准驾车型`);
    }
    if (!Array.isArray(d.available) || d.available[0] >= d.available[1]) {
      throw new CatalogError(`司机 ${d.id} 当班时段不合法`);
    }
    for (const hub of d.hubs ?? []) {
      if (!stations.has(hub)) throw new CatalogError(`司机 ${d.id} 的枢纽 ${hub} 不存在`);
    }
  }

  // 车辆：车型、运力、停放站
  for (const b of buses.values()) {
    if (!Number.isInteger(b.capacity) || b.capacity <= 0) {
      throw new CatalogError(`车辆 ${b.id} 运力不合法`);
    }
    if (!stations.has(b.depot)) throw new CatalogError(`车辆 ${b.id} 的停放站 ${b.depot} 不存在`);
  }

  // 合同费率
  for (const t of terms.values()) {
    if (!Number.isInteger(t.rate) || t.rate <= 0) throw new CatalogError(`合同 ${t.id} 费率不合法`);
    if (!Number.isInteger(t.minimum_capacity) || t.minimum_capacity <= 0) {
      throw new CatalogError(`合同 ${t.id} 最低运力不合法`);
    }
  }

  // 车队回报（logs）：车队标识 + waybill 才能惟一定位，引用必须有来源
  const waybillKeys = new Set();
  for (const log of logs.values()) {
    if (!drivers.has(log.driver)) throw new CatalogError(`回报 ${log.id} 的司机 ${log.driver} 无来源`);
    if (!buses.has(log.vehicle)) throw new CatalogError(`回报 ${log.id} 的车辆 ${log.vehicle} 无来源`);
    if (!airlines.has(log.consent_ref)) throw new CatalogError(`回报 ${log.id} 的承诺方 ${log.consent_ref} 无来源`);
    if (!STAGE_KINDS[log.stage]) throw new CatalogError(`回报 ${log.id} 的阶段 ${log.stage} 未知`);
    if (!Number.isInteger(log.km) || log.km < 0) throw new CatalogError(`回报 ${log.id} 里程不合法`);
    if (log.actual > log.arrived) throw new CatalogError(`回报 ${log.id} 的时刻倒挂`);
    const key = `${log.fleet ?? buses.get(log.vehicle).fleet}/${log.waybill}`;
    waybillKeys.add(key);
  }

  return Object.freeze({
    stations, airlines, drivers, buses, terms, logs,
    stageKind: stage => STAGE_KINDS[stage],
    waybillCount: waybillKeys.size,
  });
}
