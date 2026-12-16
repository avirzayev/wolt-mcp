// Server mode over HTTP: auth, health, the tool surface, and no IP lookup.
// Offline: every outbound fetch except to the local test server is refused
// and recorded, so a stray call fails the test instead of reaching the net.
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Before any lib module loads: they read these at import time.
process.env.WOLT_STATE_DIR = mkdtempSync(join(tmpdir(), "wolt-http-mode-"));
delete process.env.WOLT_LAT;
delete process.env.WOLT_LON;
delete process.env.WOLT_BEARER_TOKEN;
delete process.env.WOLT_REFRESH_TOKEN;
delete process.env.WOLT_MCP_TOKEN;

const realFetch = globalThis.fetch;
const outbound = [];
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u.startsWith("http://127.0.0.1:")) return realFetch(url, init);
  outbound.push(u);
  throw new Error(`offline test: blocked ${u}`);
};

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { startHttpServer, bearerMatches } = await import("../server-http.mjs");

const TOKEN = "test-token-" + Math.random().toString(36).slice(2);

// Refuses to start without a token.
await assert.rejects(() => startHttpServer({ token: "", port: 0, host: "127.0.0.1" }), /WOLT_MCP_TOKEN/);
await assert.rejects(() => startHttpServer({ token: undefined, port: 0, host: "127.0.0.1" }), /WOLT_MCP_TOKEN/);

assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
assert.equal(bearerMatches(`bearer ${TOKEN}`, TOKEN), true);
assert.equal(bearerMatches(TOKEN, TOKEN), false, "token without the Bearer scheme");
assert.equal(bearerMatches(`Bearer ${TOKEN}x`, TOKEN), false);
assert.equal(bearerMatches(undefined, TOKEN), false);

const http = await startHttpServer({ token: TOKEN, port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${http.address().port}`;

const listToolsBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

try {
  // /health needs no auth.
  let r = await realFetch(`${base}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });

  // 401 without a token, and with a wrong one.
  r = await realFetch(`${base}/mcp`, { method: "POST", headers: mcpHeaders, body: listToolsBody });
  assert.equal(r.status, 401, "no Authorization header");
  r = await realFetch(`${base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: "Bearer wrong" }, body: listToolsBody });
  assert.equal(r.status, 401, "wrong token");
  r = await realFetch(`${base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Basic ${TOKEN}` }, body: listToolsBody });
  assert.equal(r.status, 401, "wrong scheme");
  // GET /mcp is also behind auth.
  r = await realFetch(`${base}/mcp`);
  assert.equal(r.status, 401, "GET without auth");

  // 200 with the token on a raw tools/list (stateless: no initialize needed).
  r = await realFetch(`${base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${TOKEN}` }, body: listToolsBody });
  assert.equal(r.status, 200, "tools/list with the token");
  const raw = await r.json();
  assert(raw.result?.tools?.length >= 25, "raw tools/list returns the tool surface");

  // A real MCP client end to end.
  const client = new Client({ name: "http-test", version: "1" }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    fetch: realFetch,
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } }
  }));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of ["login_start", "login_finish", "set_wolt_token", "search_products", "plan_cart", "add_to_cart", "checkout_preview", "set_location", "use_saved_address"]) {
    assert(names.includes(name), `missing tool: ${name}`);
  }
  assert(!names.includes("login_via_chrome"), "login_via_chrome must not be offered in server mode");

  // No location set: every location-needing tool must fail asking for one,
  // and must not have asked ipapi.co (or anyone) to guess it.
  const calls = [
    ["search_products", { query: "milk" }],
    ["search_restaurant_dishes", { query: "pizza" }],
    ["plan_cart", { ingredients: ["milk"] }],
    ["get_feed", {}],
    ["top_venues", {}],
    ["search_venues", { query: "sushi" }],
    ["get_baskets", {}],
    ["checkout_preview", {}]
  ];
  for (const [name, args] of calls) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} should fail without a location`);
    assert.match(res.content[0].text, /No delivery location is set/, `${name}: ${res.content[0].text}`);
    assert.doesNotMatch(res.content[0].text, /IP/, `${name} should not mention IP detection in server mode`);
  }
  const status = JSON.parse((await client.callTool({ name: "wolt_status", arguments: {} })).content[0].text);
  assert.equal(status.location.label, "not set");
  assert.match(status.loginDetail, /login_start/, "setup hint points at the email login");

  assert.deepEqual(outbound.filter((u) => u.includes("ipapi")), [], "ipapi.co was called in server mode");
  assert.deepEqual(outbound, [], `unexpected outbound calls: ${outbound.join(", ")}`);

  await client.close();
} finally {
  await new Promise((res) => http.close(res));
  http.closeAllConnections?.();
}
console.log("server-http.test.mjs: auth, health, tool surface and no-IP-lookup all hold");
