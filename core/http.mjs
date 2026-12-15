// HTTP 基础设施：路由、JSON 读写、Cookie、统一错误映射
//
// 三条安全默认值：
//   1. Cookie 用 HttpOnly + SameSite=Lax。Secure 只在确认是 HTTPS 时才加——
//      本地 http 下误设 Secure，浏览器根本不下发 Cookie，表现为「登录成功但一直跳回登录页」。
//   2. 写操作要求 Content-Type: application/json。跨站表单发不出这个类型，
//      配合 SameSite=Lax 可挡掉绝大多数 CSRF，且比手写 token 更少出错。
//   3. 响应头收紧 MIME 嗅探与 referrer，避免内容被当成脚本执行。
//
// 刻意没做的事：不设 X-Frame-Options / frame-ancestors。预览面板以 iframe 加载，
// 设了会白屏。上线到公网时应补 `frame-ancestors 'self'`，这一条记在已知限制里。

import { AppError } from './db.mjs';

const MAX_BODY = 1024 * 1024; // 默认上限；只有带图片的接口用 maxBytes 放宽（base64 膨胀约 4/3）

export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || header.length === 0) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function readJson(req, { maxBytes = MAX_BODY } = {}) {
  return new Promise((resolve, reject) => {
    const ctype = String(req.headers['content-type'] ?? '');
    if (!ctype.includes('application/json')) {
      reject(new AppError('UNSUPPORTED_MEDIA_TYPE', '请求需要 JSON 格式', 415));
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new AppError('PAYLOAD_TOO_LARGE', '请求内容过大', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) { resolve({}); return; }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new AppError('BAD_JSON', '请求体必须是 JSON 对象', 400));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new AppError('BAD_JSON', '请求体不是合法 JSON', 400));
      }
    });
    req.on('error', () => reject(new AppError('READ_ERROR', '请求读取失败', 400)));
  });
}

/**
 * 读原始请求体（字符串）。
 * 存在的唯一原因：HMAC 签名要对原文校验，JSON.parse 再 parse 回来的字符串
 * 键顺序与空白都可能变，签名必然对不上。所以签名接口必须拿原文。
 */
export function readRaw(req, { maxBytes = 512 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new AppError('PAYLOAD_TOO_LARGE', `请求内容超过 ${Math.round(maxBytes / 1024)}KB`, 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new AppError('READ_ERROR', '请求读取失败', 400)));
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'"
  ].join('; ')
};

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  res.end(body);
}

export function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  res.end(html);
}

export function sendError(res, err) {
  const status = err instanceof AppError ? err.status : 500;
  const code = err instanceof AppError ? err.code : 'INTERNAL';
  const message = err instanceof AppError ? err.message : '服务器内部错误';
  sendJson(res, status, { ok: false, code, message });
}

export function setSessionCookie(res, token, { secure, maxAgeSeconds }) {
  const parts = [
    `sid=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

export function isHttps(req) {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

export function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return xff || req.socket?.remoteAddress || null;
}

/** 极简路由：'/api/activities/:id' 这类路径，参数放 ctx.params。 */
export function createRouter() {
  const routes = [];

  function compile(pattern) {
    const keys = [];
    const regex = new RegExp(`^${pattern.replace(/\/:([A-Za-z0-9_]+)/g, (_, k) => {
      keys.push(k);
      return '/([^/]+)';
    })}$`);
    return { regex, keys };
  }

  function add(method, pattern, handler) {
    const { regex, keys } = compile(pattern);
    routes.push({ method, regex, keys, handler });
  }

  async function handle(ctx) {
    const url = new URL(ctx.req.url, 'http://localhost');
    let path = decodeURIComponent(url.pathname);
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

    for (const r of routes) {
      if (r.method !== ctx.req.method) continue;
      const m = r.regex.exec(path);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
      return r.handler({ ...ctx, params, query: Object.fromEntries(url.searchParams) });
    }
    return undefined; // 未命中，交给静态资源或 404
  }

  return {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    patch: (p, h) => add('PATCH', p, h),
    put: (p, h) => add('PUT', p, h),
    del: (p, h) => add('DELETE', p, h),
    handle
  };
}
