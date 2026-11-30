#!/usr/bin/env node
/**
 * strava-mcp 命令行入口
 *
 * 不带任何参数运行 = 安装向导（双击也能跑）。
 * 其他子命令见 `--help`。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';

import * as store from './../src/store.js';
import * as strava from './../src/strava.js';
import { runAuthFlow } from './../src/oauth.js';
import { activitySummary, dedupeReport, deviceBreakdown } from './../src/report.js';
import { detectClients, registerClient, manualSnippet, INSTALL_ROOT } from './../src/mcpConfig.js';
import { c, ok, bad, warn, info, note, table, hr, kb } from './../src/ui.js';

const VERSION = '1.0.0';
const MIN_NODE_MAJOR = 18;

const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const valueOf = (name, fallback) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  if (hit.includes('=')) return hit.split('=').slice(1).join('=');
  const next = argv[argv.indexOf(hit) + 1];
  return next && !next.startsWith('--') ? next : true;
};
const command = argv.find((a) => !a.startsWith('--')) || 'setup';

/* ------------------------------ 环境检查 ------------------------------ */

function nodeMajor() {
  return Number(process.versions.node.split('.')[0]);
}

function assertNode() {
  if (nodeMajor() < MIN_NODE_MAJOR) {
    console.error(bad(`Node.js 版本过低：当前 ${process.versions.node}，需要 ${MIN_NODE_MAJOR} 或更高。`));
    console.error(note(['到 https://nodejs.org 下载 LTS 版安装后重试（装完要重开终端）。']));
    process.exit(1);
  }
}

const isTTY = Boolean(process.stdin.isTTY);

async function makePrompt() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask: async (q) => (await rl.question(q)).trim(),
    close: () => rl.close(),
  };
}

/* ------------------------------- 帮助 ------------------------------- */

function printHelp() {
  const lines = [
    '',
    c.bold('  strava-mcp') + c.dim(`  v${VERSION}  ·  Strava 训练数据 MCP 连接器`),
    '',
    c.bold('  用法'),
    `    node bin/strava-mcp.js ${c.cyan('<命令>')} [选项]`,
    c.dim('    不带命令运行 = 安装向导'),
    '',
    c.bold('  命令'),
    `    ${c.cyan('setup')}        安装向导：检查环境 → 填凭据 → 授权 → 写入客户端配置`,
    `    ${c.cyan('auth')}         重新授权（scope 变了或想换账号时用）`,
    `    ${c.cyan('status')}       查看授权状态和限流余量`,
    `    ${c.cyan('doctor')}       体检：逐项检查环境、凭据、token、接口连通性`,
    `    ${c.cyan('register')}     只把 strava 写进 AI 客户端配置，不重新授权`,
    `    ${c.cyan('unregister')}   从客户端配置里移除 strava（不删数据）`,
    `    ${c.cyan('summary')}      看训练汇总   ${c.dim('--period ytd|this_month|this_week   --days 30   --sport Ride')}`,
    `    ${c.cyan('dedupe')}       扫描重复上传 ${c.dim('--period ytd   --days 365   --csv out.csv   --json')}`,
    `    ${c.cyan('devices')}      看各设备上传条数        ${c.dim('--days 90')}`,
    `    ${c.cyan('migrate')}      从旧版 WorkBuddy 目录导入凭据和 token`,
    `    ${c.cyan('uninstall')}    移除客户端配置和数据      ${c.dim('--purge 连数据一起删')}`,
    `    ${c.cyan('version')}      版本号`,
    '',
    c.bold('  这台机器上的位置'),
    note([
      `程序：${INSTALL_ROOT}`,
      `数据：${store.homeDir()}`,
      `配置：${store.configFile()}`,
      `Token：${store.tokensFile()}`,
    ]),
    '',
  ];
  console.log(lines.join('\n'));
}

/* ---------------------------- 凭据采集向导 ---------------------------- */

function credentialsHelp() {
  const B = c.bold;
  const C = c.cyan;
  console.log(`
${B('需要先创建一个 Strava API 应用（免费，约 1 分钟）')}

  1. 打开 ${C('https://www.strava.com/settings/api')}，登录
  2. 按下面这张表填（只有第 5 行会填错，其他随便）：

${table(
  [
    { field: 'Application Name', value: '我的训练助手' },
    { field: 'Category', value: 'Training Analysis' },
    { field: 'Website', value: 'https://www.strava.com' },
    { field: 'Application Description', value: '个人训练数据查看' },
    { field: 'Authorization Callback Domain', value: 'localhost   ← 只填这一串，不要 http:// 不要端口' },
  ],
  [
    { key: 'field', label: '字段' },
    { key: 'value', label: '填什么' },
  ],
)}

  3. 下方勾选同意条款 → ${B('Create')}
  4. 页面顶部会显示 ${B('Client ID')}、${B('Client Secret')}，复制过来

${c.dim('  说明：Strava 的「开发模式」应用只能被创建者本人授权，所以每个人都要建自己的应用。')}
${c.dim('       这其实是好事 —— 你的数据不会经过任何第三方服务器，token 只存在你自己电脑上。')}
`);
}

function validateCredentials(id, secret) {
  const problems = [];
  if (!/^\d{3,}$/.test(id)) problems.push('Client ID 通常是一串纯数字，请确认复制完整');
  if (!/^[a-f0-9]{20,}$/i.test(secret)) problems.push('Client Secret 通常是一串十六进制字符（30~40 位）');
  return problems;
}

async function collectCredentials(prompt) {
  const fromId = valueOf('client-id') || process.env.STRAVA_CLIENT_ID;
  const fromSecret = valueOf('client-secret') || process.env.STRAVA_CLIENT_SECRET;

  if (fromId && fromSecret) {
    store.saveConfig({ client_id: String(fromId), client_secret: String(fromSecret) });
    console.log(ok('已使用命令行传入的凭据'));
    return;
  }

  const existing = store.loadConfig();
  if (existing.clientId && existing.clientSecret) {
    console.log(ok(`已检测到本地凭据（Client ID ${existing.clientId}）`));
    if (!has('force')) {
      const answer = isTTY ? (await prompt.ask(c.dim('  要更换凭据吗？直接回车跳过： '))) : '';
      if (!answer) return;
    }
  }

  if (!isTTY) {
    console.error(bad('当前不是交互终端，无法输入凭据。'));
    console.error(note(['改用：node bin/strava-mcp.js setup --client-id=xxx --client-secret=yyy']));
    process.exit(1);
  }

  credentialsHelp();

  let id = '';
  while (!id) {
    id = await prompt.ask(`  ${c.bold('Client ID')}: `);
    if (!id) console.log(warn('不能为空'));
  }
  let secret = '';
  while (!secret) {
    secret = await prompt.ask(`  ${c.bold('Client Secret')}: `);
    if (!secret) console.log(warn('不能为空'));
  }

  const problems = validateCredentials(id, secret);
  for (const p of problems) console.log(warn(p));

  store.saveConfig({ client_id: id, client_secret: secret });
  console.log(ok(`凭据已保存到 ${store.configFile()}`));
}

/* ------------------------------ 授权流程 ------------------------------ */

async function doAuthorize() {
  console.log('');
  console.log(c.bold('  第 2 步 / 3  授权'));
  console.log(c.dim('  正在打开浏览器，请点页面上的「Authorize / 授权」按钮'));
  console.log('');

  let opened = false;
  const tokens = await runAuthFlow({
    onStatus: (line) => {
      if (line === '__WAITING__') {
        console.log(c.dim('  等待浏览器回调…（5 分钟内有效）'));
        console.log('');
      } else if (line === '__OPENED__') {
        opened = true;
      } else if (line === '__MANUAL_LINK__') {
        console.log(warn('没能自动打开浏览器，请手动复制下面的链接到浏览器：'));
        console.log('');
      } else if (/^http/.test(line)) {
        console.log(`  ${c.cyan(line)}`);
      } else {
        console.log(c.dim(`  ${line}`));
      }
    },
  });

  if (!opened) {
    console.log(c.dim('  （如果浏览器没自动弹出，上面那条链接手动打开即可）'));
  }
  const who = tokens.athlete
    ? `${tokens.athlete.firstname || ''} ${tokens.athlete.lastname || ''}`.trim()
    : '已连接账号';
  console.log('');
  console.log(ok(`授权成功：${c.bold(who)}`));
  console.log(note([`权限：${tokens.scope}`, `Token 已保存到 ${store.tokensFile()}`]));
  return tokens;
}

/* ------------------------------ 注册客户端 ------------------------------ */

function doRegister({ quiet = false } = {}) {
  const clients = detectClients();
  const target = valueOf('client', null);
  const chosen = target ? clients.filter((x) => x.id === target) : clients.filter((x) => x.detected);

  if (!chosen.length) {
    if (!quiet) {
      console.log(warn('没有检测到已知的 AI 客户端，需要手动配置。'));
      console.log('');
      console.log(c.bold('  把下面这段贴进你的客户端 MCP 配置文件（找不到就问客服要份说明）：'));
      console.log(c.dim(manualSnippet()));
    }
    return { written: [], skipped: [] };
  }

  const written = [];
  const skipped = [];
  for (const client of chosen) {
    const res = registerClient(client);
    if (res.status === 'written' || res.status === 'unchanged') written.push(res);
    else {
      skipped.push(res);
      if (!quiet) console.log(warn(`${res.client}：${res.error}`));
    }
  }

  if (!quiet && written.length) {
    for (const w of written) {
      const tag = w.status === 'written' ? ok('已写入') : ok('已是最新');
      console.log(`${tag}  ${c.bold(w.client)}  ${c.dim(w.file)}`);
    }
  }
  return { written, skipped };
}

/* ------------------------------- 各命令 ------------------------------- */

async function cmdSetup() {
  assertNode();
  console.log('');
  console.log(`  ${c.bold('Strava 训练数据连接器')} ${c.dim(`v${VERSION}`)}`);
  console.log(c.dim('  让 AI 助手直接读懂你的骑行/跑步记录'));
  console.log(hr());
  console.log('');

  if (!store.hasCredentials()) {
    console.log(c.bold('  第 1 步 / 3  填凭据'));
    const prompt = await makePrompt();
    try {
      await collectCredentials(prompt);
    } finally {
      prompt.close();
    }
  } else {
    console.log(ok(`凭据已就绪（Client ID ${store.loadConfig().clientId}）`));
  }

  if (store.hasTokens() && !has('reauth')) {
    const t = store.loadTokens();
    const who = t.athlete ? `${t.athlete.firstname || ''} ${t.athlete.lastname || ''}`.trim() : '已连接';
    console.log(ok(`已授权：${who}`));
    if (isTTY) {
      console.log(c.dim('  想换账号或补充权限：node bin/strava-mcp.js auth'));
    }
  } else {
    await doAuthorize();
  }

  console.log('');
  console.log(c.bold('  第 3 步 / 3  接入 AI 客户端'));
  const { written } = doRegister();

  console.log('');
  console.log(hr());
  console.log('');
  console.log(ok('安装完成。'));
  console.log('');
  if (written.length) {
    console.log(c.bold('  接下来做两件事：'));
    console.log(note(
      [
        '1. 完全退出并重新打开你的 AI 客户端（不是新开对话，是退出程序）',
        '2. 首次连接时客户端会问你要不要信任这个 MCP 服务器 → 点「信任 / Trust / 允许」',
      ],
      { color: (s) => s },
    ));
    console.log('');
    console.log(c.dim('  这是刻意的安全设计：MCP 服务器能读你的数据，所以要你亲口确认一次。'));
  } else {
    console.log(c.bold('  接下来：按上面的片段手动配置，然后重启客户端。'));
  }
  console.log('');
  console.log(c.dim('  装好之后可以直接问：'));
  console.log(c.dim('    「我这周练了多少」「今年骑了多少公里」「我的记录有重复上传吗」'));
  console.log('');
  console.log(c.dim('  出问题跑：node bin/strava-mcp.js doctor'));
  console.log('');
}

async function cmdAuth() {
  assertNode();
  if (!store.hasCredentials()) {
    console.log(warn('还没有凭据，先走安装向导。'));
    return cmdSetup();
  }
  store.clearTokens();
  await doAuthorize();
  doRegister({ quiet: true });
  console.log('');
  console.log(ok('重新授权完成，重启客户端即可生效。'));
}

async function cmdStatus() {
  assertNode();
  console.log('');
  const cfg = store.loadConfig();
  console.log(`${c.dim('程序目录')}  ${INSTALL_ROOT}`);
  console.log(`${c.dim('数据目录')}  ${store.homeDir()}`);
  console.log(`${c.dim('凭据')}      ${cfg.clientId ? `Client ID ${cfg.clientId}` : c.red('未配置')}`);
  console.log(`${c.dim('Token')}     ${store.hasTokens() ? c.green('已保存') : c.red('无')}`);

  if (!store.hasTokens()) {
    console.log('');
    console.log(warn('还没授权。运行 setup 完成。'));
    return;
  }

  const t = store.loadTokens();
  console.log(`${c.dim('权限')}      ${t.scope}`);
  console.log(`${c.dim('有效期至')}  ${new Date(t.expires_at * 1000).toLocaleString('zh-CN')} ${c.dim('（到期前自动续）')}`);

  try {
    const athlete = await strava.getAthlete();
    console.log(`${c.dim('账号')}      ${athlete.firstname || ''} ${athlete.lastname || ''}  ${c.dim(`id ${athlete.id}`)}`);
    const rl = await strava.rateLimitStatus();
    const ru = rl.readUsage || rl.usage;
    const rlim = rl.readLimit || rl.limit;
    if (ru && rlim) console.log(`${c.dim('限流')}      ${ru[0]}/${rlim[0]}（15 分钟）  ${ru[1]}/${rlim[1]}（当天）`);
  } catch (err) {
    console.log(bad(`调用接口失败：${err.message}`));
    if (err.hint) console.log(note([err.hint]));
  }

  const regs = detectClients().map((cl) => ({ ...cl, registered: (() => {
    try {
      const j = JSON.parse(fs.readFileSync(cl.file, 'utf8'));
      return Boolean(j?.mcpServers?.strava);
    } catch {
      return false;
    }
  })() }));
  const hit = regs.filter((r) => r.registered);
  console.log('');
  if (hit.length) {
    for (const r of hit) console.log(ok(`已接入 ${r.name}  ${c.dim(r.file)}`));
  } else {
    console.log(warn('还没有接入任何 AI 客户端。运行：node bin/strava-mcp.js register'));
  }
  console.log('');
}

async function cmdDoctor() {
  assertNode();
  console.log('');
  console.log(c.bold('  体检'));
  console.log(hr());
  let problems = 0;
  const pass = (m, detail) => console.log(`${ok(m)}${detail ? c.dim(`  ${detail}`) : ''}`);
  const fail = (m, fix) => {
    problems += 1;
    console.log(bad(m));
    if (fix) console.log(note([`修复：${fix}`], { indent: '     ' }));
  };
  const warnItem = (m, detail) => console.log(`${warn(m)}${detail ? c.dim(`  ${detail}`) : ''}`);

  // 1 Node
  if (nodeMajor() >= MIN_NODE_MAJOR) pass(`Node.js ${process.versions.node}`);
  else fail(`Node.js ${process.versions.node} 太低`, `升级到 ${MIN_NODE_MAJOR}+`);

  // 2 数据目录
  try {
    fs.mkdirSync(store.homeDir(), { recursive: true, mode: 0o700 });
    pass('数据目录可写', store.homeDir());
  } catch (err) {
    fail(`数据目录不可写：${err.message}`, `检查 ${store.homeDir()} 的权限`);
  }

  // 3 凭据
  const cfg = store.loadConfig();
  if (cfg.clientId && cfg.clientSecret) pass(`凭据已配置`, `Client ID ${cfg.clientId}`);
  else fail('缺少 Client ID / Client Secret', 'node bin/strava-mcp.js setup');

  // 4 token 文件与权限
  if (store.hasTokens()) {
    const file = store.tokensFile();
    pass('Token 已保存');
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (process.platform === 'win32') pass('文件权限（Windows 不适用）');
      else if (mode === 0o600) pass('Token 文件权限 600', '仅本人可读');
      else warnItem(`Token 文件权限为 ${mode.toString(8)}，建议 600`, `chmod 600 "${file}"`);
    } catch {
      warnItem('读不到 Token 文件权限');
    }
  } else {
    fail('还没有 token（未授权）', 'node bin/strava-mcp.js auth');
  }

  // 5 接口连通 + scope
  if (store.hasTokens()) {
    try {
      const athlete = await strava.getAthlete();
      pass('接口连得上', `${athlete.firstname || ''} ${athlete.lastname || ''}`.trim());
      const scope = String(store.loadTokens().scope || '');
      if (/activity:read_all/.test(scope)) pass('权限含 activity:read_all', '可以读全部活动');
      else fail('权限缺少 activity:read_all，读活动会 401', 'node bin/strava-mcp.js auth');

      try {
        const rl = await strava.rateLimitStatus();
        const ru = rl.readUsage || rl.usage;
        const rlim = rl.readLimit || rl.limit;
        if (ru && rlim) {
          const pct = rlim[0] ? Math.round((ru[0] / rlim[0]) * 100) : 0;
          const detail = `${ru[0]}/${rlim[0]}（15 分钟，${pct}%）  ${ru[1]}/${rlim[1]}（当天）`;
          if (pct > 80) warnItem('限流余量偏低', detail);
          else pass('限流余量充足', detail);
        }
      } catch (err) {
        warnItem(`限流信息读不到：${err.message}`);
      }
    } catch (err) {
      fail(`接口调用失败：${err.message}`, err.hint || '检查网络或重新授权');
    }
  }

  // 6 客户端注册
  const clients = detectClients();
  const regs = clients.map((cl) => {
    let registered = false;
    try {
      const j = JSON.parse(fs.readFileSync(cl.file, 'utf8'));
      registered = Boolean(j?.mcpServers?.strava);
    } catch {
      registered = false;
    }
    return { ...cl, registered };
  });
  const regd = regs.filter((r) => r.registered);
  const detected = regs.filter((r) => r.detected);
  if (regd.length) {
    for (const r of regd) pass(`已接入 ${r.name}`, r.file);
  } else if (detected.length) {
    fail(`检测到 ${detected.map((d) => d.name).join('、')}，但还没写入 strava`, 'node bin/strava-mcp.js register');
  } else {
    warnItem('没检测到已知客户端', '用 register 命令会给出可粘贴的配置片段');
  }

  // 7 server.js 是否存在且可执行
  const serverFile = path.join(INSTALL_ROOT, 'server.js');
  if (fs.existsSync(serverFile)) pass('服务文件完整', `${kb(fs.statSync(serverFile).size)}`);
  else fail('server.js 不见了，安装目录可能被移动或删除', '重新解压一份，再跑 setup');

  console.log('');
  console.log(hr());
  if (problems === 0) console.log(ok('全部通过。如果 AI 客户端里还是看不到工具，重启客户端再试。'));
  else console.log(bad(`发现 ${problems} 个问题，按上面的「修复」逐条处理。`));
  console.log('');
  process.exitCode = problems === 0 ? 0 : 1;
}

async function cmdSummary() {
  assertNode();
  const days = Number(valueOf('days', 7));
  const sport = valueOf('sport', null);
  const periodRaw = valueOf('period', valueOf('year', null) ? 'ytd' : null);
  const since = valueOf('since', null);
  if (!store.hasTokens()) {
    console.error(bad('还没授权。先运行 setup。'));
    process.exitCode = 1;
    return;
  }
  const data = await activitySummary({
    days,
    period: typeof periodRaw === 'string' ? periodRaw : undefined,
    after: typeof since === 'string' ? since : undefined,
    sport_type: typeof sport === 'string' ? sport : undefined,
  });
  if (has('json')) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log('');
  console.log(c.bold(`  ${data.window_label || `最近 ${days} 天`}`));
  if (data.since) console.log(c.dim(`  ${new Date(data.since).toLocaleDateString('zh-CN')} 起`));
  console.log(hr());
  console.log(
    table(
      data.by_sport.map((b) => ({
        sport: b.sport_type,
        count: b.count,
        km: b.distance_km,
        hours: b.moving_time_hours,
        ele: b.elevation_gain_m,
        hr: b.avg_hr ?? '-',
      })),
      [
        { key: 'sport', label: '项目' },
        { key: 'count', label: '次数', align: 'right' },
        { key: 'km', label: '公里', align: 'right' },
        { key: 'hours', label: '小时', align: 'right' },
        { key: 'ele', label: '爬升m', align: 'right' },
        { key: 'hr', label: '均心率', align: 'right' },
      ],
    ),
  );
  console.log('');
  console.log(`  合计  ${c.bold(`${data.total_distance_km} km`)}  ·  ${c.bold(data.total_moving_time)}  ·  ${data.activity_count} 次`);
  if (data.duplicates_removed) {
    console.log(c.dim(`  已剔除重复 ${data.duplicates_removed} 条（${data.duplicates_removed_km} km）`));
  }
  console.log('');
}

async function cmdDedupe() {
  assertNode();
  if (!store.hasTokens()) {
    console.error(bad('还没授权。先运行 setup。'));
    process.exitCode = 1;
    return;
  }
  const days = Number(valueOf('days', 365));
  const minOverlap = Number(valueOf('min-overlap', 0.6));
  const periodRaw = valueOf('period', null);
  const period = typeof periodRaw === 'string' ? periodRaw : undefined;
  console.error(c.dim(`扫描${period === 'ytd' ? '今年' : `最近 ${days} 天`}的活动…`));
  const r = await dedupeReport({ days, period, minOverlap, includeGroups: true });

  if (has('json')) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  console.log('');
  console.log(c.bold('  重复上传体检'));
  console.log(c.dim(`  ${r.window_label || ''}${r.since ? `  ${new Date(r.since).toLocaleDateString('zh-CN')} 起` : ''}`));
  console.log(hr());
  console.log(`  原始    ${r.raw.count} 条  ${r.raw.distance_km} km  ${r.raw.moving_hours} h`);
  console.log(`  去重后  ${r.deduped.count} 条  ${r.deduped.distance_km} km  ${r.deduped.moving_hours} h`);
  console.log(`  虚高    ${c.yellow(`${r.inflation.count} 条  ${r.inflation.distance_km} km  ${r.inflation.moving_hours} h`)}`);
  console.log('');
  console.log(c.dim(`  重复组 ${r.duplicate_group_count} 个 · 碎片 ${r.fragment_records} 条`));

  if (r.duplicate_groups?.length) {
    console.log('');
    const rows = [];
    r.duplicate_groups.forEach((g, i) => {
      rows.push({ g: i + 1, act: '保留', date: g.keep.date.slice(0, 16).replace('T', ' '), km: g.keep.km, dev: g.keep.device || '-', id: g.keep.id });
      for (const d of g.drop) {
        rows.push({ g: i + 1, act: '建议删', date: d.date.slice(0, 16).replace('T', ' '), km: d.km, dev: d.device || '-', id: d.id });
      }
    });
    console.log(
      table(rows.slice(0, 40), [
        { key: 'g', label: '组', align: 'right' },
        { key: 'act', label: '建议' },
        { key: 'date', label: '时间' },
        { key: 'km', label: '公里', align: 'right' },
        { key: 'dev', label: '设备' },
        { key: 'id', label: 'ID', align: 'right' },
      ]),
    );
    if (rows.length > 40) console.log(c.dim(`  …还有 ${rows.length - 40} 行，用 --csv 导出全部`));
  }

  const csvPath = valueOf('csv', null);
  if (csvPath && csvPath !== true) {
    const lines = [['组', '建议', '活动ID', '链接', '时间', '项目', '距离km', '时长', '设备'].join(',')];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    r.duplicate_groups.forEach((g, i) => {
      lines.push([i + 1, '保留', g.keep.id, `https://www.strava.com/activities/${g.keep.id}`, g.keep.date.replace('T', ' '), g.keep.sport, g.keep.km, g.keep.elapsed, g.keep.device || ''].map(esc).join(','));
      for (const d of g.drop) {
        lines.push([i + 1, '建议删除', d.id, `https://www.strava.com/activities/${d.id}`, d.date.replace('T', ' '), d.sport, d.km, d.elapsed, d.device || ''].map(esc).join(','));
      }
    });
    fs.writeFileSync(csvPath, `\ufeff${lines.join('\n')}\n`);
    console.log('');
    console.log(ok(`清单已导出：${csvPath}`));
  }
  console.log('');
  console.log(c.dim('  只读扫描，没有删除任何记录。要让统计真正变准，到 Strava 网页端删掉「建议删」的那些。'));
  console.log('');
}

async function cmdDevices() {
  assertNode();
  if (!store.hasTokens()) {
    console.error(bad('还没授权。先运行 setup。'));
    process.exitCode = 1;
    return;
  }
  const days = Number(valueOf('days', 90));
  const list = await deviceBreakdown({ days });
  if (has('json')) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  console.log('');
  console.log(c.bold(`  最近 ${days} 天各设备上传情况`));
  console.log(hr());
  console.log(
    table(
      list.map((d) => ({ ...d, id: d.device })),
      [
        { key: 'device', label: '设备' },
        { key: 'count', label: '条数', align: 'right' },
        { key: 'distance_km', label: '公里', align: 'right' },
      ],
    ),
  );
  console.log('');
  console.log(c.dim('  同一时间段出现两台设备，就是重复上传。关掉其中一台的 Strava 自动同步即可。'));
  console.log('');
}

async function cmdMigrate() {
  assertNode();
  const r = store.migrateFromLegacy();
  console.log('');
  console.log(`  来源  ${r.from}`);
  console.log(`  ${r.config ? ok('已导入凭据') : info('凭据未导入（已有或源缺失）')}`);
  console.log(`  ${r.tokens ? ok('已导入 token') : info('token 未导入（已有或源缺失）')}`);
  console.log('');
  if (r.config || r.tokens) console.log(ok('迁移完成，接着运行 register 即可接入客户端。'));
  else console.log(warn('没找到可迁移的数据。若旧版还在用，它在 ' + r.from));
  console.log('');
}

async function cmdUninstall() {
  assertNode();
  const purge = has('purge');
  const { unregisterClient } = await import('./../src/mcpConfig.js');
  for (const client of detectClients()) {
    const res = unregisterClient(client);
    if (res) console.log(ok(`已从 ${client.name} 移除  ${c.dim(res.file)}`));
  }
  if (purge) {
    for (const f of [store.tokensFile(), store.configFile()]) {
      try {
        fs.unlinkSync(f);
        console.log(ok(`已删除 ${f}`));
      } catch {
        /* 不存在就算了 */
      }
    }
    try {
      fs.rmSync(store.homeDir(), { recursive: true, force: true });
      console.log(ok(`已删除数据目录 ${store.homeDir()}`));
    } catch {
      /* ignore */
    }
    console.log('');
    console.log(warn(`程序目录 ${INSTALL_ROOT} 需要你手动删除（里面可能是你朋友发的压缩包解压出来的）。`));
  } else {
    console.log('');
    console.log(info(`凭据和 token 保留在 ${store.homeDir()}，重装后可直接复用。`));
    console.log(c.dim('  要彻底清掉：node bin/strava-mcp.js uninstall --purge'));
  }
  console.log('');
}

/* ------------------------------- 分发 ------------------------------- */

const COMMANDS = {
  setup: cmdSetup,
  install: cmdSetup,
  auth: cmdAuth,
  login: cmdAuth,
  status: cmdStatus,
  doctor: cmdDoctor,
  register: async () => {
    assertNode();
    const { written, skipped } = doRegister();
    if (!written.length && skipped.length) console.log(warn('没有写入任何客户端。'));
  },
  unregister: async () => {
    assertNode();
    const { unregisterClient } = await import('./../src/mcpConfig.js');
    for (const client of detectClients()) {
      const res = unregisterClient(client);
      if (res) console.log(ok(`已从 ${client.name} 移除`));
    }
  },
  summary: cmdSummary,
  dedupe: cmdDedupe,
  devices: cmdDevices,
  migrate: cmdMigrate,
  uninstall: cmdUninstall,
  version: () => console.log(VERSION),
  help: printHelp,
};

async function main() {
  if (has('help') || command === 'help' || argv.includes('-h')) {
    printHelp();
    return;
  }
  const fn = COMMANDS[command];
  if (!fn) {
    console.error(bad(`未知命令：${command}`));
    printHelp();
    process.exitCode = 1;
    return;
  }
  await fn();
}

main().catch((err) => {
  console.error('');
  console.error(bad(err.message || String(err)));
  if (err.hint) console.error(note([err.hint], { indent: '  ' }));
  console.error('');
  process.exitCode = 1;
});
