// MCP server over stdio (newline-delimited JSON-RPC 2.0). No SDK dependency.
// stdout carries the protocol only; every log line goes to stderr.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LightroomClient } from './lightroom-client.mjs';
import { makeAuth } from './auth.mjs';
import { openDatabase } from './sqlite.mjs';
import { TOOLS } from './tools.mjs';
import { PACKAGE_ROOT } from './config.mjs';

const PROTOCOL_VERSION = '2025-06-18';
export const VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
const SERVER_INFO = { name: 'lightroom-mcp', title: 'Adobe Lightroom', version: VERSION };

const INSTRUCTIONS = `Adobe Lightroom tools. If a tool says you are not signed in, call lightroom_connect and give the user the link it returns.
To find images, prefer lightroom_search_assets (fast, searchable by lens, camera, date, place). Check lightroom_index_status first: until the first sync is complete, results are partial; say so, and offer to keep calling lightroom_sync.
Albums and folders you create always go inside the top-level "Automation" folder. Photos are never deleted. lightroom_apply_edit runs an edit as an Adobe job on an image URL you supply; the result is not written back to the Lightroom library.`;

// Everything a tool call needs. The client and the database are created once and reused.
export function createContext(cfg) {
  const client = new LightroomClient({ baseUrl: cfg.lrBase }, { getAuth: makeAuth(cfg) });
  let dbPromise = null;
  const db = () => (dbPromise ??= openDatabase(cfg.dbFile));
  return { cfg, client, db };
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function dispatch(msg, ctx) {
  const { id, method, params } = msg ?? {};
  const isNotification = id === undefined;
  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return isNotification ? null : rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const data = await tool.run({ args: params?.arguments ?? {}, ...ctx });
        if (data?.__mcpContent) return rpcResult(id, { content: data.__mcpContent });
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
      } catch (err) {
        return rpcResult(id, { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function runStdio(cfg, { input = process.stdin, output = process.stdout, exitOnClose = true } = {}) {
  const ctx = createContext(cfg);
  const send = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input, crlfDelay: Infinity });
  let pending = 0;
  let closed = false;
  // When Claude closes the pipe, finish any calls in flight, then exit (this also stops a sign-in page).
  const maybeExit = () => {
    if (closed && pending === 0 && exitOnClose) process.exit(0);
  };
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send(rpcError(null, -32700, 'Parse error'));
      return;
    }
    pending += 1;
    try {
      // Requests run concurrently, as MCP allows; each reply carries its own id.
      const batch = Array.isArray(msg) ? msg : [msg];
      const replies = (await Promise.all(batch.map((m) => dispatch(m, ctx)))).filter(Boolean);
      if (replies.length) send(Array.isArray(msg) ? replies : replies[0]);
    } catch (err) {
      process.stderr.write(`lightroom-mcp: ${err.stack || err.message}\n`);
    } finally {
      pending -= 1;
      maybeExit();
    }
  });
  rl.on('close', () => {
    closed = true;
    maybeExit();
  });
  process.stderr.write(`lightroom-mcp ${VERSION} ready (data in ${cfg.home})\n`);
  return ctx;
}
