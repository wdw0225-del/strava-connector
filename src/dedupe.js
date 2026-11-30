/**
 * 重复活动识别（同一账号多设备同时上传同一次活动）
 *
 * 判定：同属运动大类 + 时间区间高度重叠 → 同一次活动。
 * 不看距离，因为不同设备 GPS 精度差异可以让距离差出 30%。
 *
 * 保留规则（v1.1 修正）：
 *   组内按「完整度」打分 = 时长占比 + 距离占比，设备类型/心率/功率只作同分时的偏好。
 *   早期版本直接用时长的绝对值，会出现「保留 12 km 残片、删掉 110 km 完整记录」的误判。
 */

export const FAMILY = {
  Ride: 'bike',
  VirtualRide: 'bike',
  EBikeRide: 'bike',
  EMountainBikeRide: 'bike',
  MountainBikeRide: 'bike',
  GravelRide: 'bike',
  Velomobile: 'bike',
  Handcycle: 'bike',
  Run: 'run',
  TrailRun: 'run',
  VirtualRun: 'run',
  Walk: 'foot',
  Hike: 'foot',
  Snowshoe: 'foot',
  Swim: 'swim',
  Rowing: 'row',
  Workout: 'strength',
  WeightTraining: 'strength',
  HighIntensityIntervalTraining: 'hiit',
  PhysicalTherapy: 'therapy',
};

export const familyOf = (a) =>
  FAMILY[a.sport_type || a.type] || String(a.sport_type || a.type || 'other').toLowerCase();

export function withStart(activities) {
  return activities.map((a) => ({
    ...a,
    _start: Number.isFinite(a._start) ? a._start : Date.parse(a.start_date) / 1000,
  }));
}

const elapsedOf = (a) => a.elapsed_time || a.moving_time || 0;

/** 两条记录的时间重叠比例（相对于较短那条） */
export function overlapRatio(a, b) {
  if (familyOf(a) !== familyOf(b)) return 0;
  const aEnd = a._start + elapsedOf(a);
  const bEnd = b._start + elapsedOf(b);
  const inter = Math.max(0, Math.min(aEnd, bEnd) - Math.max(a._start, b._start));
  const shorter = Math.min(aEnd - a._start, bEnd - b._start);
  return shorter > 0 ? inter / shorter : 0;
}

/** 设备权重：骑行码表的 GPS/传感器通常优于手表和手机 —— 仅作同分偏好 */
const BIKE_COMPUTER = /edge|igpsport|bsc|wahoo|elemnt|karoo|hammerhead|dura|binavi|rider|garmin.*(530|830|1030|1040|1050|explore)/i;
const WATCH_LIKE = /watch|fitbit|verun|iphone|android|phone/i;

export function deviceRank(a) {
  const name = a.device_name || '';
  if (BIKE_COMPUTER.test(name)) return 800;
  if (WATCH_LIKE.test(name)) return 0;
  return 400;
}

/** 组内完整度评分（0~2040），越大越该保留 */
export function completeness(x, group) {
  const maxElapsed = Math.max(1, ...group.map(elapsedOf));
  const maxDist = Math.max(1, ...group.map((a) => a.distance || 0));
  return (
    1000 * (elapsedOf(x) / maxElapsed) +
    1000 * ((x.distance || 0) / maxDist) +
    deviceRank(x) / 20 + // 0 ~ 40
    (x.has_heartrate ? 15 : 0) +
    (x.device_watts ? 15 : 0)
  );
}

export function pickPrimary(group) {
  return group.reduce((best, x) => (completeness(x, group) > completeness(best, group) ? x : best), group[0]);
}

/**
 * 聚类：按开始时间排序后单向扫描，只与时间窗内的记录比较。
 * @returns {Array<Array<object>>} 成员数 >= 2 的组
 */
export function clusterActivities(activities, { minOverlap = 0.6 } = {}) {
  const sorted = withStart(activities)
    .slice()
    .sort((x, y) => x._start - y._start);
  const groups = [];
  const used = new Set();

  for (let i = 0; i < sorted.length; i += 1) {
    if (used.has(sorted[i].id)) continue;
    const head = sorted[i];
    const group = [head];
    used.add(head.id);
    const windowEnd = head._start + elapsedOf(head);

    for (let j = i + 1; j < sorted.length; j += 1) {
      if (sorted[j]._start > windowEnd) break;
      if (used.has(sorted[j].id)) continue;
      if (overlapRatio(head, sorted[j]) >= minOverlap) {
        group.push(sorted[j]);
        used.add(sorted[j].id);
      }
    }
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

/** 一步到底：保留清单 + 重复组明细 + 被剔除的统计 */
export function splitDuplicates(activities, { minOverlap = 0.6 } = {}) {
  const withStarts = withStart(activities);
  const groups = clusterActivities(withStarts, { minOverlap });
  const dropped = new Set();

  const detail = groups.map((g) => {
    const keep = pickPrimary(g);
    const drop = g.filter((x) => x.id !== keep.id);
    for (const x of drop) dropped.add(x.id);
    return { keep, drop };
  });

  const kept = withStarts.filter((a) => !dropped.has(a.id));
  const removed = withStarts.filter((a) => dropped.has(a.id));

  return {
    kept,
    dropped,
    groups: detail,
    removedCount: dropped.size,
    removedDistanceM: removed.reduce((s, a) => s + (a.distance || 0), 0),
    removedMovingSec: removed.reduce((s, a) => s + (a.moving_time || 0), 0),
  };
}

/** 碎片：时长过短且距离过短，通常是设备开机误触 */
export function isFragment(a, { sec = 120, km = 0.3 } = {}) {
  return elapsedOf(a) < sec && (a.distance || 0) / 1000 < km;
}

/** 按运动类型汇总（去重前后都能用） */
export function summarize(activities) {
  const by = new Map();
  for (const a of activities) {
    const key = a.sport_type || a.type || 'Unknown';
    const b = by.get(key) || { sport_type: key, count: 0, distance_m: 0, moving_sec: 0, elevation_m: 0, hr: [], watts: [] };
    b.count += 1;
    b.distance_m += a.distance || 0;
    b.moving_sec += a.moving_time || 0;
    b.elevation_m += a.total_elevation_gain || 0;
    if (a.average_heartrate) b.hr.push(a.average_heartrate);
    if (a.average_watts) b.watts.push(a.average_watts);
    by.set(key, b);
  }
  return [...by.values()].sort((x, y) => y.moving_sec - x.moving_sec);
}

/** 骑行大类（含虚拟骑行、电助力、山地等） */
export function isRide(a) {
  return familyOf(a) === 'bike';
}
