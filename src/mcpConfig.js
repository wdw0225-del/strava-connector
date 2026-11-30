/**
 * MCP 客户端注册：自动找到机器上装了哪些 AI 客户端，把 strava 服务器写进它们的配置。
 *
 * 安全原则：
 * - 只改 mcpServers 里 strava 这一条，其他服务器原样保留
 * - 写入前先备份原文件（*.bak-时间戳）
 * - 原文件不是合法 JSON 就不动它，只打印需要手动粘贴的片段
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ENTRY_FILE = path.resolve(__dirname, '..', 'server.js');
export const INSTALL_ROOT = path.resolve(__dirname, '..');

const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

/**
 * 已知客户端。exists 只说明「目录在」，不代表用户真的在用，所以只作为候选。
 */
export function knownClients() {
  return [
    {
      id: 'workbuddy',
      name: 'WorkBuddy',
      file: path.join(os.homedir(), '.workbuddy', 'mcp.json'),
      root: path.join(os.homedir(), '.workbuddy'),
    },
    {
      id: 'claude',
      name: 'Claude Desktop',
      file: path.join(appSupport, 'Claude', 'claude_desktop_config.json'),
      root: path.join(appSupport, 'Claude'),
    },
    {
      id: 'cursor',
      name: 'Cursor',
      file: path.join(os.homedir(), '.cursor', 'mcp.json'),
      root: path.join(os.homedir(), '.cursor'),
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      file: path.join(os.homedir(), '.codeium', 'windsurf', 'mcp_config.json'),
      root: path.join(os.homedir(), '.codeium', 'windsurf'),
    },
    {
      id: 'trae',
      name: 'Trae',
      file: path.join(appData, 'Trae', 'User', 'mcp.json'),
      root: path.join(appData, 'Trae'),
    },
  ];
}

export function detectClients() {
  return knownClients().map((c) => ({ ...c, detected: fs.existsSync(c.root) }));
}

/** 写进客户端配置的那一条 */
export function serverEntry() {
  const entry = { command: process.execPath, args: [SERVER_ENTRY_FILE] };
  // 只有用了自定义数据目录时才显式传，避免把开发机路径写给朋友
  if (process.env.STRAVA_MCP_HOME) entry.env = { STRAVA_MCP_HOME: homeDir() };
  return entry;
}

/** 给不支持自动写入的客户端，直接复制粘贴用 */
export function manualSnippet() {
  return JSON.stringify({ mcpServers: { strava: serverEntry() } }, null, 2);
}

function readJsonFile(file) {
  if (!fs.existsSync(file)) return { ok: true, data: {}, existed: false };
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return { ok: true, data: {}, existed: true };
  try {
    return { ok: true, data: JSON.parse(raw), existed: true };
  } catch (err) {
    return { ok: false, error: err, existed: true };
  }
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * 写入某一个客户端配置。
 * @returns {{client:string, status:'written'|'unchanged'|'skipped'|'invalid', file:string, backup?:string, error?:string}}
 */
export function registerClient(client, { dryRun = false } = {}) {
  const parsed = readJsonFile(client.file);
  if (!parsed.ok) {
    return { client: client.name, status: 'invalid', file: client.file, error: '原文件不是合法 JSON，未改动' };
  }

  const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
  const next = serverEntry();
  const current = data.mcpServers.strava;
  const same = current && JSON.stringify(current) === JSON.stringify(next);

  if (same) return { client: client.name, status: 'unchanged', file: client.file };
  if (dryRun) return { client: client.name, status: 'skipped', file: client.file, error: 'dry-run' };

  const bak = backup(client.file);
  data.mcpServers.strava = next;
  fs.mkdirSync(path.dirname(client.file), { recursive: true });
  fs.writeFileSync(client.file, `${JSON.stringify(data, null, 2)}\n`);
  return { client: client.name, status: 'written', file: client.file, backup: bak };
}

/** 移除 strava 这一条（只删自己，不动别人） */
export function unregisterClient(client) {
  const parsed = readJsonFile(client.file);
  if (!parsed.ok || !parsed.data?.mcpServers?.strava) return false;
  const bak = backup(client.file);
  delete parsed.data.mcpServers.strava;
  fs.writeFileSync(client.file, `${JSON.stringify(parsed.data, null, 2)}\n`);
  return { file: client.file, backup: bak };
}

export function isRegisteredSomewhere() {
  return detectClients().some((c) => {
    const parsed = readJsonFile(c.file);
    return parsed.ok && Boolean(parsed.data?.mcpServers?.strava);
  });
}
