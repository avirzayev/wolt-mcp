// No tool places an order unless place_order gets a valid confirm token (that
// path is covered by place-order.test.mjs). Two checks:
//
//  1. Static: no URL in the server's source points at an order-placement or
//     payment endpoint — except the one purchase URL, and only in lib/order.js.
//  2. Dynamic: every tool is called (both stdio and server mode) against a
//     stubbed Wolt that answers 200 to everything, and every request that
//     isn't a GET must hit a known non-ordering endpoint — basket writes,
//     search, checkout PREVIEW, favourites, login. A new write endpoint has to
//     be added to the allowlist below on purpose.
import assert from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP = join(HERE, "..");

const dir = mkdtempSync(join(tmpdir(), "wolt-no-order-"));
process.env.WOLT_STATE_DIR = dir;
process.env.WOLT_LAT = "32.0853";
process.env.WOLT_LON = "34.7818";
delete process.env.WOLT_BEARER_TOKEN;
delete process.env.WOLT_REFRESH_TOKEN;
const exp = Math.floor(Date.now() / 1000) + 3600;
const fakeJwt = ["e30", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "sig"].join(".");
writeFileSync(join(dir, "tokens.json"), JSON.stringify({ accessToken: fakeJwt, refreshToken: "fake-refresh" }));

// Paths that would place, confirm or pay for an order.
const ORDER_PLACEMENT = [
  /\/orders?(\/|\?|$)/i,          // .../v1/orders, .../order/...
  /purchases?(\/|\?|$)/i,
  /place[-_]?order/i,
  /checkout\/(submit|confirm|pay|place|complete)/i,
  /\/payments?(\/|\?|$)/i,
  /\/pay(\/|\?|$)/i
];
// The one read-only order path: GET order_history/purchase/{id} (get_order).
const isOrderHistoryRead = (u) => /\/order-tracking-api\/v1\/order_history\//.test(u);
// The one order-placing URL, behind place_order's confirm token.
const PURCHASE_URL = "https://restaurant-api.wolt.com/v2/purchases";

// --- 1. static scan of every URL literal in the server ---
const sources = ["server.mjs", "server-http.mjs", ...readdirSync(join(MCP, "lib")).map((f) => join("lib", f))];
for (const f of sources) {
  const src = readFileSync(join(MCP, f), "utf8");
  for (const url of src.match(/https:\/\/[^\s"'`]+/g) || []) {
    if (isOrderHistoryRead(url)) continue;
    if (f === join("lib", "order.js") && url === PURCHASE_URL) continue;
    for (const re of ORDER_PLACEMENT) assert(!re.test(url), `${f}: order-placement URL ${url}`);
  }
}

// --- 2. call every tool against a stub, record every request ---
const WRITE_ALLOWLIST = [
  /^https:\/\/consumer-api\.wolt\.com\/order-xp\/v1\/baskets$/,                // add_to_cart / update_cart_item
  /^https:\/\/consumer-api\.wolt\.com\/order-xp\/v1\/baskets\/bulk\/delete$/,  // clear_basket
  /^https:\/\/consumer-api\.wolt\.com\/order-xp\/web\/v2\/pages\/checkout$/,   // checkout_preview (prices only)
  /^https:\/\/restaurant-api\.wolt\.com\/v1\/pages\/search$/,                  // search
  /^https:\/\/consumer-api\.wolt\.com\/consumer-api\/consumer-assortment\/v1\/venues\/slug\/[^/]+\/assortment\/items(\/search)?$/,
  /^https:\/\/restaurant-api\.wolt\.com\/v3\/venues\/favourites\/[a-f0-9]{24}$/,
  /^https:\/\/authentication\.wolt\.com\/v1\/wauth2\/access_token$/,            // token refresh / email login
  /^https:\/\/authentication\.wolt\.com\/v3\/users\/email_login$/               // login_start
];

const VENUE_ID = "a".repeat(24);
const requests = [];
const fakeBody = (url) => url.includes("/pages/baskets")
  ? { baskets: [{ id: "basket-1", currency: "ILS", venue: { id: VENUE_ID, country: "ISR", name: "V" }, items: [{ id: "b".repeat(24), name: "Milk", count: 1, price: 590 }, { id: "c".repeat(24), name: "Bread", count: 1, price: 900 }] }] }
  : url.includes("/assortment/items") && !url.includes("/search") ? {
    categories: [{ id: "f".repeat(24), item_ids: ["b".repeat(24), "c".repeat(24)] }],
    items: [["b", "Milk", 590], ["c", "Bread", 900]].map(([ch, name, price]) => ({ id: ch.repeat(24), name, price, checksum: `ck-${ch}`, can_be_promoted: { basket: true, venue: true, credits: true }, options: [], restrictions: [] })),
    options: []
  }
  : url.includes("email_login") ? { email_hash: "x", includes_code: false }
  : url.includes("access_token") ? { access_token: fakeJwt, refresh_token: "fake-refresh-2" }
  : {};
const stub = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  requests.push({ method: (init.method || "GET").toUpperCase(), url });
  return new Response(JSON.stringify(fakeBody(url)), { status: 200, headers: { "content-type": "application/json" } });
};
globalThis.fetch = stub;
const { setFetchImpl } = await import("../lib/http.js");
setFetchImpl(stub);

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../server.mjs");

const item = { id: "b".repeat(24), name: "Milk", price: 590, count: 2 };
const ARGS = {
  search_products: { query: "milk" },
  search_restaurant_dishes: { query: "pizza" },
  use_saved_address: {},
  plan_cart: { ingredients: ["1 milk", "1 bread"], venue_slug: "some-store" },
  add_to_cart: { venue_id: VENUE_ID, venue_slug: "some-store", currency: "ILS", country: "isr", city_slug: "tel-aviv", items: [item] },
  get_baskets: {},
  clear_basket: { basket_id: "basket-1" },
  get_venue: { venue_slug: "some-store" },
  get_venue_menu: { venue_slug: "some-store" },
  get_venue_categories: { venue_slug: "some-store" },
  find_item: { item: "milk", venue_slug: "some-store" },
  get_dish_options: { venue_slug: "some-store", item_id: "b".repeat(24) },
  get_order_history: {},
  get_order: { purchase_id: "p1" },
  resolve_address: { address: "Dizengoff 1, Tel Aviv" },
  get_feed: {},
  top_venues: {},
  search_venues: { query: "sushi" },
  get_payment_methods: {},
  get_favorites: {},
  add_favorite: { venue_id: VENUE_ID },
  remove_favorite: { venue_id: VENUE_ID },
  checkout_preview: { venue_id: VENUE_ID, venue_slug: "some-store", tip: 0 },
  prepare_order: { venue_id: VENUE_ID, venue_slug: "some-store", tip: 0 },
  place_order: { confirm_token: "not-a-token-from-prepare-order" },
  get_active_orders: {},
  get_order_status: { order_id: "p1" },
  update_cart_item: { venue_id: VENUE_ID, item_id: "b".repeat(24), count: 3 },
  login_start: { email: "someone@example.com" },
  login_finish: { code_or_link: "https://wolt.com/en/me/magic_login?email=someone%40example.com&token=fake-magic-token-0123456789" },
  set_wolt_token: { refresh_token: "fake-refresh" },
  get_wolt_profile: {},
  set_location: { lat: 32.0853, lon: 34.7818, label: "Tel Aviv" },
  wolt_status: {}
};
// Launches a real browser; it never talks to an order endpoint either way.
const SKIP = new Set(["login_via_chrome"]);

let called = 0;
for (const serverMode of [false, true]) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer({ serverMode }).connect(serverT);
  const client = new Client({ name: "no-order", version: "1" }, { capabilities: {} });
  await client.connect(clientT);
  const { tools } = await client.listTools();
  for (const t of tools) {
    if (SKIP.has(t.name)) continue;
    assert(ARGS[t.name], `no-order.test.mjs has no arguments for tool ${t.name} — add them so it is exercised`);
    await client.callTool({ name: t.name, arguments: ARGS[t.name] });
    called++;
  }
  await client.close();
}

assert(requests.length > 20, `expected the tools to make requests, saw ${requests.length}`);
for (const { method, url } of requests) {
  if (!isOrderHistoryRead(url)) {
    for (const re of ORDER_PLACEMENT) assert(!re.test(url), `${method} ${url} looks like order placement`);
  } else {
    assert.equal(method, "GET", `order history must only be read: ${method} ${url}`);
  }
  if (method !== "GET") assert(WRITE_ALLOWLIST.some((re) => re.test(url.split("?")[0])), `unexpected ${method} ${url}`);
}
const writes = requests.filter((r) => r.method !== "GET");
assert(writes.some((r) => r.url.includes("/order-xp/v1/baskets")), "add_to_cart should have written a basket");
assert(writes.some((r) => r.url.includes("/pages/checkout")), "checkout_preview should have priced the basket");

console.log(`no-order.test.mjs: ${called} tool calls, ${requests.length} requests (${writes.length} writes), none to an order endpoint`);
