// The purchase payload against recorded catalog responses (no network, no
// order). Fixtures in test/fixtures/purchase are real
// consumer-assortment/assortment/items answers: Wolt Market Ramat HaSharon
// (retail, a "partial" catalog whose root lists no items) and a Tel Aviv
// restaurant with option groups. Expected items are written out field by
// field from wolt.com's web checkout (docs/architecture.md "Purchase payload").
//
//  - retail and restaurant items come out in the web client's shape;
//  - a retail item's category_id is resolved from Wolt's categories, never
//    the item id; a missing category, or an item Wolt no longer returns,
//    means prepare_order refuses and issues no token;
//  - prepare_order validates the exact purchase place_order sends;
//  - a 424 from the purchase endpoint is reported and never retried.
import assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures", "purchase");
const fixture = (f) => { const { _recorded, ...r } = JSON.parse(readFileSync(join(FIX, f), "utf8")); return r; };
const RETAIL = fixture("retail-wolt-market-rh.items.json");
const BRITA = fixture("retail-wolt-market-rh.brita.items.json");
const RESTAURANT = fixture("restaurant-meatbar.items.json");

const dir = mkdtempSync(join(tmpdir(), "wolt-purchase-"));
process.env.WOLT_STATE_DIR = dir;
process.env.WOLT_LAT = "32.1456";
process.env.WOLT_LON = "34.8394";
delete process.env.WOLT_BEARER_TOKEN;
delete process.env.WOLT_REFRESH_TOKEN;
const exp = Math.floor(Date.now() / 1000) + 3600;
const fakeJwt = ["e30", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "sig"].join(".");
writeFileSync(join(dir, "tokens.json"), JSON.stringify({ accessToken: fakeJwt, refreshToken: "fake-refresh" }));

const { buildOrderLines, categoriesByItem, CartLineError } = await import("../lib/purchase-items.js");

// --- retail: Wolt Market RH ---
const SODA = "33b036ebd9172e48a2559798";
const SODA_CATEGORY = "33f82bf1a20c2ccb4c95aa00";
const MARKET = "64859342a17afaa9ce0e8b50";
{
  const [line] = buildOrderLines({
    basketItems: [{ id: SODA, name: "SodaStream Terra White", count: 2, price: 29900, options: [], substitution_settings: { is_allowed: true } }],
    assortment: RETAIL, venueId: MARKET
  });
  // vat_category_code, deposit, original_price and lowest_price are null in the
  // catalog, so the web client leaves them out; no substitution_settings since
  // the venue's substitutions_enabled is null.
  assert.deepStrictEqual(line.purchaseItem, {
    id: SODA,
    configIndex: 0,
    count: 2,
    name: [{ value: "SodaStream Terra White", lang: "en" }],
    exclude_from_credits: false,
    exclude_from_discounts_min_basket: false,
    from_recommendation: false,
    alcohol_percentage: 0,
    product_hierarchy_tags: [],
    vat_percentage: 18,
    vat_percentage_decimal: "18.0",
    baseprice: 29900,
    end_amount: 59800,
    restrictions: [],
    options: [],
    checksum: "55e39f127e6fffc7888e9e4eec9a849d"
  });
  assert.deepStrictEqual(line.previewItem, {
    id: SODA, venue_id: MARKET, count: 2, base_price: 29900, end_amount: 59800, is_weighted_item: false,
    category_id: SODA_CATEGORY, category_ids: [SODA_CATEGORY],
    alcohol_permille: 0, exclude_from_credits: false, exclude_from_discounts: false, exclude_from_discounts_min_basket: false,
    restrictions: [], age_limit: null, options: []
  });
  assert.notEqual(line.previewItem.category_id, SODA, "category_id is a real category, not the item id");
}

// The Brita pitcher of the failed first order: Wolt names its three
// categories but returns no item, so it can't be bought; never a fallback.
assert.deepStrictEqual(categoriesByItem(BRITA).get("65299594f2b9976330cf6b75"),
  ["33f82bf1a20c2ccb4c95aa00", "34de2de5a7dfdadcc27a058c", "1d4f80aae955859f7fc31697"]);
assert.throws(() => buildOrderLines({ basketItems: [{ id: "65299594f2b9976330cf6b75", name: "Brita Style Essential Pitcher | White", count: 1, price: 15990 }], assortment: BRITA, venueId: MARKET }),
  (e) => e instanceof CartLineError && /no longer sold/.test(e.message));
// Same item, no category in Wolt's answer: refused, never the item id.
assert.throws(() => buildOrderLines({ basketItems: [{ id: SODA, count: 1 }], assortment: { ...RETAIL, categories: [] }, venueId: MARKET }),
  (e) => e instanceof CartLineError && /category_id unresolved/.test(e.message));
// No checksum, or disabled: refused.
assert.throws(() => buildOrderLines({ basketItems: [{ id: SODA, count: 1 }], assortment: { ...RETAIL, items: [{ ...RETAIL.items[0], checksum: null }] }, venueId: MARKET }), /checksum/);
assert.throws(() => buildOrderLines({ basketItems: [{ id: SODA, count: 1 }], assortment: { ...RETAIL, items: [{ ...RETAIL.items[0], disabled_info: { disable_text: "Sold out" } }] }, venueId: MARKET }), /Sold out/);

// Weighted retail item (sold by weight): count 1, the web client's full
// weighted_item_info, priced per kg and rounded.
{
  const kg = { ...RETAIL.items[0], sell_by_weight_config: { input_type: "grams", price_per_kg: 4990, grams_per_step: 100 } };
  const [line] = buildOrderLines({
    basketItems: [{ id: SODA, count: 1, weighted_item_info: { count: 1, purchased_weight_in_grams: 500, weighted_item_input_type: "grams" } }],
    assortment: { ...RETAIL, items: [kg] }, venueId: MARKET, substitutionsEnabled: true
  });
  assert.equal(line.purchaseItem.count, 1);
  assert.deepStrictEqual(line.purchaseItem.weighted_item_info, { count: 1, purchased_weight_in_grams: 500, price_per_kg: 4990, weighted_item_input_type: "grams", grams_per_step: 100 });
  assert.equal(line.purchaseItem.baseprice, 4990);
  assert.equal(line.purchaseItem.end_amount, 2495);
  assert.deepStrictEqual(line.purchaseItem.substitution_settings, { is_allowed: false }, "weight-priced items are never substituted");
  assert.deepStrictEqual(line.previewItem.weighted, line.purchaseItem.weighted_item_info);
  assert.equal(line.previewItem.is_weighted_item, true);
}

// --- restaurant: options as the web client sends them ---
const BURGER = "19305e3a2bdb00297182696a";
const MEATBAR = "6466261649e7ea7fa00ff0e7";
// Basket groups are the item's bindings; their values come from the
// venue-wide option definitions the binding points at.
const optionValue = (defId, pick) => RESTAURANT.options.find((o) => o.id === defId).values.find(pick);
const packValue = optionValue("9729854d1b04431e8bcf7ded", (v) => v.name === "With a pack of sauces");
const glutenFree = optionValue("092fccfc17903d7eeb5a6ed3", (v) => v.price === 400);
const spicy = optionValue("2d01f425ceda65d071a0f05c", (v) => v.price === 200);
const burgerLine = {
  id: BURGER, name: "Vegan and fries 🌱", count: 2, price: 7200, substitution_settings: { is_allowed: false },
  options: [
    { id: "b4015d11bac23dbf6018fd9d", values: [{ id: packValue.id, count: 1, price: 0 }] },
    { id: "11042f81dea83d21ceea71dc", values: [{ id: glutenFree.id, count: 1, price: 400 }] },
    { id: "d613d51fcd70fb1fcfa4f4e2", values: [{ id: spicy.id, count: 2, price: 200 }] }
  ]
};
{
  const [line] = buildOrderLines({ basketItems: [burgerLine], assortment: RESTAURANT, venueId: MEATBAR, substitutionsEnabled: false });
  // (7200 + 400 gluten free + 2 x 200 sauce) x 2
  assert.equal(line.purchaseItem.end_amount, 16000);
  assert.deepStrictEqual(line.purchaseItem, {
    id: BURGER,
    configIndex: 0,
    count: 2,
    name: [{ value: "Vegan and fries 🌱", lang: "en" }],
    exclude_from_credits: false,
    exclude_from_discounts_min_basket: false,
    from_recommendation: false,
    alcohol_percentage: 0,
    product_hierarchy_tags: [],
    vat_category_code: "ISR-1",
    vat_percentage: 18,
    vat_percentage_decimal: "18.0",
    baseprice: 7200,
    end_amount: 16000,
    restrictions: [],
    options: [
      { type: "Choice", id: "b4015d11bac23dbf6018fd9d", name: [{ value: "Pack of sauces", lang: "en" }], values: [{ count: 1, name: [{ value: "With a pack of sauces", lang: "en" }], price: 0, id: packValue.id }] },
      { type: "Multichoice", id: "11042f81dea83d21ceea71dc", name: [{ value: "Additional changes", lang: "en" }], values: [{ count: 1, name: [{ value: glutenFree.name, lang: "en" }], price: 400, id: glutenFree.id }] },
      { type: "Multichoice", id: "d613d51fcd70fb1fcfa4f4e2", name: [{ value: "Sauces plus charge", lang: "en" }], values: [{ count: 2, name: [{ value: spicy.name, lang: "en" }], price: 200, id: spicy.id }] }
    ],
    checksum: "ead68ce6a681884829534cf4636b1543"
  });
  assert.equal(line.previewItem.category_id, "a4bcb3bef1e18fac55d4052a");
  assert.deepStrictEqual(line.previewItem.options.map((o) => [o.id, o.values.map((v) => [v.count, v.price])]),
    [["b4015d11bac23dbf6018fd9d", [[1, 0]]], ["11042f81dea83d21ceea71dc", [[1, 400]]], ["d613d51fcd70fb1fcfa4f4e2", [[2, 200]]]]);
  // A free selection drops the most expensive unit of its group.
  const free = { ...RESTAURANT, items: [{ ...RESTAURANT.items[0], options: RESTAURANT.items[0].options.map((b) => b.id === "d613d51fcd70fb1fcfa4f4e2" ? { ...b, multi_choice_config: { ...b.multi_choice_config, free_selections: 1 } } : b) }] };
  assert.equal(buildOrderLines({ basketItems: [burgerLine], assortment: free, venueId: MEATBAR })[0].purchaseItem.end_amount, 15600);
  // An option value the catalog no longer has: refused.
  const gone = { ...burgerLine, options: [{ id: "b4015d11bac23dbf6018fd9d", values: [{ id: "f".repeat(24), count: 1 }] }] };
  assert.throws(() => buildOrderLines({ basketItems: [gone], assortment: RESTAURANT, venueId: MEATBAR }), /changed in Wolt's catalog/);
}

// --- prepare_order / place_order through the MCP server, Wolt stubbed ---
const PURCHASE = "https://restaurant-api.wolt.com/v2/purchases";
let state;
const requests = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stub = async (input, init = {}) => {
  const url = String(input);
  const method = (init.method || "GET").toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  requests.push({ method, url, body });
  if (url.includes("/v3/user/me/payment_methods")) return json({ results: { cards: [{ id: { $uuid: "card-uuid-1" }, type: "card", is_default: true, valid_for_payments: true, method_code: "visa", method_title: "Visa •••• 4242" }] } });
  if (url.includes("/v2/delivery/info")) return json({ results: [{ id: "d".repeat(24), alias: "Home", location: { address: "Sokolov 1", city: "Ramat HaSharon", user_coordinates: { type: "Point", coordinates: [34.8394, 32.1456] } } }] });
  if (url.includes("/pages/baskets")) return json({ baskets: [{ id: "basket-1", currency: "ILS", venue: { id: state.venueId, country: "ISR", name: state.venueName }, items: state.basket }] });
  if (url.includes("/static")) return json({ venue: { id: state.venueId, currency: "ILS", country: "ISR", substitutions_enabled: null } });
  if (url.includes(`/slug/${state.slug}/assortment/items`)) return json(state.catalog);
  if (url.includes("/pages/checkout")) {
    const items = body.purchase_plan.menu_items;
    const subtotal = items.reduce((s, m) => s + m.end_amount, 0);
    return json({
      id: "checkout-1", payable_amount: subtotal + 1500,
      purchase_validation: { end_amount: subtotal + 1500, delivery_price: 1500, discounts: [], offers: [], surcharges: [] },
      purchasing_disabled: null, toasts: [],
      telemetry: { delivery_price: 1500, service_fee: 0 },
      delivery_configs: [{ schedule: "standard", estimate: { min: 30, max: 40 } }]
    });
  }
  if (url === PURCHASE) return state.purchase();
  return json({});
};
const { setFetchImpl } = await import("../lib/http.js");
setFetchImpl(stub);
globalThis.fetch = stub;
const { checkPurchaseBody } = await import("../lib/order.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../server.mjs");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await createServer({ serverMode: true }).connect(serverT);
const client = new Client({ name: "purchase-payload-test", version: "1" }, { capabilities: {} });
await client.connect(clientT);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content?.[0]?.text ?? "";
  let parsed = null;
  try { parsed = JSON.parse(t); } catch (e) {}
  return { isError: !!r.isError, text: t, json: parsed };
};
const purchases = () => requests.filter((r) => r.url === PURCHASE);
const placed = () => json({ results: { id: { $oid: "e".repeat(24) }, status: "received" } }, 201);
const market = (over = {}) => ({
  venueId: MARKET, venueName: "Wolt Market Ramat HaSharon", slug: "wolt-market-ramat-hasharon",
  basket: [{ id: SODA, name: "SodaStream Terra White", count: 1, price: 29900, options: [], substitution_settings: { is_allowed: true } }],
  catalog: RETAIL, purchase: placed, ...over
});

// Retail basket: quoted with no warnings, the preview carries the real
// category, and the purchase sent is exactly the one prepare_order checked.
state = market();
let r = await call("prepare_order", { venue_id: MARKET, venue_slug: state.slug });
assert(!r.isError, r.text);
assert.equal(r.json.warnings, undefined, "a Wolt Market basket quotes without warnings");
assert.equal(r.json.total, 29900 + 1500);
const preview = requests.filter((q) => q.url.includes("/pages/checkout")).at(-1).body.purchase_plan;
assert.equal(preview.menu_items[0].category_id, SODA_CATEGORY);
assert.equal(purchases().length, 0, "prepare_order places nothing");
r = await call("place_order", { confirm_token: r.json.confirmToken });
assert(!r.isError, r.text);
assert.equal(purchases().length, 1);
const sent = purchases()[0].body;
assert.equal(sent.menu_items_source, "consumer-assortment");
assert.equal(sent.checkout_id, "checkout-1");
assert.equal(sent.end_amount, 31400);
assert.equal(sent.items[0].checksum, "55e39f127e6fffc7888e9e4eec9a849d");
assert.deepStrictEqual(sent.items[0].name, [{ value: "SodaStream Terra White", lang: "en" }]);
assert(!("category" in sent.items[0]) && !("category_id" in sent.items[0]), "purchase items carry no category, as in the web client");
assert(typeof sent.client_nonce === "string" && typeof sent.signature_datetime.$date === "number");
assert.deepStrictEqual(checkPurchaseBody(sent, { basket: { items: [{ id: SODA, count: 1, base_price: 29900, end_amount: 29900 }] }, raw: { purchase_validation: { end_amount: 31400 } } }), []);

// Restaurant basket with options goes through the same path.
state = { ...market(), venueId: MEATBAR, venueName: "Meatbar", slug: "meatbar-burger-ibn-gvirol", basket: [burgerLine], catalog: RESTAURANT };
r = await call("prepare_order", { venue_id: MEATBAR, venue_slug: state.slug });
assert(!r.isError, r.text);
assert.equal(r.json.items[0].lineTotal, 16000);
r = await call("place_order", { confirm_token: r.json.confirmToken });
assert(!r.isError, r.text);
assert.equal(purchases().at(-1).body.items[0].options.length, 3);

// The Brita pitcher: Wolt no longer returns it, so no token and no order.
const before = purchases().length;
state = market({ basket: [{ id: "65299594f2b9976330cf6b75", name: "Brita Style Essential Pitcher | White", count: 1, price: 15990, options: [] }], catalog: BRITA });
r = await call("prepare_order", { venue_id: MARKET, venue_slug: state.slug });
assert(r.isError, "an item Wolt doesn't return must fail prepare_order");
assert.match(r.text, /no longer sold/);
assert(!/confirmToken/.test(r.text), "no token for a basket that can't be bought");

// Category missing from Wolt's answer: no token, never the item id.
state = market({ catalog: { ...RETAIL, categories: [] } });
r = await call("prepare_order", { venue_id: MARKET, venue_slug: state.slug });
assert(r.isError);
assert.match(r.text, /category_id unresolved/);
assert(!/confirmToken/.test(r.text));
assert(!requests.some((q) => q.url.includes("/pages/checkout") && q.body.purchase_plan.menu_items.some((m) => m.category_id === m.id)), "no preview ever used an item id as category_id");

// 424 from the purchase endpoint: a clear message, exactly one request, and
// the token is spent rather than retried.
state = market({ purchase: () => json({ error_code: 424, msg: "Some items or prices have changed, reloading menu" }, 400) });
r = await call("prepare_order", { venue_id: MARKET, venue_slug: state.slug });
assert(!r.isError, r.text);
const token = r.json.confirmToken;
r = await call("place_order", { confirm_token: token });
assert(r.isError);
assert.match(r.text, /prices\/items changed/);
assert.match(r.text, /run prepare_order again/i);
assert.match(r.text, /nothing was (placed|ordered)/i);
assert.equal(purchases().length, before + 1, "a 424 is sent once and never retried");
r = await call("place_order", { confirm_token: token });
assert(r.isError && /already used/.test(r.text));
assert.equal(purchases().length, before + 1);

await client.close();
console.log("purchase-payload.test.mjs: retail and restaurant items in the web client's shape, categories resolved or refused, 424 handled");
