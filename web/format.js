/** 界面用的小工具：DOM 构建、数字格式。 */

/** 构建元素：h('div', { class: 'x', onclick: fn, dataset: { a: 1 } }, child1, 'text', [nested]) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, value);
    }
  }
  append(el, children);
  // value 用属性赋值，保证 select 选中正确的项、input 不被重置
  if (attrs?.value != null) el.value = attrs.value;
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const COUNT_UNITS = [
  [1e8, '亿'],
  [1e4, '万'],
];

/** 金额：1.23 亿 / 4560 万 / 12,345（表格里用千分位，卡片里用单位缩写）。 */
export function fmtIsk(value, { compact = true, digits } = {}) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (!compact || abs < 1e4) return `${sign}${fmtInt(abs)}`;
  for (const [size, unit] of COUNT_UNITS) {
    if (abs >= size) {
      const scaled = abs / size;
      const decimals = digits ?? (scaled >= 100 ? 1 : 2);
      return `${sign}${scaled.toFixed(decimals)} ${unit}`;
    }
  }
  return `${sign}${fmtInt(abs)}`;
}

export function fmtInt(value) {
  if (!Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

/** 数量：整数直接显示；带小数的保留有效数字（按比例折算的用量、发明所需数据核心的期望值等）。 */
export function fmtQty(value) {
  if (!Number.isFinite(value)) return '—';
  value = Math.round(value * 1e6) / 1e6 + 0; // 去掉浮点噪声，并消除 -0
  if (Number.isInteger(value) || Math.abs(value) >= 1000) return fmtInt(value);
  if (Math.abs(value) >= 100) return value.toFixed(1);
  return String(Number(value.toPrecision(3)));
}

/** 体积：m³，大数用万 / 亿缩写，小数保留有效数字（如矿物 0.01 m³）。 */
export function fmtVol(value) {
  if (!Number.isFinite(value)) return '—';
  return Math.abs(value) >= 1e4 ? `${fmtIsk(value)} m³` : `${fmtQty(value)} m³`;
}

/** 单价：数值小时多显示几位小数。 */
export function fmtUnit(value) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs < 0.01) return value.toFixed(4);
  if (abs < 1) return value.toFixed(3);
  if (abs < 100) return value.toFixed(2);
  return fmtIsk(value, { compact: false });
}

export function fmtPct(ratio, digits = 1) {
  if (!Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function fmtSigned(value, fmt) {
  if (!Number.isFinite(value) || value === 0) return fmt(0);
  return `${value > 0 ? '+' : '−'}${fmt(Math.abs(value))}`;
}

/** 工时长度：2 小时 15 分 / 3 天 4 小时 */
export function fmtDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function fmtTime(dateLike) {
  const date = dateLike instanceof Date ? dateLike : new Date(dateLike);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

export function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
