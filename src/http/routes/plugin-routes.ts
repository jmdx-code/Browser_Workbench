import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { PluginHostService } from '../../application/plugin-host-service.js';

const PluginIdBody = z
  .object({
    pluginId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/),
  })
  .strict();

const InvokeCapabilityBody = z
  .object({
    capabilityId: z.string().min(3).max(120),
    input: z.unknown().optional(),
  })
  .strict();

const ToggleBrowserServiceBody = z
  .object({
    profileId: z.string().trim().min(1).max(120),
    serviceId: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
  })
  .strict();

const RecheckBrowserServiceBody = z
  .object({
    profileId: z.string().trim().min(1).max(120),
    serviceId: z.string().trim().min(1).max(80),
  })
  .strict();

const PLUGIN_THEME_CSS = `:root {
  color-scheme: dark;
  --bg: #111113;
  --rail: #141417;
  --surface: #18181B;
  --surface-2: #18181B;
  --surface-alt: #18181B;
  --surface-3: #202024;
  --border: rgba(255, 255, 255, 0.08);
  --line: rgba(255, 255, 255, 0.08);
  --line-strong: rgba(255, 255, 255, 0.14);
  --text: #F4F4F5;
  --text-2: #A1A1AA;
  --text-3: #71717A;
  --graphite: #18181B;
  --brand: #2E9B77;
  --brand-hover: #36B087;
  --brand-soft: rgba(46, 155, 119, 0.12);
  --ok: #34A87F;
  --ok-soft: rgba(52, 168, 127, 0.14);
  --warn: #C98A2E;
  --warn-soft: rgba(201, 138, 46, 0.15);
  --err: #CF4B4B;
  --err-soft: rgba(207, 75, 75, 0.15);
  --r-sm: 6px;
  --r-md: 8px;
  --ease-spring: cubic-bezier(0.22, 1, 0.36, 1);
  --font-sans: 'Satoshi', 'PingFang SC', 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
  --font-mono: 'JetBrains Mono', 'Cascadia Mono', Consolas, 'SFMono-Regular', monospace;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.wb-card {
  background: transparent;
  border: 0;
  border-top: 1px solid var(--line);
  border-radius: 0;
  box-shadow: none;
}
.wb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-strong);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 160ms var(--ease-spring), border-color 160ms var(--ease-spring), transform 140ms var(--ease-spring), opacity 140ms ease;
}
.wb-btn:hover:not(:disabled) { background: var(--surface-3); border-color: rgba(255, 255, 255, 0.22); }
.wb-btn:active:not(:disabled) { transform: translateY(1px); }
.wb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.wb-btn-primary {
  background: var(--brand);
  border-color: var(--brand);
  color: #F4F4F5;
}
.wb-btn-primary:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
}
.wb-btn-danger {
  background: var(--err-soft);
  border-color: rgba(207, 75, 75, 0.4);
  color: #F87171;
}
.wb-input, .wb-select, .wb-textarea {
  width: 100%;
  border: 1px solid var(--line-strong);
  border-radius: var(--r-sm);
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  font-size: 12.5px;
  padding: 7px 10px;
  transition: border-color 160ms var(--ease-spring), box-shadow 160ms var(--ease-spring);
}
.wb-input::placeholder, .wb-textarea::placeholder {
  color: var(--text-3);
}
.wb-input:focus, .wb-select:focus, .wb-textarea:focus {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 2px rgba(46, 155, 119, 0.28);
}
.wb-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  font-size: 11px;
  font-weight: 500;
  background: var(--surface);
  color: var(--text-2);
}
.wb-pill-neutral { background: var(--surface); color: var(--text-2); border-color: var(--line); }
.wb-pill-ok { background: var(--ok-soft); color: #6EE7B7; border-color: rgba(52, 168, 127, 0.28); }
.wb-pill-run { background: var(--brand-soft); color: #6EE7B7; border-color: rgba(46, 155, 119, 0.35); }
.wb-pill-warn { background: var(--warn-soft); color: #FCD34D; border-color: rgba(201, 138, 46, 0.3); }
.wb-pill-danger, .wb-pill-err { background: var(--err-soft); color: #FCA5A5; border-color: rgba(207, 75, 75, 0.32); }
@keyframes oa-fade-up {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes oa-pulse {
  0%, 100% { opacity: 0.55; transform: scale(0.95); }
  50% { opacity: 1; transform: scale(1.08); }
}
@keyframes oa-shimmer {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;

const PLUGIN_CLIENT_JS = `(function () {
  function parseJsonSafe(text) {
    try { return JSON.parse(text); } catch { return { error: text }; }
  }
  async function request(pluginId, method, subPath, body) {
    const clean = subPath.startsWith('/') ? subPath : '/' + subPath;
    const init = {
      method: method,
      credentials: 'same-origin',
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
      body: method === 'POST' ? JSON.stringify(body === undefined ? {} : body) : undefined
    };
    const res = await fetch('/api/plugins/' + encodeURIComponent(pluginId) + clean, init);
    const text = await res.text();
    const data = parseJsonSafe(text);
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || ('HTTP ' + res.status);
      const err = new Error(String(msg));
      if (data && data.code) err.code = data.code;
      if (data && typeof data === 'object') err.details = data;
      throw err;
    }
    return data;
  }
  const listeners = new Set();
  let lastContext = { selectedProfileIds: [], profiles: [] };
  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin) return;
    if (ev.data && ev.data.type === 'workbench:context' && ev.data.payload) {
      lastContext = ev.data.payload;
      listeners.forEach(function (fn) { try { fn(lastContext); } catch {} });
    }
  });
  window.WorkbenchPluginClient = {
    get: function (pluginId, subPath) { return request(pluginId, 'GET', subPath); },
    post: function (pluginId, subPath, body) { return request(pluginId, 'POST', subPath, body); },
    getHostContext: function () { return lastContext; },
    onHostContext: function (cb) {
      listeners.add(cb);
      try { cb(lastContext); } catch {}
      try { window.parent.postMessage({ type: 'workbench:plugin-ready' }, window.location.origin); } catch {}
      return function () { listeners.delete(cb); };
    },
    toast: function (message) {
      try { window.parent.postMessage({ type: 'workbench:toast', message: String(message || '') }, window.location.origin); } catch {}
    },
    subscribeEvents: function (onEvent, options) {
      if (typeof EventSource !== 'function') return function () {};
      const opts = options && typeof options === 'object' ? options : null;
      const pluginId = opts && typeof opts.pluginId === 'string' && opts.pluginId ? opts.pluginId : '';
      const explicitTopics = opts && Array.isArray(opts.topics) && opts.topics.length > 0 ? opts.topics : null;
      const defaultPluginTopics = pluginId && !explicitTopics ? ['plugins', 'workspace'] : null;
      const topicFilter = explicitTopics || defaultPluginTopics;
      const debounceMs = opts
        ? (typeof opts.debounceMs === 'number' && opts.debounceMs >= 0 ? opts.debounceMs : 200)
        : 0;
      let timer = null;
      let closed = false;
      function matchesPluginAndTopics(data) {
        if (!opts) return true;
        const reason = data && typeof data.reason === 'string' ? data.reason : '';
        const evTopics = data && Array.isArray(data.topics) ? data.topics : [];
        if (pluginId) {
          if (reason.startsWith('plugin:')) {
            if (reason !== 'plugin:' + pluginId && !reason.startsWith('plugin:' + pluginId + ':')) {
              return false;
            }
            if (!explicitTopics) return true;
          } else if (
            reason.startsWith('plugins:enable:') ||
            reason.startsWith('plugins:disable:') ||
            reason.startsWith('plugins:reload:')
          ) {
            if (!reason.endsWith(':' + pluginId)) return false;
            if (!explicitTopics) return true;
          }
        }
        if (topicFilter) {
          let hit = false;
          for (let i = 0; i < topicFilter.length; i++) {
            if (evTopics.indexOf(topicFilter[i]) !== -1) {
              hit = true;
              break;
            }
          }
          if (!hit) return false;
        }
        return true;
      }
      const es = new EventSource('/api/workspace/events');
      es.addEventListener('invalidate', function (ev) {
        if (closed) return;
        let data;
        try { data = JSON.parse(ev.data); } catch { return; }
        if (!matchesPluginAndTopics(data)) return;
        if (debounceMs <= 0) {
          try { onEvent(data); } catch {}
          return;
        }
        if (timer !== null) clearTimeout(timer);
        const latestData = data;
        timer = setTimeout(function () {
          timer = null;
          if (!closed) {
            try { onEvent(latestData); } catch {}
          }
        }, debounceMs);
      });
      return function () {
        closed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        es.close();
      };
    },
    copyText: async function (text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text));
        return;
      }
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  };
})();
`;

const FORBIDDEN_PLUGIN_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-security-policy',
  'content-security-policy-report-only',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'x-content-type-options',
]);

function sanitizePluginResponseHeaders(
  raw: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.trim().toLowerCase();
    if (!lower || FORBIDDEN_PLUGIN_RESPONSE_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(value)) continue;
    out[lower] = value;
  }
  return out;
}

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const sendJson = (res: ServerResponse, status: number, body: unknown): true => {
  res.writeHead(status, {
    'content-type': 'application/json;charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
  return true;
};

const sendText = (
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Uint8Array,
): true => {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
  return true;
};

export async function handlePluginRoutes(
  pluginHost: PluginHostService | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  input: unknown,
): Promise<boolean> {
  if (!route.startsWith('/api/plugins') && !route.startsWith('/plugins/')) {
    return false;
  }
  if (!pluginHost) {
    return sendJson(res, 503, { code: 'PLUGIN_HOST_UNAVAILABLE', error: '插件宿主尚未就绪' });
  }

  if (req.method === 'GET' && route === '/plugins/_shared/plugin-theme.css') {
    return sendText(res, 200, 'text/css; charset=utf-8', PLUGIN_THEME_CSS);
  }
  if (req.method === 'GET' && route === '/plugins/_shared/plugin-client.js') {
    return sendText(res, 200, 'text/javascript; charset=utf-8', PLUGIN_CLIENT_JS);
  }

  if (req.method === 'GET' && route.startsWith('/plugins/')) {
    const rest = route.slice('/plugins/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return sendJson(res, 404, { code: 'NOT_FOUND', error: '插件资源不存在' });
    const pluginId = safeDecodeUriComponent(rest.slice(0, slash));
    const relPath = safeDecodeUriComponent(rest.slice(slash + 1));
    if (pluginId === null || relPath === null) {
      return sendJson(res, 400, { code: 'INVALID_URI', error: '插件资源路径编码无效' });
    }
    const resolved = await pluginHost.resolvePluginUiAsset(pluginId, relPath);
    if (!resolved) return sendJson(res, 404, { code: 'NOT_FOUND', error: '插件界面文件不存在' });
    return sendText(res, 200, resolved.asset.contentType, resolved.bytes);
  }

  if (req.method === 'GET' && route === '/api/plugins') {
    return sendJson(res, 200, await pluginHost.overview());
  }
  if (req.method === 'GET' && route === '/api/plugins/capabilities') {
    return sendJson(res, 200, { capabilities: pluginHost.listCapabilities() });
  }
  if (req.method === 'POST' && route === '/api/plugins/enable') {
    const { pluginId } = PluginIdBody.parse(input);
    return sendJson(res, 200, await pluginHost.enablePlugin(pluginId));
  }
  if (req.method === 'POST' && route === '/api/plugins/disable') {
    const { pluginId } = PluginIdBody.parse(input);
    return sendJson(res, 200, await pluginHost.disablePlugin(pluginId));
  }
  if (req.method === 'POST' && route === '/api/plugins/reload') {
    const { pluginId } = PluginIdBody.parse(input);
    return sendJson(res, 200, await pluginHost.reloadPlugin(pluginId));
  }
  if (req.method === 'POST' && route === '/api/plugins/rescan') {
    return sendJson(res, 200, await pluginHost.rescan());
  }
  if (req.method === 'POST' && route === '/api/plugins/open-dir') {
    const directory = await pluginHost.openExternalDirectory();
    return sendJson(res, 200, { directory });
  }
  if (req.method === 'POST' && route === '/api/plugins/capabilities/invoke') {
    const parsed = InvokeCapabilityBody.parse(input);
    const result = await pluginHost.invokeCapability(parsed.capabilityId, parsed.input);
    return sendJson(res, 200, { ok: true, result });
  }

  if (req.method === 'GET' && route === '/api/plugins/_services/state') {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rawServices = urlObj.searchParams.get('services') ?? '';
    const serviceIds = rawServices
      ? rawServices
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    return sendJson(res, 200, await pluginHost.getBrowserServicesSnapshot(serviceIds));
  }
  if (req.method === 'POST' && route === '/api/plugins/_services/toggle') {
    const parsed = ToggleBrowserServiceBody.safeParse(input);
    if (!parsed.success) {
      return sendJson(res, 400, {
        code: 'INVALID_REQUEST',
        error: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    const entry = await pluginHost.toggleBrowserService(parsed.data);
    return sendJson(res, 200, { ok: true, entry });
  }
  if (req.method === 'POST' && route === '/api/plugins/_services/recheck') {
    const parsed = RecheckBrowserServiceBody.safeParse(input);
    if (!parsed.success) {
      return sendJson(res, 400, {
        code: 'INVALID_REQUEST',
        error: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    const entry = await pluginHost.recheckBrowserService(parsed.data);
    return sendJson(res, 200, { ok: true, entry });
  }

  if (route.startsWith('/api/plugins/') && (req.method === 'GET' || req.method === 'POST')) {
    const rest = route.slice('/api/plugins/'.length);
    const slash = rest.indexOf('/');
    const pluginId = safeDecodeUriComponent(slash >= 0 ? rest.slice(0, slash) : rest);
    if (pluginId === null) {
      return sendJson(res, 400, { code: 'INVALID_URI', error: '插件标识编码无效' });
    }
    const subPath = slash >= 0 ? rest.slice(slash) : '/';
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const query: Record<string, string> = {};
    for (const [k, v] of urlObj.searchParams.entries()) query[k] = v;

    const result = await pluginHost.dispatchPluginHttp(pluginId, {
      method: req.method,
      path: subPath,
      query,
      body: input,
    });
    if (!result) {
      return sendJson(res, 404, { code: 'PLUGIN_ROUTE_NOT_FOUND', error: '插件接口不存在' });
    }
    const status = result.status ?? 200;
    const safeHeaders = sanitizePluginResponseHeaders(result.headers);
    if (result.rawBytes !== undefined) {
      const maxPluginBinaryBytes = 5 * 1024 * 1024;
      if (result.rawBytes.byteLength > maxPluginBinaryBytes) {
        return sendJson(res, 413, {
          code: 'PLUGIN_BINARY_TOO_LARGE',
          error: '插件二进制响应超出 5 MiB 上限',
        });
      }
      res.writeHead(status, {
        ...safeHeaders,
        'content-type': safeHeaders['content-type'] ?? 'application/octet-stream',
        'cache-control': safeHeaders['cache-control'] ?? 'private, no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(result.rawBytes);
      return true;
    }
    if (result.rawText !== undefined) {
      res.writeHead(status, {
        ...safeHeaders,
        'content-type': safeHeaders['content-type'] ?? 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(result.rawText);
      return true;
    }
    res.writeHead(status, {
      ...safeHeaders,
      'content-type': 'application/json;charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(result.body));
    return true;
  }

  return false;
}
