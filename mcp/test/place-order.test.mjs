// The confirm-token flow, against a stubbed Wolt (no network):
//
//  - place_order with no token, a tampered token, an expired token, a used
//    token, or a token whose quote no longer matches (basket, total, address,
//    payment method) is refused and sends NO purchase request;
//  - a valid token sends exactly one, and a failed one is never resent;
//  - no tool's input schema has a card-number / CVV style field.
import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "wolt-place-order-"));
process.env.WOLT_STATE_DIR = dir;
process.env.WOLT_LAT = "32.0853";
process.env.WOLT_LON = "34.7818";
delete process.env.WOLT_BEARER_TOKEN;
delete process.env.WOLT_REFRESH_TOKEN;
const exp = Math.floor(Date.now() / 1000) + 3600;
const fakeJwt = ["e30", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "sig"].join(".");
writeFileSync(join(dir, "tokens.json"), JSON.stringify({ accessToken: fakeJwt, refreshToken: "fake-refresh" }));

const VENUE_ID = "a".repeat(24);
const PURCHASE = "https://restaurant-api.wolt.com/v2/purchases";

// Mutable fake account; each case resets it.
let state;
const reset = () => {
  state = {
    items: [{ id: "b".repeat(24), name: "Milk", count: 2, price: 590 }, { id: "c".repeat(24), name: "Bread", count: 1, price: 900 }],
    payable: 2980,
    cardId: "card-uuid-1",
    addressId: "d".repeat(24),
    addressCoords: [34.7818, 32.0853],
    purchaseStatus: 201
  };
};
reset();

const requests = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stub = async (input, init = {}) => {
  const url = String(input);
  const method = (init.method || "GET").toUpperCase();
  requests.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
  if (url.includes("/v3/user/me/payment_methods")) {
    return json({ results: { cards: [{ id: { $uuid: state.cardId }, type: "card", is_default: true, valid_for_payments: true, method_code: "visa", method_title: "Visa •••• 4242" }], invoices: [] } });
  }
  if (url.includes("/v2/delivery/info")) {
    return json({ results: [{ id: state.addressId, alias: "Home", location: { address: "Dizengoff 1", city: "Tel Aviv", user_coordinates: { type: "Point", coordinates: state.addressCoords } } }] });
  }
  if (url.includes("/pages/baskets")) {
    return json({ baskets: [{ id: "basket-1", currency: "ILS", venue: { id: VENUE_ID, country: "ISR", name: "Corner Shop" }, items: state.items }] });
  }
  if (url.includes("/pages/checkout")) {
    return json({
      id: "checkout-1", payable_amount: state.payable,
      purchase_validation: { end_amount: state.payable, delivery_price: 900, discounts: [], offers: [], surcharges: [] },
      telemetry: { delivery_price: 900, service_fee: 0 },
      delivery_configs: [{ schedule: "standard", label: "Standard", estimate: { min: 25, max: 35 } }]
    });
  }
  if (url === PURCHASE) return json({ results: { id: { $oid: "e".repeat(24) }, status: "received" } }, state.purchaseStatus);
  return json({});
};
const { setFetchImpl } = await import("../lib/http.js");
setFetchImpl(stub);
globalThis.fetch = stub;

const { setClock, clearTokens, placeOrder } = await import("../lib/order.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../server.mjs");

let clock = Date.now();
setClock(() => clock);

const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await createServer({ serverMode: true }).connect(serverT);
const client = new Client({ name: "place-order-test", version: "1" }, { capabilities: {} });
await client.connect(clientT);

const call = async (name, args) => {
  let r;
  // Schema violations surface as a thrown protocol error in some SDK versions.
  try { r = await client.callTool({ name, arguments: args }); } catch (e) { return { isError: true, text: e.message, json: null }; }
  const t = r.content?.[0]?.text ?? "";
  let parsed = null;
  try { parsed = JSON.parse(t); } catch (e) {}
  return { isError: !!r.isError, text: t, json: parsed };
};
const purchases = () => requests.filter((r) => r.url === PURCHASE);
const prepare = async () => {
  const r = await call("prepare_order", { venue_id: VENUE_ID, venue_slug: "corner-shop", tip: 0 });
  assert(!r.isError, `prepare_order failed: ${r.text}`);
  return r.json;
};
const refusedWithoutOrder = async (args, why) => {
  const before = purchases().length;
  const r = await call("place_order", args);
  assert(r.isError, `${why}: place_order should have failed, got ${r.text}`);
  assert.equal(purchases().length, before, `${why}: a purchase request was sent`);
  return r;
};

// --- prepare_order: the quote, and nothing placed ---
const quote = await prepare();
assert.equal(purchases().length, 0, "prepare_order must not place anything");
assert.equal(quote.nothingPlaced, true);
assert.deepEqual(quote.items.map((i) => [i.name, i.count, i.lineTotal]), [["Milk", 2, 1180], ["Bread", 1, 900]]);
assert.equal(quote.subtotal, 2080);
assert.equal(quote.deliveryFee, 900);
assert.equal(quote.serviceFee, 0);
assert.equal(quote.tip, 0);
assert.equal(quote.total, 2980);
assert.equal(quote.currency, "ILS");
assert.equal(quote.formatted.total, "29.80 ILS");
assert.equal(quote.deliveryAddress, "Home — Dizengoff 1, Tel Aviv");
assert.deepEqual(quote.paymentMethod, { label: "visa", last4: "4242" });
assert.equal(quote.eta.text, "25-35 min");
assert(typeof quote.confirmToken === "string" && quote.confirmToken.length >= 40, "confirm token should be long and random");
assert(!JSON.stringify(quote).includes(state.cardId), "the quote shows label + last 4 only, not the payment method id");
const second = await prepare();
assert.notEqual(second.confirmToken, quote.confirmToken, "tokens must be random per quote");
// The quote was priced with the saved card and the saved address.
const previewBody = requests.filter((r) => r.url.includes("/pages/checkout")).at(-1).body.purchase_plan;
assert.deepEqual(previewBody.payment_methods, [{ id: state.cardId, type: "card" }]);
assert.equal(previewBody.delivery.delivery_info_id, state.addressId);

// --- missing token ---
await refusedWithoutOrder({ confirm_token: "" }, "empty token");
await refusedWithoutOrder({ confirm_token: "   " }, "blank token");
await refusedWithoutOrder({}, "no token argument");
await assert.rejects(placeOrder(undefined), /No confirm_token/);
assert.equal(purchases().length, 0);

// --- tampered token ---
const flip = (t) => t.slice(0, -1) + (t.at(-1) === "A" ? "B" : "A");
let r = await refusedWithoutOrder({ confirm_token: flip(quote.confirmToken) }, "tampered token");
assert.match(r.text, /Unknown confirm_token/);
await refusedWithoutOrder({ confirm_token: quote.confirmToken + "x" }, "extended token");

// --- expired token ---
{
  const q = await prepare();
  clock += 10 * 60 * 1000 + 1;
  r = await refusedWithoutOrder({ confirm_token: q.confirmToken }, "expired token");
  assert.match(r.text, /expired/);
  clock = Date.now();
}

// --- quote changed since prepare: basket, total, address, payment ---
const changes = {
  "basket count": () => { state.items[0].count = 3; },
  "basket line added": () => { state.items.push({ id: "f".repeat(24), name: "Eggs", count: 1, price: 1500 }); },
  "item price": () => { state.items[1].price = 990; },
  total: () => { state.payable = 3100; },
  "address id": () => { state.addressId = "9".repeat(24); },
  "payment method": () => { state.cardId = "card-uuid-2"; }
};
for (const [what, mutate] of Object.entries(changes)) {
  reset(); clearTokens();
  const q = await prepare();
  mutate();
  r = await refusedWithoutOrder({ confirm_token: q.confirmToken }, `changed ${what}`);
  assert.match(r.text, /quote changed since prepare_order/, `${what}: ${r.text}`);
  // a mismatched token is burnt too: it can't be replayed once things change back
  reset();
  await refusedWithoutOrder({ confirm_token: q.confirmToken }, `replay after ${what}`);
}
// Address gone entirely (location no longer a saved address).
reset(); clearTokens();
{
  const q = await prepare();
  state.addressCoords = [34.80, 32.10];
  r = await refusedWithoutOrder({ confirm_token: q.confirmToken }, "address removed");
}
assert.equal(purchases().length, 0, "no refused case may send a purchase request");

// --- valid token: exactly one purchase request ---
reset(); clearTokens();
{
  const q = await prepare();
  r = await call("place_order", { confirm_token: q.confirmToken });
  assert(!r.isError, `valid token should place: ${r.text}`);
  assert.equal(purchases().length, 1, "a valid token sends exactly one purchase request");
  assert.equal(r.json.orderId, "e".repeat(24));
  assert.equal(r.json.status, "received");
  const [p] = purchases();
  assert.equal(p.method, "POST");
  assert.equal(p.body.payment_method_id, state.cardId, "pays with the saved method by id");
  assert.equal(p.body.payment_method_type, "card");
  assert.equal(p.body.end_amount, 2980);
  assert.equal(p.body.venue_id, VENUE_ID);
  assert.deepEqual(p.body.delivery_info.id, { $oid: state.addressId });
  assert.deepEqual(p.body.items.map((i) => [i.id, i.count]), [["b".repeat(24), 2], ["c".repeat(24), 1]]);
  assert(typeof p.body.client_nonce === "string" && p.body.client_nonce.length > 10);
  const keys = JSON.stringify(p.body).match(/"[a-z_0-9]+":/gi).map((k) => k.slice(1, -2));
  for (const k of keys) assert(!/card_?number|cvv|cvc|security_?code|expiry|^pan$/i.test(k), `purchase body carries card field ${k}`);

  // --- used token ---
  r = await refusedWithoutOrder({ confirm_token: q.confirmToken }, "used token");
  assert.match(r.text, /already used/);
  assert.equal(purchases().length, 1);
}

// --- a failed purchase is not retried ---
reset(); clearTokens();
{
  state.purchaseStatus = 503;
  const before = purchases().length;
  const q = await prepare();
  r = await call("place_order", { confirm_token: q.confirmToken });
  assert(r.isError, "a 503 from the purchase endpoint is an error");
  assert.equal(purchases().length, before + 1, "a failed purchase must be sent exactly once, never retried");
  await refusedWithoutOrder({ confirm_token: q.confirmToken }, "token after failed purchase");
}

// --- no tool schema has a card-number / CVV field; place_order says real money ---
const CARD_FIELD = /card|cvv|cvc|\bpan\b|security_?code|expir|iban|account_?number/i;
const walk = (schema, path, out) => {
  if (!schema || typeof schema !== "object") return;
  for (const [k, v] of Object.entries(schema.properties || {})) { out.push(`${path}.${k}`); walk(v, `${path}.${k}`, out); }
  if (schema.items) walk(schema.items, `${path}[]`, out);
  for (const key of ["anyOf", "oneOf", "allOf"]) for (const s of schema[key] || []) walk(s, path, out);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") walk(schema.additionalProperties, `${path}.*`, out);
};
for (const serverMode of [false, true]) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await createServer({ serverMode }).connect(st);
  const c = new Client({ name: "schema-test", version: "1" }, { capabilities: {} });
  await c.connect(ct);
  const { tools } = await c.listTools();
  const names = tools.map((t) => t.name);
  for (const t of ["prepare_order", "place_order", "get_active_orders", "get_order_status"]) assert(names.includes(t), `missing tool ${t}`);
  for (const t of tools) {
    const fields = [];
    walk(t.inputSchema, t.name, fields);
    for (const f of fields) assert(!CARD_FIELD.test(f.split(".").pop()), `tool schema has a card-style field: ${f}`);
  }
  const place = tools.find((t) => t.name === "place_order");
  assert.match(place.description, /REAL MONEY/);
  assert.match(place.description, /explicitly confirmed this exact quote/);
  assert.deepEqual(Object.keys(place.inputSchema.properties), ["confirm_token"], "place_order takes the token and nothing else");
  await c.close();
}

// --- order status ---
reset();
{
  const order = { purchase_id: "p1", venue_name: "Corner Shop", status: "production", delivery_eta: { $date: Date.UTC(2026, 11, 16, 18, 0) }, is_active: true };
  setFetchImpl(async (input, init) => {
    const url = String(input);
    if (url.includes("/order_history/purchase/")) return json(order);
    if (url.includes("/order_history/")) return json({ orders: [order, { ...order, purchase_id: "old", is_active: false, status: "delivered" }] });
    if (url.includes("/order-tracking/")) return json({ header: { title: "Preparing your order" } });
    return stub(input, init);
  });
  r = await call("get_order_status", { order_id: "p1" });
  assert(!r.isError, r.text);
  assert.equal(r.json.status, "production");
  assert.equal(r.json.courierStage, "being prepared");
  assert.equal(r.json.venue, "Corner Shop");
  assert.equal(r.json.eta, "2026-12-16T18:00:00.000Z");
  assert.equal(r.json.tracking, "Preparing your order");
  r = await call("get_active_orders", {});
  assert(!r.isError, r.text);
  assert.equal(r.json.count, 1);
  assert.equal(r.json.orders[0].orderId, "p1");
  assert.equal(purchases().length, 2, "status tools never place anything");
}

await client.close();
console.log("place-order.test.mjs: refused tokens send no order, a valid token sends exactly one, no card fields in any schema");
