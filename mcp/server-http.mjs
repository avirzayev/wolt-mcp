#!/usr/bin/env node
// Server mode: the same Wolt tools over MCP streamable HTTP, for running on a
// server (in a container) instead of next to a desktop MCP client.
//
//   POST /mcp      MCP streamable HTTP, stateless. Every request needs
//                  Authorization: Bearer $WOLT_MCP_TOKEN, else 401.
//   GET  /health   200 {"ok":true}, no auth — for container health checks.
//
// Differences from stdio: login is by email (login_start/login_finish, no
// browser to open), and the delivery location never comes from an IP lookup —
// only set_location, use_saved_address or WOLT_LAT/WOLT_LON.
//
// Stateless on purpose: tool state (tokens, location) lives in WOLT_STATE_DIR,
// not in the MCP session, so each request gets a fresh server and transport
// and a restart loses nothing.
import { createServer as createHttpServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "./server.mjs";

// Hashing both sides first gives equal-length buffers, so timingSafeEqual
// neither throws on a length mismatch nor leaks the token's length.
const digest = (s) => createHash("sha256").update(String(s)).digest();
export function bearerMatches(header, token) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header ?? "").trim());
  return !!m && timingSafeEqual(digest(m[1].trim()), digest(token));
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export async function startHttpServer({ token = process.env.WOLT_MCP_TOKEN, port = Number(process.env.PORT || 8000), host = process.env.HOST || "0.0.0.0" } = {}) {
  if (!token || !String(token).trim()) {
    throw new Error("WOLT_MCP_TOKEN is not set — refusing to serve the Wolt tools without authentication.");
  }
  const http = createHttpServer(async (req, res) => {
    const path = (req.url || "/").split("?")[0];
    if (path === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" }, { allow: "GET, HEAD" });
      return sendJson(res, 200, { ok: true });
    }
    if (path !== "/mcp") return sendJson(res, 404, { error: "not found" });
    if (!bearerMatches(req.headers.authorization, token)) {
      return sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    }
    // Stateless mode has no server-initiated stream to GET and no session to
    // DELETE — only POST carries JSON-RPC.
    if (req.method !== "POST") {
      return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { allow: "POST" });
    }
    const server = createServer({ serverMode: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      // The message only — request bodies can hold login links and tokens.
      console.error(`mcp request failed: ${e.message}`);
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => resolve(http));
  });
}

const isMain = (() => {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch (e) { return false; }
})();

if (isMain) {
  try {
    const http = await startHttpServer();
    const { address, port } = http.address();
    console.error(`wolt-mcp server mode listening on http://${address}:${port}/mcp`);
    const stop = () => http.close(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
