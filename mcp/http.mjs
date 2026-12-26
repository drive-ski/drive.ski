/**
 * drive.ski - Shared MCP HTTP Transport & Upstream Fetch Primitives
 *
 * Shared by mcp/tools.mjs, mcp/compare.mjs, and SkiLLM edge/worker.mjs
 * so bounded body reads, protocol header negotiation, and timed JSON fetches
 * exist in a single canonical module.
 */

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

export async function readBoundedText(request, maxBytes) {
  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, status: 413, text: '' };
  }
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          reader.cancel().catch(() => {});
          return { ok: false, status: 413, text: '' };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return { ok: true, status: 200, text: TEXT_DECODER.decode(merged) };
    } catch {
      return { ok: false, status: 400, text: '' };
    }
  }
  try {
    const text = await request.text();
    if (TEXT_ENCODER.encode(text).byteLength > maxBytes) {
      return { ok: false, status: 413, text: '' };
    }
    return { ok: true, status: 200, text };
  } catch {
    return { ok: false, status: 400, text: '' };
  }
}

export function protocolHeadersForPost(request, replyOrReplies, negotiateFn) {
  const list = Array.isArray(replyOrReplies) ? replyOrReplies : replyOrReplies ? [replyOrReplies] : [];
  const initReply = list.find((r) => typeof r?.result?.protocolVersion === 'string');
  if (initReply) {
    return { 'MCP-Protocol-Version': initReply.result.protocolVersion };
  }
  const discoverVerReply = list.find(
    (r) => typeof r?.result?._meta?.['io.modelcontextprotocol/protocolVersion'] === 'string',
  );
  if (discoverVerReply) {
    return { 'MCP-Protocol-Version': discoverVerReply.result._meta['io.modelcontextprotocol/protocolVersion'] };
  }
  const reqVer = request.headers.get('MCP-Protocol-Version');
  if (reqVer && reqVer.trim()) {
    return { 'MCP-Protocol-Version': negotiateFn(reqVer) };
  }
  const discoverReply = list.find(
    (r) =>
      r?.result?.resultType === 'complete' &&
      Array.isArray(r?.result?.supportedVersions) &&
      r.result.supportedVersions.length > 0,
  );
  if (discoverReply) {
    return { 'MCP-Protocol-Version': negotiateFn(discoverReply.result.supportedVersions[0]) };
  }
  return {};
}

export async function fetchJson(
  baseUrl,
  relPath,
  fetchImpl,
  { timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS, cacheTtlS = 120 } = {},
) {
  const url = `${baseUrl.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_UPSTREAM_TIMEOUT_MS;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, safeTimeout)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    let res;
    try {
      const init = {
        headers: { Accept: 'application/json', 'User-Agent': 'DriveSkiMCP/2.1' },
        cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': cacheTtlS } },
      };
      if (controller) init.signal = controller.signal;
      res = await fetchImpl(url, init);
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw new Error(`Upstream timeout for ${relPath}`);
      }
      throw new Error(`Upstream fetch error for ${relPath}`);
    }

    if (!res || !res.ok) {
      const err = new Error(`Upstream HTTP ${res?.status ?? 0} for ${relPath}`);
      err.httpStatus = res?.status ?? 0;
      throw err;
    }
    try {
      return await res.json();
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw new Error(`Upstream timeout for ${relPath}`);
      }
      throw new Error(`Upstream invalid JSON for ${relPath}`);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}
