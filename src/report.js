/**
 * 汇总逻辑：MCP 工具和命令行共用同一套口径。
 * 口径统一是产品能被人信任的前提 —— 同一句话问两次，数必须一样。
 */

import * as strava from './strava.js';
import { splitDuplicates, isFragment, summarize, familyOf } from './dedupe.js';

/**
 * 运动类型匹配。
 * 为什么需要别名：sport_type 是精确值，光传 "Ride" 会漏掉 MountainBikeRide / VirtualRide / EBikeRide。
 * 用户问「今年骑了多少」时漏掉山地骑行，数字就少一截，而且看不出来。
 */
const FAMILY_ALIAS = {
  bike: 'bike',
  cycling: 'bike',
  cycle: 'bike',
  ride: 'bike',
  rides: 'bike',
  run: 'run',
  running: 'run',
  foot: 'foot',
  walk: 'foot',
  walking: 'foot',
  hike: 'foot',
  hiking: 'foot',
  swim: 'swim',
  swimming: 'swim',
  strength: 'strength',
};

export function matchSport(activity, wanted) {
  const want = String(wanted).toLowerCase().trim();
  const actual = String(activity.sport_type || activity.type || '').toLowerCase();
  if (actual === want) return true;
  const target = FAMILY_ALIAS[want];
  return target ? familyOf(activity) === target : false;
}

export function fmtDuration(sec) {
  if (!Number.isFinite(sec)) return null;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

export function slimActivity(a) {
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    sport_type: a.sport_type || a.type,
    start_date_local: a.start_date_local,
    distance_km: a.distance != null ? +(a.distance / 1000).toFixed(2) : null,
    moving_time: fmtDuration(a.moving_time),
    elapsed_time: fmtDuration(a.elapsed_time),
    elevation_gain_m: a.total_elevation_gain ?? null,
    avg_hr: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    max_hr: a.max_heartrate ? Math.round(a.max_heartrate) : null,
    avg_speed_kmh: a.average_speed ? +(a.average_speed * 3.6).toFixed(2) : null,
    avg_watts: a.average_watts ? Math.round(a.average_watts) : null,
    calories: a.calories ?? null,
    suffer_score: a.suffer_score ?? null,
    kudos: a.kudos_count ?? null,
    is_private: a.private ?? null,
    device: a.device_name ?? null,
    description: a.description || null,
  };
}

export function slimStats(s) {
  if (!s) return null;
  const pick = (o) =>
    o
      ? {
          count: o.count,
          distance_km: o.distance != null ? +(o.distance / 1000).toFixed(1) : null,
          moving_time: fmtDuration(o.moving_time),
          elevation_gain_m: o.elevation_gain ?? null,
        }
      : null;
  return {
    biggest_ride_distance_km: s.biggest_ride_distance != null ? +(s.biggest_ride_distance / 1000).toFixed(1) : null,
    biggest_climb_elevation_gain_m: s.biggest_climb_elevation_gain ?? null,
    recent_4_weeks: { run: pick(s.recent_run_totals), ride: pick(s.recent_ride_totals), swim: pick(s.recent_swim_totals) },
    year_to_date: { run: pick(s.ytd_run_totals), ride: pick(s.ytd_ride_totals), swim: pick(s.ytd_swim_totals) },
    all_time: { run: pick(s.all_run_totals), ride: pick(s.all_ride_totals), swim: pick(s.all_swim_totals) },
  };
}

export const totalsOf = (list) => ({
  count: list.length,
  distance_km: +(list.reduce((s, a) => s + (a.distance || 0), 0) / 1000).toFixed(1),
  moving_hours: +(list.reduce((s, a) => s + (a.moving_time || 0), 0) / 3600).toFixed(1),
  elevation_m: Math.round(list.reduce((s, a) => s + (a.total_elevation_gain || 0), 0)),
});

/**
 * 把「最近 N 天 / 今年 / 本月 / 本周 / 显式起止」统一成 epoch 区间。
 *
 * 为什么需要这个：`days: 365` 是「最近 365 天」，和「今年至今」能差一个多月。
 * 用户问「今年骑了多少」时必须走 ytd，否则数字会悄悄偏高。
 */
export function resolveWindow({ days, after, before, period } = {}) {
  const now = new Date();
  const epoch = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v === 'number') return v;
    if (/^\d+$/.test(String(v))) return Number(v);
    const t = Date.parse(v);
    return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
  };
  const dayStart = (d) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);

  if (period) {
    const p = String(period).toLowerCase().replace(/[\s-]/g, '_');
    const y = now.getFullYear();
    const m = now.getMonth();
    if (p === 'ytd' || p === 'year_to_date' || p === 'this_year') {
      return { after: dayStart(new Date(y, 0, 1)), before: undefined, label: `${y} 年至今` };
    }
    if (p === 'this_month') return { after: dayStart(new Date(y, m, 1)), before: undefined, label: '本月' };
    if (p === 'last_month') return { after: dayStart(new Date(y, m - 1, 1)), before: dayStart(new Date(y, m, 1)), label: '上月' };
    if (p === 'this_week') {
      const dow = (now.getDay() + 6) % 7; // 周一为一周开始
      const d = new Date(now);
      d.setDate(d.getDate() - dow);
      return { after: dayStart(d), before: undefined, label: '本周' };
    }
    if (p === 'all' || p === 'all_time') return { after: undefined, before: undefined, label: '全部历史', wide: true };
    const m7 = p.match(/^last_(\d+)_days?$/);
    if (m7) {
      const n = Math.min(Math.max(Number(m7[1]), 1), 3650);
      return { after: Math.floor(now.getTime() / 1000) - n * 86400, before: undefined, label: `最近 ${n} 天`, wide: n > 120 };
    }
  }

  const a = epoch(after);
  const b = epoch(before);
  if (a !== undefined || b !== undefined) {
    return { after: a, before: b, label: null, wide: true };
  }

  const d = Math.min(Math.max(Number(days) || 7, 1), 3650);
  return { after: Math.floor(now.getTime() / 1000) - d * 86400, before: undefined, label: `最近 ${d} 天`, wide: d > 120 };
}

/** 按窗口汇总训练量 */
export async function activitySummary({ days = 7, after, before, period, sport_type, dedupe = true } = {}) {
  const win = resolveWindow({ days, after, before, period });
  const { activities: collected } = await strava.listAllActivities({
    after: win.after,
    before: win.before,
    maxPages: win.wide ? 20 : 5,
    perPage: win.wide ? 200 : 100,
  });

  const split = dedupe
    ? splitDuplicates(collected)
    : { kept: collected, groups: [], removedCount: 0, removedDistanceM: 0, removedMovingSec: 0 };

  const pool = split.kept;
  const filtered = sport_type ? pool.filter((a) => matchSport(a, sport_type)) : pool;

  const bySport = summarize(filtered).map((b) => ({
    sport_type: b.sport_type,
    count: b.count,
    distance_km: +(b.distance_m / 1000).toFixed(1),
    moving_time: fmtDuration(b.moving_sec),
    moving_time_hours: +(b.moving_sec / 3600).toFixed(2),
    elevation_gain_m: Math.round(b.elevation_m),
    avg_hr: b.hr.length ? Math.round(b.hr.reduce((x, y) => x + y, 0) / b.hr.length) : null,
  }));

  const totalSec = bySport.reduce((s, b) => s + b.moving_time_hours * 3600, 0);
  const longest = filtered.slice().sort((x, y) => (y.distance || 0) - (x.distance || 0))[0];

  return {
    window_label: win.label,
    since: win.after ? new Date(win.after * 1000).toISOString() : null,
    until: win.before ? new Date(win.before * 1000).toISOString() : null,
    records_fetched: collected.length,
    dedupe_applied: Boolean(dedupe),
    duplicates_removed: split.removedCount,
    duplicates_removed_km: +(split.removedDistanceM / 1000).toFixed(1),
    duplicates_removed_hours: +(split.removedMovingSec / 3600).toFixed(2),
    fragment_records: pool.filter((a) => isFragment(a)).length,
    activity_count: filtered.length,
    total_distance_km: +bySport.reduce((s, b) => s + b.distance_km, 0).toFixed(1),
    total_moving_time: fmtDuration(totalSec),
    total_moving_time_hours: +(totalSec / 3600).toFixed(2),
    longest_activity: longest ? slimActivity(longest) : null,
    by_sport: bySport,
    activities: filtered
      .slice()
      .sort((x, y) => new Date(y.start_date_local) - new Date(x.start_date_local))
      .map(slimActivity),
  };
}

/** 去重体检报告 */
export async function dedupeReport({ days = 365, after, before, period, minOverlap = 0.6, includeGroups = true } = {}) {
  const win = resolveWindow({ days, after, before, period });
  const { activities: all } = await strava.listAllActivities({
    after: win.after,
    before: win.before,
    maxPages: 20,
    perPage: 200,
  });

  const split = splitDuplicates(all, { minOverlap: Number(minOverlap) });
  const inGroup = new Set(split.groups.flatMap((g) => [g.keep, ...g.drop]).map((a) => a.id));
  const fragments = all.filter((a) => !inGroup.has(a.id) && isFragment(a));
  const raw = totalsOf(all);
  const deduped = totalsOf(split.kept);

  const out = {
    window_label: win.label,
    since: win.after ? new Date(win.after * 1000).toISOString() : null,
    raw,
    deduped,
    inflation: {
      count: raw.count - deduped.count,
      distance_km: +(raw.distance_km - deduped.distance_km).toFixed(1),
      moving_hours: +(raw.moving_hours - deduped.moving_hours).toFixed(1),
    },
    duplicate_group_count: split.groups.length,
    fragment_records: fragments.length,
    note: '只读扫描，不删除任何活动。要让「虚高」真正下降，必须在 Strava 里删除建议删除的记录。',
  };

  if (includeGroups) {
    const brief = (a) => ({
      id: a.id,
      date: a.start_date_local,
      sport: a.sport_type,
      km: +((a.distance || 0) / 1000).toFixed(1),
      elapsed: fmtDuration(a.elapsed_time || a.moving_time),
      device: a.device_name || null,
    });
    out.duplicate_groups = split.groups.map((g) => ({ keep: brief(g.keep), drop: g.drop.map(brief) }));
    out.fragments = fragments.map((a) => ({
      id: a.id,
      date: a.start_date_local,
      km: +((a.distance || 0) / 1000).toFixed(1),
      sec: a.moving_time,
    }));
  }

  return out;
}

/** 按设备统计上传分布，用来看「该关哪台设备的同步」 */
export async function deviceBreakdown({ days = 90 } = {}) {
  const after = Math.floor(Date.now() / 1000) - Math.min(Math.max(Number(days) || 90, 1), 3650) * 86400;
  const { activities } = await strava.listAllActivities({ after, maxPages: 10, perPage: 200 });
  const map = new Map();
  for (const a of activities) {
    const key = a.device_name || '(手动/未知)';
    const b = map.get(key) || { device: key, count: 0, distance_km: 0 };
    b.count += 1;
    b.distance_km += (a.distance || 0) / 1000;
    map.set(key, b);
  }
  return [...map.values()]
    .map((b) => ({ ...b, distance_km: +b.distance_km.toFixed(1) }))
    .sort((x, y) => y.count - x.count);
}
