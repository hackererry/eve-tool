/**
 * 外部系统接口调用日志：记录服务主动发起的 HTTP 请求（目标 URL、状态码/错误、耗时）。
 *
 * 由 server.mjs 在启动时通过 setOutboundLogger 接入统一的日志输出，
 * 所有出站请求（fuzzwork、ESI、SDE 下载）完成后都会写一行：
 *   [external] 2026-12-29T...Z GET https://... → 200 123ms
 */

let writer = null;

export function setOutboundLogger(fn) {
  writer = typeof fn === 'function' ? fn : null;
}

const sanitize = (text) => String(text ?? '').replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ');

/** 记录一次外部接口调用。 */
export function logOutbound({ method = 'GET', url, status = null, error = null, ms = 0 }) {
  if (!writer) return;
  const target = sanitize(url).slice(0, 1000);
  const outcome = error ? `失败 ${sanitize(error)}` : status != null ? String(status) : '—';
  writer(`[external] ${new Date().toISOString()} ${method} ${target} → ${outcome} ${Math.max(0, Math.round(ms))}ms`);
}
