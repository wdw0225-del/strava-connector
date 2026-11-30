#!/usr/bin/env node
/**
 * Strava MCP 服务器（stdio / JSON-RPC 2.0）
 *
 * 约定：stdout 只输出 JSON-RPC，所有日志走 stderr。
 * 没授权也能启动 —— 工具会返回带修复建议的错误，而不是让客户端看到进程崩溃。
 */

import process from 'node:process';
import * as strava from './src/strava.js';
import { hasTokens, loadTokens } from './src/store.js';
import { splitDuplicates, isFragment } from './src/dedupe.js';
import { activitySummary, dedupeReport, deviceBreakdown, slimActivity, slimStats, fmtDuration, matchSport } from './src/report.js';
import { CLIENT_VERSION } from './src/strava.js';

const log = (...args) => console.error('[strava-mcp]', ...args);
console.log = (...args) => console.error(...args);

const SERVER_INFO = { name: 'strava-mcp', version: CLIENT_VERSION };
const DEFAULT_PROTOCOL = '2025-06-18';

const SETUP_HINT = '运行 `node bin/strava-mcp.js setup` 完成授权（约 1 分钟）。';

function requireAuth() {
  if (!hasTokens()) {
    const err = new Error(`还没有授权 Strava。${SETUP_HINT}`);
    err.hint = SETUP_HINT;
    throw err;
  }
}

const toEpoch = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (/^\d+$/.test(String(v))) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
};

/* ----------------------------- 工具定义 ----------------------------- */

const TOOLS = [
  {
    name: 'strava_auth_status',
    description: '检查 Strava 授权状态、账号信息和 API 限流余量。遇到任何报错先调这个。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      if (!hasTokens()) {
        return { authorized: false, hint: SETUP_HINT };
      }
      const tokens = loadTokens();
      const athlete = await strava.getAthlete();
      let rateLimit = null;
      try {
        rateLimit = await strava.rateLimitStatus();
      } catch {
        /* 限流读不到不影响主流程 */
      }
      return {
        authorized: true,
        athlete: {
          id: athlete.id,
          name: `${athlete.firstname || ''} ${athlete.lastname || ''}`.trim(),
          username: athlete.username,
        },
        scope: tokens.scope,
        token_expires_at: new Date(tokens.expires_at * 1000).toISOString(),
        rate_limit: rateLimit,
      };
    },
  },
  {
    name: 'strava_get_athlete',
    description: '获取授权运动员的档案：姓名、地区、体重、FTP、车队、车辆与跑鞋。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      requireAuth();
      const a = await strava.getAthlete();
      return {
        id: a.id,
        name: `${a.firstname || ''} ${a.lastname || ''}`.trim(),
        username: a.username,
        sex: a.sex,
        city: a.city,
        country: a.country,
        weight_kg: a.weight,
        ftp: a.ftp,
        summit: a.summit,
        clubs: (a.clubs || []).map((c) => ({ id: c.id, name: c.name })),
        bikes: (a.bikes || []).map((b) => ({
          id: b.id,
          name: b.name,
          distance_km: b.distance ? +(b.distance / 1000).toFixed(1) : null,
        })),
        shoes: (a.shoes || []).map((s) => ({
          id: s.id,
          name: s.name,
          distance_km: s.distance ? +(s.distance / 1000).toFixed(1) : null,
        })),
      };
    },
  },
  {
    name: 'strava_get_athlete_stats',
    description: '官方口径的里程统计：最近 4 周 / 年初至今 / 历史累计的跑步、骑行、游泳。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      requireAuth();
      const athlete = await strava.getAthlete();
      const stats = await strava.getAthleteStats(athlete.id);
      return slimStats(stats);
    },
  },
  {
    name: 'strava_list_activities',
    description:
      '按时间范围分页拉活动列表。适合「最近练了什么」「上周跑了几次」。需要整体汇总时优先用 strava_activity_summary（它省 token 且已去重）。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '回溯天数，默认 30' },
        after: { type: 'string', description: '起始时间，ISO 日期或 Unix 秒，优先于 days' },
        before: { type: 'string', description: '截止时间，ISO 日期或 Unix 秒' },
        page: { type: 'number', description: '页码，默认 1' },
        per_page: { type: 'number', description: '每页条数，默认 30，最大 200' },
        sport_type: { type: 'string', description: '按运动类型过滤，如 Ride / Run / Swim' },
        raw: { type: 'boolean', description: 'true 返回 Strava 原始完整字段' },
      },
      additionalProperties: false,
    },
    handler: async ({ days = 30, after, before, page = 1, per_page = 30, sport_type, raw } = {}) => {
      requireAuth();
      let afterEpoch = toEpoch(after);
      let beforeEpoch = toEpoch(before);
      if (afterEpoch === undefined && beforeEpoch === undefined) {
        afterEpoch = Math.floor(Date.now() / 1000) - Number(days) * 86400;
      }
      const { activities, rateLimit } = await strava.listActivities({
        after: afterEpoch,
        before: beforeEpoch,
        page,
        perPage: per_page,
      });
      let list = activities;
      if (sport_type) list = list.filter((a) => matchSport(a, sport_type));
      return {
        count: list.length,
        page: Number(page),
        has_more: activities.length >= Math.min(Number(per_page) || 30, 200),
        rate_limit: rateLimit,
        activities: raw ? list : list.map(slimActivity),
      };
    },
  },
  {
    name: 'strava_activity_summary',
    description:
      '按时间窗口汇总训练量：总距离、总时长、爬升，按运动类型拆分，附逐条清单。默认剔除多设备重复上传的记录。问「这周练了多少」「今年骑了多少」用这个 —— 问「今年」务必传 period="ytd"，不要用 days=365（那是最近 365 天，会多算一个多月）。',
    inputSchema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['ytd', 'this_month', 'last_month', 'this_week', 'last_7_days', 'last_30_days', 'last_90_days', 'all'],
          description: '预设窗口。问「今年」用 ytd，「本月」用 this_month，「这周」用 this_week',
        },
        days: { type: 'number', description: '回溯天数，默认 7。period 或 after 存在时忽略' },
        after: { type: 'string', description: '自定义起始时间，ISO 日期或 Unix 秒，优先于 days' },
        before: { type: 'string', description: '自定义截止时间，ISO 日期或 Unix 秒' },
        sport_type: { type: 'string', description: '只看某一运动类型，如 Ride / Run' },
        dedupe: { type: 'boolean', description: '是否剔除重复记录，默认 true。传 false 得到原始合计' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      requireAuth();
      return activitySummary(args);
    },
  },
  {
    name: 'strava_dedupe_scan',
    description:
      '扫描多设备重复上传：列出重复组（哪条保留、哪条建议删除），给出原始合计与去重合计的差额。只读，不会删任何活动。用户问「记录重复吗」「统计虚高多少」时用这个。',
    inputSchema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['ytd', 'this_month', 'last_month', 'this_week', 'last_7_days', 'last_30_days', 'last_90_days', 'all'],
          description: '预设窗口，问「今年」用 ytd',
        },
        days: { type: 'number', description: '回溯天数，默认 365' },
        min_overlap: { type: 'number', description: '判定阈值：时间重叠占较短一条的比例，默认 0.6。调低更激进' },
        include_groups: { type: 'boolean', description: '是否返回重复组明细，默认 true' },
      },
      additionalProperties: false,
    },
    handler: async ({ days = 365, period, min_overlap = 0.6, include_groups = true } = {}) => {
      requireAuth();
      return dedupeReport({ days, period, minOverlap: min_overlap, includeGroups: include_groups });
    },
  },
  {
    name: 'strava_device_breakdown',
    description:
      '统计各上传设备的活动条数与里程。用于判断「哪台设备在重复上传」，从而决定关掉哪个同步源。',
    inputSchema: {
      type: 'object',
      properties: { days: { type: 'number', description: '回溯天数，默认 90' } },
      additionalProperties: false,
    },
    handler: async ({ days = 90 } = {}) => {
      requireAuth();
      const devices = await deviceBreakdown({ days });
      return { window_days: days, device_count: devices.length, devices };
    },
  },
  {
    name: 'strava_get_activity',
    description: '单条活动详情：距离、配速、心率、功率、爬升、设备、赛段成绩。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: '活动 ID' },
        include_all_efforts: { type: 'boolean', description: '是否包含所有赛段努力，默认 false' },
        raw: { type: 'boolean', description: 'true 返回原始完整字段' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async ({ id, include_all_efforts = false, raw } = {}) => {
      requireAuth();
      const a = await strava.getActivity(id, { includeAllEfforts: include_all_efforts });
      if (raw) return a;
      return {
        ...slimActivity(a),
        max_speed_kmh: a.max_speed ? +(a.max_speed * 3.6).toFixed(2) : null,
        max_watts: a.max_watts ?? null,
        weighted_avg_watts: a.weighted_average_watts ?? null,
        device_watts: a.device_watts ?? null,
        gear: a.gear?.name ?? null,
        workout_type: a.workout_type ?? null,
        start_latlng: a.start_latlng ?? null,
        end_latlng: a.end_latlng ?? null,
        map_polyline: a.map?.summary_polyline || null,
        segment_efforts_count: (a.segment_efforts || []).length,
        segment_efforts: (a.segment_efforts || []).slice(0, 20).map((e) => ({
          name: e.name,
          elapsed_time: fmtDuration(e.elapsed_time),
          distance_km: e.distance != null ? +(e.distance / 1000).toFixed(2) : null,
          avg_hr: e.average_heartrate ? Math.round(e.average_heartrate) : null,
          pr_rank: e.pr_rank ?? null,
          kom_rank: e.kom_rank ?? null,
        })),
      };
    },
  },
  {
    name: 'strava_get_activity_laps',
    description: '单条活动的分段/圈数据。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: '活动 ID' } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async ({ id } = {}) => {
      requireAuth();
      const laps = await strava.getActivityLaps(id);
      return (laps || []).map((l) => ({
        lap_index: l.lap_index,
        name: l.name,
        distance_km: l.distance != null ? +(l.distance / 1000).toFixed(2) : null,
        moving_time: fmtDuration(l.moving_time),
        avg_speed_kmh: l.average_speed ? +(l.average_speed * 3.6).toFixed(2) : null,
        avg_hr: l.average_heartrate ? Math.round(l.average_heartrate) : null,
        max_hr: l.max_heartrate ? Math.round(l.max_heartrate) : null,
        avg_watts: l.average_watts ? Math.round(l.average_watts) : null,
        elevation_gain_m: l.total_elevation_gain ?? null,
        pace_per_km: l.average_speed ? fmtDuration(1000 / l.average_speed) : null,
      }));
    },
  },
  {
    name: 'strava_get_activity_streams',
    description: '活动的高频时序数据（心率、速度、功率、海拔、踏频）。数据量大，默认降采样到 300 点。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: '活动 ID' },
        keys: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['time', 'distance', 'heartrate', 'watts', 'cadence', 'altitude', 'velocity_smooth', 'latlng', 'temp', 'moving'],
          },
          description: '需要的流类型，默认 ["time","heartrate","velocity_smooth"]',
        },
        max_points: { type: 'number', description: '最多返回多少个采样点，默认 300，0 表示不降采样' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async ({ id, keys, max_points = 300 } = {}) => {
      requireAuth();
      const wanted = Array.isArray(keys) && keys.length ? keys : ['time', 'heartrate', 'velocity_smooth'];
      const { streams, rateLimit } = await strava.getActivityStreams(id, wanted, { maxPoints: Number(max_points) });
      return { keys: wanted, rate_limit: rateLimit, streams };
    },
  },
  {
    name: 'strava_get_activity_zones',
    description: '单条活动在各心率/功率区间的时间分布。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: '活动 ID' } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async ({ id } = {}) => {
      requireAuth();
      const zones = await strava.getActivityZones(id);
      return (zones || []).map((z) => ({
        type: z.type,
        distribution_buckets: (z.distribution_buckets || []).map((b) => ({
          min: b.min,
          max: b.max === -1 ? '∞' : b.max,
          time: fmtDuration(b.time),
        })),
      }));
    },
  },
  {
    name: 'strava_get_athlete_zones',
    description: '个人设置的心率/功率区间（需要 profile:read_all 权限）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      requireAuth();
      return strava.getAthleteZones();
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

/* --------------------------- JSON-RPC 服务 --------------------------- */

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
const textResult = (payload, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  isError,
});

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    reply(id, {
      protocolVersion: typeof requested === 'string' ? requested : DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        'Strava 训练数据。查训练量用 strava_activity_summary（已去重）；查重复上传用 strava_dedupe_scan；排障先 strava_auth_status。',
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') return;

  if (method === 'ping') {
    if (!isNotification) reply(id, {});
    return;
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const tool = TOOL_MAP.get(name);
    if (!tool) {
      reply(id, textResult(`未知工具：${name}`, true));
      return;
    }
    try {
      const result = await tool.handler(params?.arguments || {});
      reply(id, textResult(result ?? {}));
    } catch (err) {
      log(`tool ${name} failed:`, err?.message);
      const payload = { error: err?.message || String(err) };
      if (err?.hint) payload.hint = err.hint;
      if (err?.code) payload.code = err.code;
      if (err?.rateLimit) payload.rate_limit = err.rateLimit;
      reply(id, textResult(payload, true));
    }
    return;
  }

  if (method === 'resources/list') {
    if (!isNotification) reply(id, { resources: [] });
    return;
  }
  if (method === 'prompts/list') {
    if (!isNotification) reply(id, { prompts: [] });
    return;
  }

  if (isNotification) return;
  fail(id, -32601, `Method not found: ${method}`);
}

/* ------------------------------ 主循环 ------------------------------ */

let buffer = '';
let inflight = 0;
let stdinEnded = false;

// stdin 关闭时不能立刻退出：还有请求在等 API 响应，提前 exit 会把它们掐掉
function maybeExit() {
  if (stdinEnded && inflight === 0) process.exit(0);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      fail(null, -32700, 'Parse error');
      continue;
    }
    inflight += 1;
    handle(msg)
      .catch((err) => {
        log('unhandled:', err);
        if (msg?.id !== undefined && msg?.id !== null) fail(msg.id, -32603, err?.message || 'Internal error');
      })
      .finally(() => {
        inflight -= 1;
        maybeExit();
      });
  }
});

process.stdin.on('end', () => {
  stdinEnded = true;
  maybeExit();
});
process.on('SIGTERM', () => process.exit(0));
process.on('uncaughtException', (err) => log('uncaught:', err));
process.on('unhandledRejection', (err) => log('unhandled rejection:', err));

log(`ready v${CLIENT_VERSION} (tools: ${TOOLS.length}, auth: ${hasTokens() ? 'yes' : 'no'})`);
