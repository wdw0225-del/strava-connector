#!/usr/bin/env node
/**
 * 自测：不碰真实 Strava，用 mock 把关键路径全跑一遍。
 * 运行：node test/run.js
 *
 * 覆盖的都是容易在改代码时被弄坏的地方：
 *   token 轮换、401 区分 scope 与过期、429 提示、去重保留规则、配置合并、MCP 握手。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'strava-mcp-test-'));
process.env.STRAVA_MCP_HOME = path.join(TMP, 'home');
process.env.NO_COLOR = '1';

const store = await import('../src/store.js');
const strava = await import('../src/strava.js');
const dedupe = await import('../src/dedupe.js');
const report = await import('../src/report.js');
const mcp = await import('../src/mcpConfig.js');

/* ------------------------------ 测试框架 ------------------------------ */

let passed = 0;
let failed = 0;
const failures = [];

const green = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
const dim = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`${green('  ✔')} ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.log(`${red('  ✖')} ${name}`);
    console.log(dim(`      ${err.message}`));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg || '不相等'}：期望 ${e}，实际 ${a}`);
}

/* ------------------------------ mock 工具 ------------------------------ */

const realFetch = globalThis.fetch;
let calls = [];

function mockFetch(handler) {
  globalThis.fetch = async (url, init = {}) => {
    const record = { url: String(url), method: init.method || 'GET', body: init.body ? String(init.body) : null, auth: init.headers?.Authorization };
    calls.push(record);
    return handler(record);
  };
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

const second = () => Math.floor(Date.now() / 1000);

/* ------------------------------- 用例 ------------------------------- */

console.log('\n  strava-mcp 自测\n');

/* 1. 存储 */
await test('配置读写 + 文件权限 600', () => {
  store.saveConfig({ client_id: '12345', client_secret: 'abc' });
  const cfg = store.loadConfig();
  assertEqual(cfg.clientId, '12345');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(store.configFile()).mode & 0o777;
    assertEqual(mode, 0o600, '配置权限');
  }
});

await test('token 落盘后权限 600', () => {
  store.saveTokens({ access_token: 'a', refresh_token: 'r', expires_at: second() + 3600, scope: 'read' });
  assert(store.hasTokens(), 'hasTokens 应为 true');
  if (process.platform !== 'win32') {
    assertEqual(fs.statSync(store.tokensFile()).mode & 0o777, 0o600, 'token 权限');
  }
});

await test('未授权时 hasTokens 为 false', () => {
  store.clearTokens();
  assert(!store.hasTokens(), '清空后应为 false');
});

/* 2. token 刷新 */
await test('refresh_token 轮换后会持久化新值', async () => {
  store.saveTokens({ access_token: 'OLD', refresh_token: 'R1', expires_at: second() - 60, scope: 'read' });
  calls = [];
  mockFetch((r) => {
    if (r.url.includes('/oauth/token')) {
      const q = new URLSearchParams(r.body || '');
      assertEqual(q.get('grant_type'), 'refresh_token', 'grant_type');
      return json({ access_token: 'NEW', refresh_token: 'R2', expires_at: second() + 21600 });
    }
    return json({ id: 1 });
  });
  const t = await strava.getAccessToken();
  assertEqual(t, 'NEW', '新 token');
  assertEqual(store.loadTokens().refresh_token, 'R2', 'refresh_token 必须轮换落盘');
});

await test('有效期内不重复刷新', async () => {
  const before = calls.filter((c) => c.url.includes('/oauth/token')).length;
  await strava.getAccessToken();
  const after = calls.filter((c) => c.url.includes('/oauth/token')).length;
  assertEqual(after, before, '不该多发刷新请求');
});

await test('请求带上 Bearer 鉴权头', async () => {
  mockFetch(() => json({ id: 1, firstname: 'A' }));
  await strava.getAthlete();
  assertEqual(calls.at(-1).auth, 'Bearer NEW', '鉴权头');
});

/* 3. 错误分支 */
await test('401 + 权限字样 → 判为 scope 不足，给出重新授权提示', async () => {
  store.saveTokens({ access_token: 'T', refresh_token: 'R2', expires_at: second() + 3600, scope: 'read' });
  mockFetch(() => json({ message: 'Authorization Error', errors: [{ resource: 'Athlete', field: 'access_token', code: 'invalid' }] }, 401));
  try {
    await strava.listActivities({ perPage: 1 });
    throw new Error('应当抛错');
  } catch (err) {
    assertEqual(err.code, 'SCOPE', '应识别为权限问题');
    assert(/auth/.test(err.hint || ''), '应给出重新授权命令');
  }
});

await test('429 → 带限流信息与重置提示', async () => {
  mockFetch(() =>
    json({ message: 'Rate Limit Exceeded' }, 429, {
      'x-ratelimit-limit': '200,2000',
      'x-ratelimit-usage': '200,900',
      'x-readratelimit-limit': '100,1000',
      'x-readratelimit-usage': '100,900',
    }),
  );
  try {
    await strava.listActivities({ perPage: 1 });
    throw new Error('应当抛错');
  } catch (err) {
    assertEqual(err.code, 'RATE_LIMIT');
    assert(/100\/100/.test(err.message), `错误信息应含用量，实际：${err.message}`);
    assert(err.hint, '应有修复提示');
  }
});

await test('404 → NOT_FOUND', async () => {
  mockFetch(() => json({ message: 'Record Not Found' }, 404));
  try {
    await strava.getActivity(999);
    throw new Error('应当抛错');
  } catch (err) {
    assertEqual(err.code, 'NOT_FOUND');
  }
});

/* 4. 去重 */
const ride = (id, start, elapsed, km, device, extra = {}) => ({
  id,
  sport_type: 'Ride',
  start_date: new Date(start * 1000).toISOString(),
  elapsed_time: elapsed,
  moving_time: elapsed - 60,
  distance: km * 1000,
  device_name: device,
  ...extra,
});

await test('保留完整度高的记录，而不是留着残片', () => {
  const t0 = second() - 86400;
  // 同一次骑行：码表只记了 12.6km，手表记了 110km（真实场景里的反向误判）
  const group = [
    ride(1, t0, 3000, 12.6, 'BiNavi Air', { has_heartrate: true }),
    ride(2, t0 + 30, 10800, 110.2, 'iGPSPORT BSC500'),
  ];
  const keep = dedupe.pickPrimary(group);
  assertEqual(keep.id, 2, '应保留 110km 那条');
});

await test('两台设备数据接近时优先保留码表', () => {
  const t0 = second() - 86400;
  const group = [
    ride(1, t0, 3600, 30.0, 'Apple Watch Series 8', { has_heartrate: true }),
    ride(2, t0 + 60, 3610, 30.2, 'Garmin Edge 1040'),
  ];
  assertEqual(dedupe.pickPrimary(group).id, 2, '应保留 Garmin');
});

await test('不同运动大类不会被合并', () => {
  const t0 = second() - 86400;
  const push = (family) => ({ id: 9, sport_type: family, start_date: new Date(t0 * 1000).toISOString(), elapsed_time: 3600 });
  assertEqual(dedupe.overlapRatio(push('Ride'), push('Run')), 0, '骑行与跑步不该重叠');
});

await test('时间不重叠的正常两次骑行不会被误删', () => {
  const t0 = second() - 86400;
  const split = dedupe.splitDuplicates([ride(1, t0, 3600, 30, 'Garmin Edge'), ride(2, t0 + 7200, 3600, 28, 'Garmin Edge')]);
  assertEqual(split.removedCount, 0, '不该有删除');
});

await test('碎片识别：1 分钟 0.1km', () => {
  assert(dedupe.isFragment({ moving_time: 60, distance: 100 }), '应识别为碎片');
  assert(!dedupe.isFragment({ moving_time: 3600, distance: 30000 }), '正常活动不算碎片');
});

/* 5. 汇总口径 */
await test('activitySummary 默认去重，dedupe=false 返回原始合计', async () => {
  const t0 = second() - 3600;
  const dataset = [ride(1, t0, 3600, 30, 'Garmin Edge 1040'), ride(2, t0 + 60, 3590, 29.8, 'Apple Watch')];
  mockFetch(() => json(dataset));

  const deduped = await report.activitySummary({ days: 7 });
  assertEqual(deduped.activity_count, 1, '去重后应剩 1 条');
  assertEqual(deduped.duplicates_removed, 1, '应剔除 1 条');

  calls = [];
  const raw = await report.activitySummary({ days: 7, dedupe: false });
  assertEqual(raw.activity_count, 2, '原始口径应为 2 条');
});

await test('运动类型别名：Ride 应包含山地/虚拟/电助力', () => {
  const cases = [
    ['Ride', 'Ride', true],
    ['Ride', 'MountainBikeRide', true],
    ['Ride', 'VirtualRide', true],
    ['Ride', 'EBikeRide', true],
    ['bike', 'MountainBikeRide', true],
    ['Ride', 'Run', false],
    ['run', 'TrailRun', true],
    ['MountainBikeRide', 'Ride', false],
  ];
  for (const [want, actual, expected] of cases) {
    assertEqual(report.matchSport({ sport_type: actual }, want), expected, `${want} vs ${actual}`);
  }
});

await test('按运动类型过滤生效', async () => {
  const t0 = second() - 3600;
  mockFetch(() =>
    json([
      { id: 1, sport_type: 'Ride', start_date: new Date(t0 * 1000).toISOString(), elapsed_time: 3600, moving_time: 3500, distance: 30000 },
      { id: 2, sport_type: 'Run', start_date: new Date((t0 + 9000) * 1000).toISOString(), elapsed_time: 1800, moving_time: 1700, distance: 5000 },
    ]),
  );
  const r = await report.activitySummary({ days: 7, sport_type: 'Run' });
  assertEqual(r.activity_count, 1);
  assertEqual(r.by_sport[0].sport_type, 'Run');
});

await test('ytd 窗口从 1 月 1 日算起，不等于最近 365 天', () => {
  const ytd = report.resolveWindow({ period: 'ytd' });
  const yearStart = new Date(new Date().getFullYear(), 0, 1).getTime() / 1000;
  assertEqual(ytd.after, Math.floor(yearStart), 'ytd 起点应为当年 1 月 1 日');
  const last365 = report.resolveWindow({ days: 365 });
  if (new Date().getMonth() > 0 || new Date().getDate() > 5) {
    assert(last365.after < ytd.after, '最近 365 天应早于今年起点（这是一次真实的错算）');
  }
});

await test('本周从周一算起', () => {
  const w = report.resolveWindow({ period: 'this_week' });
  const start = new Date(w.after * 1000);
  assertEqual(start.getDay(), 1, '本周起点应是周一');
});

await test('显式 after 优先于 days', () => {
  const w = report.resolveWindow({ days: 7, after: '2026-01-01T00:00:00+08:00' });
  assertEqual(w.after, Math.floor(Date.parse('2026-01-01T00:00:00+08:00') / 1000));
});

/* 6. 客户端配置合并 */
await test('注册客户端时保留其他 MCP 服务器', () => {
  const file = path.join(TMP, 'fake-client.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, theme: 'dark' }, null, 2));
  const res = mcp.registerClient({ id: 'fake', name: 'Fake', file });
  assertEqual(res.status, 'written');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assertEqual(after.theme, 'dark', '不该丢其他字段');
  assert(after.mcpServers.other, '不该丢其他 MCP 服务器');
  assert(after.mcpServers.strava.command, '应写入 strava');
  assert(res.backup && fs.existsSync(res.backup), '应留备份');
});

await test('重复注册是幂等的', () => {
  const file = path.join(TMP, 'fake-client-2.json');
  mcp.registerClient({ id: 'f2', name: 'F2', file });
  const res = mcp.registerClient({ id: 'f2', name: 'F2', file });
  assertEqual(res.status, 'unchanged', '第二次应判为未变化');
});

await test('原文件是坏 JSON 时不覆盖', () => {
  const file = path.join(TMP, 'broken.json');
  fs.writeFileSync(file, '{ this is not json');
  const res = mcp.registerClient({ id: 'b', name: 'B', file });
  assertEqual(res.status, 'invalid');
  assertEqual(fs.readFileSync(file, 'utf8'), '{ this is not json', '内容不该被改');
});

/* 7. MCP 协议 */
await test('MCP 握手 + 工具清单', async () => {
  const home = path.join(TMP, 'mcp-home');
  const out = await runMCP(home, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  const init = out.find((m) => m.id === 1);
  assertEqual(init.result.protocolVersion, '2025-06-18');
  assertEqual(init.result.serverInfo.name, 'strava-mcp');
  const tools = out.find((m) => m.id === 2).result.tools;
  assert(tools.length >= 10, `工具数量应 >= 10，实际 ${tools.length}`);
  const names = tools.map((t) => t.name);
  for (const need of ['strava_activity_summary', 'strava_dedupe_scan', 'strava_auth_status', 'strava_device_breakdown']) {
    assert(names.includes(need), `缺少工具 ${need}`);
  }
});

await test('未授权时调用工具返回可修复的错误，而不是崩溃', async () => {
  const home = path.join(TMP, 'mcp-empty');
  const out = await runMCP(home, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'strava_activity_summary', arguments: { days: 7 } } },
  ]);
  const res = out.find((m) => m.id === 2).result;
  assertEqual(res.isError, true);
  const payload = JSON.parse(res.content[0].text);
  assert(/setup/i.test(payload.hint || payload.error), '应提示运行 setup');
});

await test('未知方法返回 -32601', async () => {
  const out = await runMCP(path.join(TMP, 'mcp-x'), [{ jsonrpc: '2.0', id: 9, method: 'no/such' }]);
  assertEqual(out.find((m) => m.id === 9).error.code, -32601);
});

/* ------------------------------ 收尾 ------------------------------ */

globalThis.fetch = realFetch;

function runMCP(home, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, STRAVA_MCP_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const out = [];
    const timer = setTimeout(() => {
      child.kill();
      resolve(out);
    }, 8000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          /* 忽略非 JSON 行 */
        }
      }
      if (out.length >= messages.filter((m) => m.id !== undefined).length) {
        clearTimeout(timer);
        child.stdin.end();
      }
    });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
    for (const m of messages) child.stdin.write(`${JSON.stringify(m)}\n`);
  });
}

const total = passed + failed;
console.log('');
if (failed === 0) {
  console.log(green(`  ${passed}/${total} 通过`));
} else {
  console.log(red(`  ${failed} 个失败 / 共 ${total}`));
  for (const f of failures) console.log(dim(`    - ${f.name}: ${f.err.message}`));
}
console.log('');
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(failed === 0 ? 0 : 1);
