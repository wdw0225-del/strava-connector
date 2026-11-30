/**
 * 终端输出：颜色、表格、提示框
 * - 支持 NO_COLOR / 非 TTY 自动降级
 * - 表格按东亚字符宽度对齐（中文否则会歪）
 */

const useColor =
  !process.env.NO_COLOR &&
  process.env.TERM !== 'dumb' &&
  (process.stdout.isTTY || process.env.FORCE_COLOR === '1');

const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  magenta: wrap('35'),
  cyan: wrap('36'),
  gray: wrap('90'),
};

export const sym = {
  ok: useColor ? '✔' : '[OK]',
  fail: useColor ? '✖' : '[X]',
  warn: useColor ? '▲' : '[!]',
  dot: useColor ? '·' : '-',
  arrow: useColor ? '→' : '->',
};

/** 距离函数：CJK / 全角算 2 列 */
function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

const padEndWide = (str, width) => {
  const s = String(str ?? '');
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
};

/**
 * 渲染表格
 * @param {Array<object>} rows
 * @param {Array<{key:string,label:string,align?:'left'|'right'}>} columns
 */
export function table(rows, columns) {
  if (!rows.length) return c.dim('（无数据）');
  const widths = columns.map((col) =>
    Math.max(displayWidth(col.label), ...rows.map((r) => displayWidth(r[col.key] ?? ''))),
  );
  const line = (cells) =>
    cells.map((v, i) => (columns[i].align === 'right' ? ' '.repeat(Math.max(0, widths[i] - displayWidth(v))) + v : padEndWide(v, widths[i]))).join('  ');
  const head = line(columns.map((col) => col.label));
  const body = rows.map((r) => line(columns.map((col) => String(r[col.key] ?? ''))));
  const rule = widths.map((w) => '─'.repeat(w)).join('──');
  return [c.dim(head), c.dim(rule), ...body].join('\n');
}

export function hr(char = '─', width = 56) {
  return c.dim(char.repeat(width));
}

export function banner(title, subtitle) {
  const out = [c.bold(title)];
  if (subtitle) out.push(c.dim(subtitle));
  return out.join('\n');
}

export function ok(msg) {
  return `${c.green(sym.ok)} ${msg}`;
}
export function bad(msg) {
  return `${c.red(sym.fail)} ${msg}`;
}
export function warn(msg) {
  return `${c.yellow(sym.warn)} ${msg}`;
}
export function info(msg) {
  return `${c.cyan(sym.dot)} ${msg}`;
}

/** 缩进的多行提示块 */
export function note(lines, { indent = '  ', color = c.dim } = {}) {
  return lines.map((l) => indent + color(l)).join('\n');
}

export const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
