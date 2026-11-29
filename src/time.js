// 机场业务日统一用「分钟」表示，时间区间一律含首不含尾 [start, end)。

/** 判断是否为合法的半开区间 */
export function isWindow([start, end]) {
  return Number.isInteger(start) && Number.isInteger(end) && start < end;
}

/** 点 x 是否落在窗口内（含首不含尾） */
export function contains([start, end], x) {
  return start <= x && x < end;
}

/** inner 是否完整落在 outer 内（端点可相等） */
export function windowContains(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

/** 两个半开区间是否相交 */
export function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

/** 两组窗口是否互不相交（同一司机/车辆可并行排班的判定基础） */
export function disjointAll(windowsA, windowsB) {
  return windowsA.every(a => windowsB.every(b => !overlaps(a, b)));
}
