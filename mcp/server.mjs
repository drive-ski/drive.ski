#!/usr/bin/env node
/**
 * drive.ski - Zero-Dependency Local Stdio MCP Server
 *
 * Run directly with Node 18+:
 *   node mcp/server.mjs [--region co|ca]
 *
 * Optional env:
 *   DRIVE_SKI_REGION=co|ca
 *   DRIVE_SKI_BASE_URL=https://drive.ski
 */

import readline from 'node:readline';
import { resolveServerBaseUrl, resolveServerRegion } from './args.mjs';
import { handleMcpRequest } from './tools.mjs';

const cliArgs = process.argv.slice(2);
const baseUrl = resolveServerBaseUrl(cliArgs, process.env);
const defaultRegion = resolveServerRegion(cliArgs, process.env);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    return;
  }
  const reply = await handleMcpRequest(msg, { baseUrl, ...(defaultRegion ? { defaultRegion } : {}) });
  if (reply !== null) {
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
});
