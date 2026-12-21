/**
 * drive.ski - Cloudflare Worker Streamable HTTP MCP Endpoint (/mcp)
 *
 * Zero-dependency remote MCP transport wrapping https://drive.ski static JSON
 * feeds. Deploy with `wrangler deploy` on Cloudflare Workers free tier.
 */

import { KNOWN_REGIONS } from '../js/core/region.js';
import { canonicalPublicBaseUrl, inferHostRegionId } from './args.mjs';
import { protocolHeadersForPost, readBoundedText } from './http.mjs';
import {
  MAX_MCP_BATCH,
  MAX_MCP_BYTES,
  MCP_PROTOCOL_VERSION,
  READONLY_TOOL_DEFINITIONS,
  RESOURCE_DEFINITIONS,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  handleMcpRequest,
  isReadOnlyMcpUrl,
  negotiateProtocolVersion,
} from './tools.mjs';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const isRegionHost =
      url.hostname.endsWith('.drive.ski') && url.hostname !== 'mcp.drive.ski' && url.hostname !== 'www.drive.ski';
    const envBase = typeof env.DRIVE_SKI_BASE_URL === 'string' ? env.DRIVE_SKI_BASE_URL.trim() : '';
    const baseUrl =
      isRegionHost && (!envBase || envBase === 'https://drive.ski')
        ? `https://${url.hostname}`
        : (envBase || 'https://drive.ski');
    const publicBaseUrl = canonicalPublicBaseUrl(baseUrl);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const isMcpPath = url.pathname === '/' || url.pathname === '/mcp' || url.pathname === '/mcp/readonly';
    const readOnly = isReadOnlyMcpUrl(url);
    const activeTools = readOnly ? READONLY_TOOL_DEFINITIONS : TOOL_DEFINITIONS;

    if (request.method === 'GET' && isMcpPath) {
      const accept = String(request.headers.get('Accept') || '').toLowerCase();
      if ((url.pathname === '/mcp' || url.pathname === '/mcp/readonly') && accept.includes('text/event-stream')) {
        return new Response(
          JSON.stringify({ error: 'Method Not Allowed: SSE stream not supported on GET /mcp; use POST /mcp.' }),
          {
            status: 405,
            headers: {
              'Content-Type': 'application/json',
              Allow: 'POST, OPTIONS',
              'Cache-Control': 'no-store',
              ...CORS_HEADERS,
            },
          },
        );
      }
      return new Response(
        JSON.stringify({
          server: SERVER_INFO,
          protocolVersion: MCP_PROTOCOL_VERSION,
          transport: 'streamable-http',
          endpoint: readOnly ? '/mcp/readonly' : '/mcp',
          ...(readOnly ? { profile: 'readonly' } : {}),
          region: inferHostRegionId(baseUrl) || 'co',
          regions: Object.keys(KNOWN_REGIONS),
          tools: activeTools.map((t) => t.name),
          resources: RESOURCE_DEFINITIONS.map((r) => r.uri),
          serverCard: `${publicBaseUrl}/.well-known/mcp/server-card.json`,
          docs: `${publicBaseUrl}/agents.html`,
        }, null, 2),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            ...CORS_HEADERS,
          },
        },
      );
    }

    if (request.method !== 'POST' || !isMcpPath) {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, OPTIONS', ...CORS_HEADERS },
      });
    }

    const rawBody = await readBoundedText(request, MAX_MCP_BYTES);
    if (!rawBody.ok) {
      const msg = rawBody.status === 413 ? 'Payload too large' : 'Failed reading body';
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg } }),
        { status: rawBody.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
      );
    }

    let body;
    try {
      body = JSON.parse(rawBody.text);
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
        { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
      );
    }

    const allowFeedbackRelay = !request.headers.get('X-Drive-Ski-Relay') && url.origin !== publicBaseUrl;
    const mcpOpts = { baseUrl, requestUrl: request.url, allowFeedbackRelay, readOnly };

    if (Array.isArray(body)) {
      if (body.length === 0) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
        );
      }
      if (body.length > MAX_MCP_BATCH) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `Invalid Request: batch size exceeds limit (${MAX_MCP_BATCH})` },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
        );
      }
      const replies = (
        await Promise.all(
          body.map((item) =>
            handleMcpRequest(item, mcpOpts).catch(() => ({
              jsonrpc: '2.0',
              id: item?.id ?? null,
              error: { code: -32603, message: 'Internal error' },
            })),
          ),
        )
      ).filter((r) => r !== null);
      const protoHdr = protocolHeadersForPost(request, replies, negotiateProtocolVersion);
      if (replies.length === 0) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS, ...protoHdr } });
      return new Response(JSON.stringify(replies), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...protoHdr },
      });
    }

    const reply = await handleMcpRequest(body, mcpOpts).catch(() => ({
      jsonrpc: '2.0',
      id: body?.id ?? null,
      error: { code: -32603, message: 'Internal error' },
    }));
    const protoHdr = protocolHeadersForPost(request, reply, negotiateProtocolVersion);
    if (reply === null) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS, ...protoHdr } });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...protoHdr },
    });
  },
};
