/**
 * 本地状态存储：凭据与 token
 *
 * 设计要点（这是「能不能安心分享」的关键）：
 * - 数据与代码分离：状态存在 ~/.strava-mcp，不放在安装目录。
 *   好处：换目录、重装、升级都不会丢授权，朋友也不会误把带 token 的文件夹发出去。
 * - 所有写入先写临时文件再 rename，避免中途被杀留下半截 JSON。
 * - 权限 0600 / 目录 0700，同一台机器上的其他账号读不到。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SCOPE = 'read,activity:read_all,profile:read_all';

/** 状态目录。可用 STRAVA_MCP_HOME 覆盖（测试和多账号切换用） */
export function homeDir() {
  if (process.env.STRAVA_MCP_HOME) return path.resolve(process.env.STRAVA_MCP_HOME);
  return path.join(os.homedir(), '.strava-mcp');
}

export const configFile = () => path.join(homeDir(), 'config.json');
export const tokensFile = () => path.join(homeDir(), 'tokens.json');

/** 旧版（WorkBuddy 内置版）的位置，仅用于 migrate */
export const LEGACY_DIR = path.join(os.homedir(), '.workbuddy', 'mcp-servers', 'strava');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows 上 chmod 基本无效，忽略 */
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJson(file, value, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* ignore */
  }
}

/* ------------------------------- 配置 ------------------------------- */

export function loadConfig() {
  const file = readJson(configFile()) || {};
  const pick = (envKey, fileKey, fallback) => {
    const v = process.env[envKey] ?? file[fileKey] ?? fallback;
    return v === undefined || v === null || v === '' ? null : v;
  };
  return {
    clientId: pick('STRAVA_CLIENT_ID', 'client_id', null),
    clientSecret: pick('STRAVA_CLIENT_SECRET', 'client_secret', null),
    redirectUri: pick('STRAVA_REDIRECT_URI', 'redirect_uri', 'http://127.0.0.1:8721/callback'),
    scope: pick('STRAVA_SCOPE', 'scope', DEFAULT_SCOPE),
  };
}

export function saveConfig(patch) {
  const current = readJson(configFile()) || {};
  writeJson(configFile(), {
    ...current,
    ...patch,
    schema: 1,
    updated_at: new Date().toISOString(),
  });
  return loadConfig();
}

export function hasCredentials() {
  const c = loadConfig();
  return Boolean(c.clientId && c.clientSecret);
}

/* ------------------------------- token ------------------------------ */

export function loadTokens() {
  return readJson(tokensFile());
}

export function saveTokens(tokens) {
  writeJson(tokensFile(), tokens, 0o600);
  return tokens;
}

export function clearTokens() {
  try {
    fs.unlinkSync(tokensFile());
    return true;
  } catch {
    return false;
  }
}

export function hasTokens() {
  const t = loadTokens();
  return Boolean(t && t.refresh_token);
}

/**
 * 从旧版目录导入配置和 token。
 * 只读旧文件，不删除 —— 旧连接器还能继续用，由用户自己决定何时切换。
 */
export function migrateFromLegacy() {
  const result = { config: false, tokens: false, from: LEGACY_DIR };
  const legacyConfig = readJson(path.join(LEGACY_DIR, 'config.json'));
  if (legacyConfig?.client_id && legacyConfig?.client_secret && !hasCredentials()) {
    saveConfig({
      client_id: String(legacyConfig.client_id),
      client_secret: String(legacyConfig.client_secret),
      redirect_uri: legacyConfig.redirect_uri,
      scope: legacyConfig.scope,
    });
    result.config = true;
  }
  const legacyTokens =
    readJson(path.join(LEGACY_DIR, 'data', 'tokens.json')) || readJson(path.join(LEGACY_DIR, 'tokens.json'));
  if (legacyTokens?.refresh_token && !hasTokens()) {
    saveTokens(legacyTokens);
    result.tokens = true;
  }
  return result;
}
