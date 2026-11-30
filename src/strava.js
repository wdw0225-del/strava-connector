/**
 * Strava API v3 客户端（零依赖，Node 18+ 内置 fetch）
 *
 * 处理了三件容易踩的事：
 * 1. Strava 每次刷新都会轮换 refresh_token，旧值立刻失效 —— 必须落盘新值
 * 2. access_token 只有 6 小时寿命 —— 提前 5 分钟静默续期
 * 3. 401 分两种：token 过期（可自动刷新重试）和 scope 不足（必须重新授权，重试无用）
 */

import { loadConfig, loadTokens, saveTokens, hasTokens } from './store.js';

export const API_BASE = 'https://www.strava.com/api/v3';
export const AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
export const TOKEN_URL = 'https://www.strava.com/oauth/token';
export const CLIENT_VERSION = '1.0.0';

/** token 提前多少秒算过期（避免请求正好卡在边界） */
const EXPIRY_SKEW_SEC = 300;

export class StravaError extends Error {
  constructor(message, { status, body, rateLimit, hint, code } = {}) {
    super(message);
    this.name = 'StravaError';
    this.status = status;
    this.body = body;
    this.rateLimit = rateLimit;
    this.hint = hint;
    this.code = code;
  }
}

/* ------------------------------- OAuth ------------------------------- */

export function buildAuthorizeUrl({ redirectUri, scope, state = 'strava-mcp' } = {}) {
  const cfg = loadConfig();
  if (!cfg.clientId) {
    throw new StravaError('还没有 Client ID', {
      code: 'NO_CLIENT_ID',
      hint: '先运行 `node bin/strava-mcp.js setup`，按提示填写。',
    });
  }
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri || cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('approval_prompt', 'auto');
  url.searchParams.set('scope', scope || cfg.scope);
  url.searchParams.set('state', state);
  return url.toString();
}

async function postToken(body) {
  const cfg = loadConfig();
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new StravaError('缺少 Client ID / Client Secret', {
      code: 'NO_CREDENTIALS',
      hint: '运行 `node bin/strava-mcp.js setup` 走一遍向导。',
    });
  }
  const payload = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    ...body,
  });

  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: payload.toString(),
    });
  } catch (err) {
    throw new StravaError(`连不上 Strava（${err.message}）`, {
      code: 'NETWORK',
      hint: '检查网络 / 代理设置，然后重试。',
    });
  }

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const raw = String(json?.message || json?.error || text || `HTTP ${res.status}`);
    let hint = null;
    if (/invalid client/i.test(raw) || res.status === 401) {
      hint = 'Client ID 或 Client Secret 填错了。回 https://www.strava.com/settings/api 重新复制整串（注意别漏字符）。';
    } else if (/redirect_uri|callback/i.test(raw)) {
      hint = 'Authorization Callback Domain 必须是 localhost（只填这 9 个字母，不要带 http:// 和端口）。改完回 Strava 设置页保存，再重试。';
    }
    throw new StravaError(`换取 token 失败：${raw}`, { status: res.status, body: json, hint, code: 'TOKEN_EXCHANGE' });
  }
  return json;
}

export async function exchangeCode(code) {
  const json = await postToken({ code, grant_type: 'authorization_code' });
  return saveTokens({
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: json.expires_at,
    scope: json.scope,
    athlete: json.athlete || null,
    updated_at: new Date().toISOString(),
  });
}

let refreshInFlight = null;

/** 返回可用 token；过期或 force 时刷新 */
export async function refreshTokens(force = false) {
  const tokens = loadTokens();
  if (!tokens?.refresh_token) {
    throw new StravaError('还没授权 Strava', {
      code: 'NO_TOKENS',
      hint: '运行 `node bin/strava-mcp.js setup` 完成授权（约 1 分钟）。',
    });
  }
  if (!force && tokens.expires_at && tokens.expires_at - EXPIRY_SKEW_SEC > Date.now() / 1000) {
    return tokens;
  }
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const json = await postToken({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    return saveTokens({
      ...tokens,
      // 关键：新 refresh_token 必须覆盖旧的，旧值已失效
      access_token: json.access_token,
      refresh_token: json.refresh_token || tokens.refresh_token,
      expires_at: json.expires_at,
      updated_at: new Date().toISOString(),
    });
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

export async function getAccessToken(force = false) {
  return (await refreshTokens(force)).access_token;
}

/* -------------------------------- 请求 -------------------------------- */

const parsePair = (value) => {
  if (!value) return null;
  const parts = String(value)
    .split(',')
    .map((n) => Number(n.trim()));
  return parts.length === 2 && parts.every(Number.isFinite) ? parts : null;
};

const readRateLimit = (headers) => ({
  limit: parsePair(headers.get('x-ratelimit-limit')),
  usage: parsePair(headers.get('x-ratelimit-usage')),
  readLimit: parsePair(headers.get('x-readratelimit-limit')),
  readUsage: parsePair(headers.get('x-readratelimit-usage')),
});

/**
 * GET 请求。401 且是 token 过期 → 刷新后重试一次；scope 不足 → 直接报错并给修复建议。
 * @returns {Promise<{data:any, rateLimit:object}>}
 */
export async function apiGet(pathname, params = {}, { retryOn401 = true } = {}) {
  const token = await getAccessToken();
  const url = new URL(API_BASE + pathname);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.set(k, String(v));
  }

  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
  } catch (err) {
    throw new StravaError(`连不上 Strava（${err.message}）`, { code: 'NETWORK', hint: '检查网络后重试。' });
  }

  const rateLimit = readRateLimit(res.headers);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (res.status === 401) {
    const message = String(data?.message || data?.errors?.[0]?.field || data?.error || '');
    const isScope = /authorization|permission|scope|forbidden/i.test(message);
    if (!isScope && retryOn401) {
      await getAccessToken(true);
      return apiGet(pathname, params, { retryOn401: false });
    }
    throw new StravaError('权限不足：当前授权没有读取这类数据的 scope', {
      status: 401,
      body: data,
      code: 'SCOPE',
      hint: '重新授权一次即可（向导会把 activity:read_all 带上）：node bin/strava-mcp.js auth',
    });
  }

  if (res.status === 404) {
    throw new StravaError(`找不到这个资源（404）：${pathname}`, { status: 404, body: data, code: 'NOT_FOUND' });
  }

  if (res.status === 429) {
    const u = rateLimit.readUsage || rateLimit.usage;
    const l = rateLimit.readLimit || rateLimit.limit;
    const used = u && l ? `当前 ${u[0]}/${l[0]}（15 分钟）、${u[1]}/${l[1]}（当天）。` : '';
    throw new StravaError(`触发 Strava 限流（429）。${used}`, {
      status: 429,
      body: data,
      rateLimit,
      code: 'RATE_LIMIT',
      hint: '15 分钟额度在整点 0/15/30/45 分重置，等几分钟再来。',
    });
  }

  if (!res.ok) {
    const msg =
      data?.message || data?.errors?.map?.((e) => `${e.resource} ${e.field}: ${e.code}`).join('; ') || text;
    throw new StravaError(`Strava API 错误（${res.status}）：${msg}`, {
      status: res.status,
      body: data,
      rateLimit,
      code: 'HTTP',
    });
  }

  return { data, rateLimit };
}

export async function rateLimitStatus() {
  const { rateLimit } = await apiGet('/athlete');
  return rateLimit;
}

/* ------------------------------ 业务接口 ------------------------------ */

export const getAthlete = async () => (await apiGet('/athlete')).data;

export const getAthleteStats = async (athleteId) => (await apiGet(`/athletes/${athleteId}/stats`)).data;

export async function listActivities({ before, after, page = 1, perPage = 30 } = {}) {
  const { data, rateLimit } = await apiGet('/athlete/activities', {
    before,
    after,
    page,
    per_page: Math.min(Math.max(Number(perPage) || 30, 1), 200),
  });
  return { activities: Array.isArray(data) ? data : [], rateLimit };
}

/** 自动翻页拉全窗口内的活动（最多 maxPages 页，防止限流） */
export async function listAllActivities({ after, before, maxPages = 20, perPage = 200, onPage } = {}) {
  const all = [];
  let rateLimit = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await listActivities({ after, before, page, perPage });
    rateLimit = res.rateLimit || rateLimit;
    if (!res.activities.length) break;
    all.push(...res.activities);
    onPage?.(page, all.length);
    if (res.activities.length < perPage) break;
  }
  return { activities: all, rateLimit, pages: Math.ceil(all.length / perPage) };
}

export const getActivity = async (id, { includeAllEfforts = false } = {}) =>
  (await apiGet(`/activities/${id}`, { include_all_efforts: includeAllEfforts ? 'true' : 'false' })).data;

export const getActivityLaps = async (id) => (await apiGet(`/activities/${id}/laps`)).data;

export const getActivityZones = async (id) => (await apiGet(`/activities/${id}/zones`)).data;

export async function getActivityStreams(id, keys, { maxPoints } = {}) {
  const { data, rateLimit } = await apiGet(`/activities/${id}/streams`, {
    keys: keys.join(','),
    key_by_type: 'true',
  });
  if (!maxPoints || maxPoints <= 0) return { streams: data, rateLimit };

  const total = Math.max(0, ...Object.values(data || {}).map((s) => s?.data?.length || 0));
  if (total <= maxPoints) return { streams: data, rateLimit };

  const stride = Math.ceil(total / maxPoints);
  const out = {};
  for (const [key, stream] of Object.entries(data || {})) {
    const idx = [];
    for (let i = 0; i < (stream?.data?.length || 0); i += stride) idx.push(i);
    out[key] = { ...stream, data: idx.map((i) => stream.data[i]) };
  }
  out.__meta = { original_points: total, returned_points: out[Object.keys(out)[0]]?.data?.length ?? 0, stride };
  return { streams: out, rateLimit };
}

export const getAthleteZones = async () => (await apiGet('/athlete/zones')).data;

export { hasTokens };
