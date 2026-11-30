/**
 * OAuth 授权流程（authorization_code）
 *
 * 做法：本机起一个只监听 127.0.0.1 的回调服务，浏览器授权后 Strava 跳回来，直接拿 code 换 token。
 * 全程不需要用户手动复制 token —— 这也顺带解决了「设置页给的 token 只有 read 权限」那个坑。
 */

import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { buildAuthorizeUrl, exchangeCode } from './strava.js';

const DEFAULT_PORT = Number(process.env.STRAVA_CALLBACK_PORT || 8721);
const TIMEOUT_MS = 5 * 60 * 1000;

/** 找一个可用端口：默认 8721，被占用就往后试 20 个 */
export function findFreePort(start = DEFAULT_PORT, attempts = 20) {
  return new Promise((resolve, reject) => {
    let port = start;
    const tryPort = () => {
      if (port >= start + attempts) {
        reject(new Error(`端口 ${start}~${start + attempts - 1} 都被占用，可用 STRAVA_CALLBACK_PORT 指定一个空闲端口`));
        return;
      }
      const srv = net.createServer();
      srv.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          port += 1;
          tryPort();
        } else {
          reject(err);
        }
      });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort();
  });
}

export function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const page = (title, body, ok = true) => `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#f7f7f8;
font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif">
<div style="background:#fff;padding:44px 48px;border-radius:18px;box-shadow:0 10px 40px rgba(0,0,0,.07);max-width:440px;text-align:center">
<div style="font-size:44px;line-height:1;margin-bottom:16px">${ok ? '✅' : '⚠️'}</div>
<h1 style="margin:0 0 14px;font-size:20px;color:#111">${title}</h1>
<p style="margin:0;color:#555;line-height:1.7;font-size:14px">${body}</p>
</div></body></html>`;

/**
 * 起本地回调服务 → 打开浏览器 → 等回调换 token。
 * @param {object} opts
 * @param {(line:string)=>void} [opts.onStatus] 进度回调；收到 '__WAITING__' 表示已在等回调
 * @param {boolean} [opts.autoOpen] 是否自动打开浏览器
 * @returns {Promise<object>} tokens
 */
export async function runAuthFlow({ onStatus = () => {}, autoOpen = true } = {}) {
  const port = await findFreePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const state = `sm-${Math.random().toString(36).slice(2, 10)}`;
  const authUrl = buildAuthorizeUrl({ redirectUri, state });

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const finish = (err, tokens) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(tokens);
    };

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
        return;
      }
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const returnedState = url.searchParams.get('state');
      const send = (status, html) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);

      if (error) {
        send(200, page('授权未完成', `Strava 返回了 <code>${error}</code>。<br>可以关闭本页，回到终端重试。`, false));
        finish(new Error(`授权被拒绝：${error}`));
        return;
      }
      if (!code) {
        send(400, page('缺少参数', '回调里没有 code，请重新授权。', false));
        return;
      }
      if (returnedState && returnedState !== state) {
        send(400, page('校验失败', 'state 不匹配，请重新授权。', false));
        finish(new Error('state 校验失败（可能存在 CSRF 风险），已中止'));
        return;
      }

      try {
        const tokens = await exchangeCode(code);
        const who = tokens.athlete ? `${tokens.athlete.firstname || ''} ${tokens.athlete.lastname || ''}`.trim() : '你的账号';
        send(200, page('授权成功', `已连接 <b>${who}</b>。<br>可以关闭本页，回到终端继续。`));
        finish(null, tokens);
      } catch (err) {
        send(500, page('换取 token 失败', err.message, false));
        finish(err);
      }
    });

    server.on('error', (err) => finish(err));

    server.listen(port, '127.0.0.1', () => {
      timer = setTimeout(() => finish(new Error('等待授权超时（5 分钟），重新运行即可。')), TIMEOUT_MS);
      onStatus(`回调地址：http://127.0.0.1:${port}/callback`);
      if (autoOpen) {
        const opened = openBrowser(authUrl);
        onStatus(opened ? '__OPENED__' : '__MANUAL_LINK__');
      } else {
        onStatus('__MANUAL_LINK__');
      }
      onStatus(authUrl);
      onStatus('__WAITING__');
    });
  });
}
