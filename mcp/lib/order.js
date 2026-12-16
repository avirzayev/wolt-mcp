// Paying for a basket with the payment method already saved on the account,
// behind a confirm-token handshake, plus order status.
//
//   prepare_order  reads the basket, prices it with the saved payment method and
//                  saved address, and returns the exact quote and a confirm token.
//                  It places nothing.
//                  It also builds the exact purchase body place_order will send
//                  (items as wolt.com's web client builds them, see
//                  lib/purchase-items.js) and checks it against the web
//                  client's purchase type and the checkout preview Wolt priced
//                  from the same items; a basket that fails gets no token.
//   place_order    takes only that token. The token is random, single use, lives
//                  10 minutes, and is bound to a hash of the quote and of the
//                  purchase items. Before the one purchase request goes out,
//                  both are rebuilt from scratch; if anything changed (basket,
//                  catalog items, total, address, payment method, tip, time),
//                  no request is sent. A 424 from Wolt ("items or prices
//                  changed") is reported as such and never retried.
//
// Nothing here takes, types or stores card details: the purchase names the
// saved method by its id, and the quote shows only its label and last 4 digits.
//
// Endpoints (read off wolt.com's web client bundles):
//   POST restaurant-api.wolt.com/v2/purchases               place the order
//   GET  restaurant-api.wolt.com/v3/user/me/payment_methods saved methods
//   GET  restaurant-api.wolt.com/v2/delivery/info           saved addresses
//   GET  restaurant-api.wolt.com/v2/order_details/purchase_tracking/{purchaseId}
//        live order: status, delivery_eta, drivers (what the web client's
//        order-tracking page polls; its payment_amount is the whole group's)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { woltFetch } from "./http.js";
import { checkoutPreview } from "./checkout.js";
import { CartLineError, MENU_ITEMS_SOURCE } from "./purchase-items.js";
import { getOrder, getOrderHistory } from "./account.js";
import { mapPool } from "./plan.js";

// The only order-placing URL in the server. test/no-order.test.mjs allows it
// in this file and nowhere else.
const PURCHASE_URL = "https://restaurant-api.wolt.com/v2/purchases";
const PAYMENT_METHODS_URL = "https://restaurant-api.wolt.com/v3/user/me/payment_methods";
const DELIVERY_INFO_URL = "https://restaurant-api.wolt.com/v2/delivery/info";
const PURCHASE_TRACKING_URL = "https://restaurant-api.wolt.com/v2/order_details/purchase_tracking/";

export const TOKEN_TTL_MS = 10 * 60 * 1000;
// How far the saved location may sit from a saved address and still count as it.
const ADDRESS_MATCH_M = 150;

let now = () => Date.now();
// Tests move the clock to expire tokens without waiting ten minutes.
export function setClock(fn) { now = fn || (() => Date.now()); }

// token -> { hash, fingerprint, expiresAt, used, args, nonce }. In memory on
// purpose: a restart voids every outstanding quote, and tokens never touch disk.
const tokens = new Map();
export function clearTokens() { tokens.clear(); }

// A refusal: nothing was sent to Wolt's purchase endpoint.
export class OrderRefused extends Error {}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function formatMinor(amount, currency) {
  if (typeof amount !== "number") return null;
  const digits = currency === "JPY" || currency === "ISK" ? 0 : 2;
  return `${(amount / 10 ** digits).toFixed(digits)} ${currency}`;
}

function metersBetween(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// The payment method to charge: the account's default saved card that Wolt says
// is valid for payments. Only id/type (to name it in the purchase), label and
// last 4 ever leave this function.
export async function savedPaymentMethod() {
  const r = await woltFetch(PAYMENT_METHODS_URL);
  if (!r.ok) throw new Error(`payment methods failed: HTTP ${r.status}`);
  const cards = (r.json?.results?.cards || []).filter((c) => c && c.valid_for_payments !== false);
  const pick = cards.find((c) => c.is_default) || (cards.length === 1 ? cards[0] : null);
  if (!pick) {
    throw new OrderRefused(cards.length
      ? "Several saved payment methods and none is the default. Ask the user to pick a default payment method on wolt.com, then call prepare_order again."
      : "No saved payment method on this Wolt account. The user has to add one on wolt.com themselves; this server never adds or types card details.");
  }
  const id = pick.id?.$uuid ?? pick.id;
  if (!id) throw new Error("saved payment method has no id");
  const title = String(pick.method_title || "");
  return {
    id: String(id),
    type: pick.type || "card",
    label: pick.nickname || pick.method_code || pick.type || "card",
    last4: title.match(/(\d{4})\D*$/)?.[1] ?? null
  };
}

// The saved Wolt address the current delivery location points at. Orders only
// go to a saved address, never to raw coordinates.
export async function savedAddressFor(lat, lon) {
  const r = await woltFetch(DELIVERY_INFO_URL);
  if (!r.ok) throw new Error(`address fetch failed: HTTP ${r.status}`);
  let best = null;
  for (const row of r.json?.results || r.json?.addresses || []) {
    const c = row.location?.user_coordinates?.coordinates || row.location?.google_place_coordinates?.coordinates;
    const id = row.id?.$oid ?? row.id ?? row.address_id;
    if (!c || !id) continue;
    const d = metersBetween({ lat, lon }, { lat: c[1], lon: c[0] });
    if (d <= ADDRESS_MATCH_M && (!best || d < best.d)) {
      best = { d, id: String(id), label: [row.alias, [row.location?.address, row.location?.city].filter(Boolean).join(", ")].filter(Boolean).join(" — ") || null };
    }
  }
  if (!best) throw new OrderRefused("The delivery location isn't one of the user's saved Wolt addresses. Call use_saved_address to pick one, then prepare_order again.");
  return { id: best.id, label: best.label };
}

function parseDeliveryTime(deliveryTime) {
  if (deliveryTime == null || deliveryTime === "") return null;
  const ms = Date.parse(deliveryTime);
  if (!Number.isFinite(ms)) throw new OrderRefused(`delivery_time "${deliveryTime}" is not an ISO date-time`);
  if (ms <= now()) throw new OrderRefused("delivery_time is in the past");
  return ms;
}

function etaOf(raw, preorderMs) {
  if (preorderMs != null) return { scheduledFor: new Date(preorderMs).toISOString() };
  const cfgs = Array.isArray(raw?.delivery_configs) ? raw.delivery_configs : [];
  const cfg = cfgs.find((c) => c?.schedule === "standard") || cfgs[0];
  const e = cfg?.estimate;
  if (e && typeof e.min === "number" && typeof e.max === "number") return { minMinutes: e.min, maxMinutes: e.max, text: `${e.min}-${e.max} min` };
  return null;
}

function serviceFeeOf(preview) {
  const t = preview.raw?.telemetry?.service_fee;
  if (typeof t === "number") return t;
  return preview.rows.find((r) => /service/i.test(r.label || ""))?.amount ?? null;
}

// Everything the user is agreeing to, read fresh from Wolt. Called by
// prepare_order to make the quote and again by place_order to check nothing
// moved underneath it.
async function snapshot({ venueId, venueSlug, lat, lon, tip, preorderMs }) {
  const payment = await savedPaymentMethod();
  const address = await savedAddressFor(lat, lon);
  let preview;
  try {
    preview = await checkoutPreview({
      venueId, venueSlug, lat, lon, tip,
      paymentMethods: [{ id: payment.id, type: payment.type }],
      deliveryInfoId: address.id,
      preorderTime: preorderMs
    });
  } catch (e) {
    if (e instanceof CartLineError) throw new OrderRefused(`This basket can't be ordered as it stands: ${e.message}. Fix the basket, then call prepare_order again.`);
    throw e;
  }
  const raw = preview.raw || {};
  if (raw.purchasing_disabled) throw new OrderRefused(`Wolt says this basket can't be bought right now: ${JSON.stringify(raw.purchasing_disabled).slice(0, 200)}`);
  if (typeof preview.payableAmount !== "number" || typeof raw.purchase_validation?.end_amount !== "number") {
    throw new Error("checkout preview returned no payable total — nothing can be quoted");
  }
  const { basket, currency } = preview;
  const items = basket.items.map((it) => ({
    id: it.id, name: it.name, count: it.count, unitPrice: it.base_price, lineTotal: it.end_amount,
    options: it.options
  }));
  const fingerprint = {
    venueId: basket.venueId,
    basketId: basket.id,
    items: items.map((it) => [it.id, it.count, it.unitPrice, it.lineTotal, it.options]),
    subtotal: items.reduce((s, it) => s + it.lineTotal, 0),
    deliveryFee: raw.purchase_validation.delivery_price ?? raw.telemetry?.delivery_price ?? null,
    serviceFee: serviceFeeOf(preview),
    tip,
    total: preview.payableAmount,
    currency,
    addressId: address.id,
    paymentId: payment.id,
    preorderMs,
    purchaseItems: sha256(JSON.stringify(basket.purchaseItems))
  };
  const fmt = (a) => formatMinor(a, currency);
  const quote = {
    venue: { id: basket.venueId, name: basket.venueName },
    items: items.map(({ options, ...it }) => ({ ...it, lineTotalFormatted: fmt(it.lineTotal), ...(options.length ? { options } : {}) })),
    subtotal: fingerprint.subtotal, deliveryFee: fingerprint.deliveryFee, serviceFee: fingerprint.serviceFee,
    tip, total: fingerprint.total, currency,
    formatted: {
      subtotal: fmt(fingerprint.subtotal), deliveryFee: fmt(fingerprint.deliveryFee), serviceFee: fmt(fingerprint.serviceFee),
      tip: fmt(tip), total: fmt(fingerprint.total)
    },
    deliveryAddress: address.label,
    paymentMethod: { label: payment.label, last4: payment.last4 },
    eta: etaOf(raw, preorderMs),
    ...(preview.warnings.length ? { warnings: preview.warnings } : {})
  };
  const snap = { fingerprint, hash: sha256(JSON.stringify(fingerprint)), quote, preview, payment, address };
  // The purchase body, minus the per-attempt nonce and timestamp, checked now so
  // a basket Wolt would refuse gets no token.
  snap.draft = purchaseDraft(snap);
  const problems = checkPurchaseBody(snap.draft, preview);
  if (problems.length) throw new OrderRefused(`The purchase this basket would send fails validation, so no token was issued: ${problems.join("; ")}.`);
  return snap;
}

export async function prepareOrder({ venueId = null, venueSlug = null, lat, lon, tip = 0, deliveryTime = null }) {
  if (!Number.isInteger(tip) || tip < 0) throw new OrderRefused("tip must be a whole, non-negative number of minor units");
  const preorderMs = parseDeliveryTime(deliveryTime);
  const snap = await snapshot({ venueId, venueSlug, lat, lon, tip, preorderMs });
  for (const [t, rec] of tokens) if (now() > rec.expiresAt) tokens.delete(t);
  const token = randomBytes(32).toString("base64url");
  const expiresAt = now() + TOKEN_TTL_MS;
  tokens.set(token, {
    hash: snap.hash, fingerprint: snap.fingerprint, expiresAt, used: false,
    // venueId pinned to the basket the quote priced, so a later basket at
    // another venue can't stand in for it
    args: { venueId: snap.fingerprint.venueId, venueSlug, lat, lon, tip, preorderMs },
    // Wolt's idempotency key for a purchase attempt (the web client keeps one
    // per venue the same way); a duplicate submit with it is not a new order.
    nonce: randomUUID()
  });
  return {
    ...snap.quote,
    confirmToken: token,
    confirmTokenExpiresAt: new Date(expiresAt).toISOString(),
    nothingPlaced: true,
    next: "Show the user this exact quote (items, total, address, payment method, ETA) and ask them to confirm. Only after they explicitly confirm THIS quote, call place_order with confirmToken. The token works once and expires in 10 minutes."
  };
}

function changedFields(a, b) {
  const names = { venueId: "venue", basketId: "basket", items: "basket items", purchaseItems: "catalog items (checksum, VAT or category)", subtotal: "subtotal", deliveryFee: "delivery fee", serviceFee: "service fee", tip: "tip", total: "total", currency: "currency", addressId: "delivery address", paymentId: "payment method", preorderMs: "delivery time" };
  return Object.keys(names).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => names[k]);
}

// The purchase body the web client sends (its purchase builder, field for
// field, for a card payment to a saved address), except client_nonce and
// signature_datetime, which belong to the attempt and are added at send time.
// Optional fields the web client leaves undefined are left out here too.
function purchaseDraft(snap) {
  const { preview, payment, address, fingerprint } = snap;
  const raw = preview.raw;
  const pv = raw.purchase_validation;
  const eta = etaOf(raw, null);
  const opt = (v) => (v == null ? undefined : v);
  return JSON.parse(JSON.stringify({
    language: "en",
    currency: fingerprint.currency,
    client_pre_estimate: eta?.minMinutes != null ? `${eta.minMinutes}-${eta.maxMinutes}` : "",
    consumer_comment: "",
    corporate_order_comment: "",
    delivery_method: "homedelivery",
    end_amount_rounding: opt(pv.end_amount_rounding),
    items: preview.basket.purchaseItems,
    type: "purchase",
    signature: "N/A",
    pricing_model_version: 2023,
    payment_method_type: payment.type,
    payment_method_id: payment.id,
    end_amount: pv.end_amount,
    tip_amount: fingerprint.tip ? Math.round(fingerprint.tip) : null,
    no_credits_or_tokens: true,
    device_channel: "browser",
    to_type: "venue",
    venue_id: fingerprint.venueId,
    browser_info: BROWSER_INFO,
    bag_fee: opt(pv.bag_fee),
    credits_amount: opt(pv.credits_amount),
    ...(fingerprint.preorderMs != null ? { preorder: true, preorder_time: { $date: fingerprint.preorderMs } } : {}),
    delivery_info: { id: { $oid: address.id }, use_last_100m_address_picker: true },
    delivery_price: opt(pv.delivery_price),
    discounts: pv.discounts || [],
    offers: pv.offers || [],
    surcharges: pv.surcharges || [],
    use_token: pv.use_token ?? false,
    menu_items_source: MENU_ITEMS_SOURCE,
    checkout_id: opt(raw.id)
  }));
}

// What a browser reports for 3-D Secure; this server has no screen, so a
// fixed, ordinary desktop profile.
const BROWSER_INFO = { color_depth: 24, java_enabled: false, language: "en-US", screen_height: 1080, screen_width: 1920, time_zone_offset: 0 };

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isStr = (v) => typeof v === "string";
const isObjectId = (v) => isStr(v) && /^[a-f0-9]{24}$/.test(v);
const isLocalized = (v) => Array.isArray(v) && v.length > 0 && v.every((n) => n && isStr(n.lang) && isStr(n.value));

// The purchase body against the web client's own purchase type (the fields it
// requires, with their types) and against the checkout preview Wolt priced:
// the same items with the same counts and line totals, and the payable total
// it returned. Returns the problems found; none means it passes.
export function checkPurchaseBody(body, preview) {
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); };
  need(isStr(body.currency) && body.currency.length === 3, "currency");
  need(isObjectId(body.venue_id), "venue_id");
  need(body.type === "purchase" && body.signature === "N/A" && body.to_type === "venue", "type/signature/to_type");
  need(body.menu_items_source === MENU_ITEMS_SOURCE, "menu_items_source");
  need(isNum(body.pricing_model_version) && isStr(body.client_pre_estimate) && isStr(body.language), "pricing_model_version/client_pre_estimate/language");
  need(isStr(body.payment_method_id) && body.payment_method_id !== "" && isStr(body.payment_method_type), "payment method");
  need(isNum(body.end_amount) && body.end_amount > 0, "end_amount");
  need(body.tip_amount === null || isNum(body.tip_amount), "tip_amount");
  need(isObjectId(body.delivery_info?.id?.$oid), "delivery_info (saved address)");
  need(isStr(body.checkout_id) && body.checkout_id !== "", "checkout_id from the checkout preview");
  for (const k of ["discounts", "offers", "surcharges"]) need(Array.isArray(body[k]) && body[k].every(isStr), k);
  const bi = body.browser_info;
  need(!!bi && ["color_depth", "screen_height", "screen_width", "time_zone_offset"].every((k) => isNum(bi[k])) && typeof bi.java_enabled === "boolean" && isStr(bi.language), "browser_info");

  const items = Array.isArray(body.items) ? body.items : [];
  need(items.length > 0, "items");
  items.forEach((it, i) => {
    const at = `item ${i + 1} (${it?.id})`;
    need(isObjectId(it.id), `${at}: id`);
    need(isLocalized(it.name), `${at}: name`);
    need(isStr(it.checksum) && it.checksum !== "", `${at}: catalog checksum`);
    need(isNum(it.baseprice) && isNum(it.end_amount) && isNum(it.alcohol_percentage), `${at}: prices`);
    need(typeof it.from_recommendation === "boolean" && Array.isArray(it.options), `${at}: from_recommendation/options`);
    need(!("category" in it) && !("exclude_from_discounts" in it), `${at}: carries fields the web client strips`);
    if (it.weighted_item_info) {
      const w = it.weighted_item_info;
      need(it.count === 1 && ["count", "grams_per_step", "price_per_kg", "purchased_weight_in_grams"].every((k) => isNum(w[k]))
        && ["grams", "number_of_items"].includes(w.weighted_item_input_type), `${at}: weighted_item_info`);
    } else need(Number.isInteger(it.count) && it.count > 0, `${at}: count`);
    for (const o of it.options || []) {
      need(isStr(o.id) && ["Bool", "Choice", "Multichoice"].includes(o.type) && isLocalized(o.name) && Array.isArray(o.values), `${at}: option ${o.id}`);
      for (const v of o.values || []) need(isStr(v.id) && isNum(v.count) && isNum(v.price) && isLocalized(v.name), `${at}: option value ${v.id}`);
    }
  });

  // The same items the checkout preview priced, line for line.
  const priced = preview.basket.items;
  need(priced.length === items.length && priced.every((m, i) => {
    const it = items[i];
    return !!it && m.id === it.id && m.end_amount === it.end_amount && m.base_price === it.baseprice
      && (it.weighted_item_info ? m.is_weighted_item : m.count === it.count);
  }), "items differ from what the checkout preview priced");
  need(preview.raw?.purchase_validation?.end_amount === body.end_amount, "end_amount differs from the checkout preview");
  return problems;
}

// Wolt's error code for "some items or prices have changed, reloading menu".
const ITEMS_CHANGED = 424;

// SPENDS REAL MONEY. Sends at most one purchase request, and only for a live,
// unused token whose quote still matches Wolt's current numbers.
export async function placeOrder(confirmToken) {
  if (typeof confirmToken !== "string" || !confirmToken.trim()) {
    throw new OrderRefused("No confirm_token. Call prepare_order, show the user the quote, and pass its confirmToken once they confirm.");
  }
  const rec = tokens.get(confirmToken.trim());
  if (!rec) throw new OrderRefused("Unknown confirm_token (mistyped, tampered with, or from before a server restart). Call prepare_order again and re-confirm with the user.");
  if (rec.used) throw new OrderRefused("This confirm_token was already used. Each quote can be placed once; call prepare_order for a new one.");
  if (now() > rec.expiresAt) {
    tokens.delete(confirmToken.trim());
    throw new OrderRefused("This confirm_token expired (they last 10 minutes). Call prepare_order again and re-confirm the new quote with the user.");
  }
  // Burn it before any request: a failure below needs a fresh quote and a
  // fresh confirmation, never an automatic second attempt.
  rec.used = true;

  const snap = await snapshot(rec.args);
  if (snap.hash !== rec.hash) {
    const changed = changedFields(rec.fingerprint, snap.fingerprint);
    throw new OrderRefused(`Nothing was ordered: the quote changed since prepare_order (${changed.join(", ") || "details"}). Call prepare_order again and confirm the new quote with the user.`);
  }

  const body = { client_nonce: rec.nonce, signature_datetime: { $date: now() }, ...snap.draft };
  const r = await woltFetch(PURCHASE_URL, { method: "POST", body, retry: false });
  if (!r.ok && (r.status === ITEMS_CHANGED || r.json?.error_code === ITEMS_CHANGED)) {
    throw new OrderRefused("Wolt refused the order: prices/items changed (error 424), so nothing was ordered. Run prepare_order again and confirm the new quote with the user; this token is spent and is never retried.");
  }
  if (!r.ok) {
    const msg = r.json?.msg || r.json?.title || r.text.slice(0, 200);
    throw new Error(`Wolt refused the order: HTTP ${r.status}${r.json?.error_code ? ` (error ${r.json.error_code})` : ""} ${msg}. Don't retry blindly — check get_active_orders first, then prepare_order again if nothing was placed.`);
  }
  const res = r.json?.results ?? r.json ?? {};
  const orderId = res.id?.$oid ?? res.id ?? res.purchase_id ?? null;
  const needsAuthorization = !!res.payment_plan || res.status === "pending_transaction";
  return {
    placed: true,
    orderId,
    status: res.status ?? null,
    total: snap.quote.formatted.total,
    ...(needsAuthorization ? { needsAuthorization: true, note: "Wolt is waiting for the payment to be authorized (for example 3-D Secure). The user has to finish that in the Wolt app or on wolt.com; check progress with get_order_status." } : {})
  };
}

// --- status ---

const STAGES = {
  received: "waiting for the venue to accept",
  "preorder-received": "scheduled, waiting for the venue to confirm",
  "preorder-confirmed": "scheduled and confirmed by the venue",
  acknowledged: "accepted by the venue",
  estimated: "accepted by the venue, delivery time estimated",
  production: "being prepared",
  ready: "ready, waiting for the courier",
  fetched: "picked up, courier on the way",
  picked_up: "picked up, courier on the way",
  delivered: "delivered",
  rejected: "rejected by the venue",
  refunded: "refunded",
  pending_transaction: "waiting for payment authorization",
  pending_revenue_transaction: "waiting for payment authorization",
  deferred_payment_failed: "payment failed",
  process_payment_failed: "payment failed",
  payment_method_not_valid_error: "payment failed: payment method not valid",
  invalid: "invalid"
};

const isoOf = (v) => {
  const ms = typeof v === "number" ? v : typeof v?.$date === "number" ? v.$date : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const FINISHED = ["delivered", "rejected", "refunded", "deferred_payment_failed", "process_payment_failed", "payment_method_not_valid_error", "invalid"];
const NOT_ACCEPTED = ["received", "preorder-received", "pending_transaction", "pending_revenue_transaction"];
const DELIVERY_METHODS = { homedelivery: "delivery", takeaway: "takeaway", eatin: "eat-in" };

const idOf = (v) => (v?.$oid ?? (typeof v === "string" && v.trim() ? v : null));

// order_history rows carry total_amount either as minor units or as a display
// string ("₪134.94"); either way it's what the user paid.
function historyTotal(v) {
  if (typeof v === "number") return { amount: v, formatted: null };
  if (typeof v !== "string" || !v.trim()) return null;
  const m = v.replace(/\s/g, "").match(/(\d+(?:[.,]\d{3})*)(?:[.,](\d{1,2}))?(?!\d)/);
  const amount = m ? Number(m[1].replace(/[.,]/g, "")) * 100 + Number((m[2] || "0").padEnd(2, "0")) : null;
  return { amount, formatted: v.trim() };
}

const num = (v) => (typeof v === "number" ? v : null);

function paidAmount(o) {
  if (typeof o?.payment_amount === "number") return o.payment_amount;
  const payments = Array.isArray(o?.payments) ? o.payments.filter((p) => typeof p?.amount === "number") : [];
  return payments.length ? payments.reduce((s, p) => s + p.amount, 0) : null;
}

// An order's two amounts, kept apart because a group order has both:
//   total         the whole order (total_price): for a group order, everyone's
//                 items together.
//   chargedToYou  what the user's own payment was (get_order's payment_amount
//                 or payments, else the order_history row's total_amount): for
//                 a group order, the user's share.
// For a non-group order the two are the same. A missing source gives null,
// never the other amount. Live tracking's payment_amount/payments are the
// whole group's payment, not the user's, so they never feed chargedToYou:
// get_order_status, get_order and get_order_history read it from the same
// sources and agree.
export function orderAmounts({ entry = null, detail = null, live = null } = {}) {
  const d = detail?.results ?? detail ?? null;
  const currency = live?.currency ?? d?.currency ?? entry?.currency ?? null;
  const total = num(live?.total_price) ?? num(d?.total_price) ?? num(entry?.total_price);

  let chargedToYou = paidAmount(d), chargedFormatted = null;
  if (chargedToYou == null) {
    const h = historyTotal(entry?.total_amount);
    if (h) ({ amount: chargedToYou, formatted: chargedFormatted } = h);
  }
  if (chargedToYou != null && currency) chargedFormatted = formatMinor(chargedToYou, currency);

  return {
    total,
    totalFormatted: total != null && currency ? formatMinor(total, currency) : null,
    chargedToYou,
    chargedToYouFormatted: chargedFormatted,
    currency
  };
}

// One order's status from up to three Wolt sources, freshest first:
//   tracking  purchase_tracking: { order_details, drivers } — the live order
//   detail    order_history/purchase/{id} (get_order)
//   entry     the order's row in order_history (get_order_history)
// The id is always the purchase id the caller asked about: order_details keys
// it as order_id and has no purchase_id. Amounts are orderAmounts'.
export function summarizeOrder({ orderId = null, entry = null, detail = null, tracking = null, trackingError = null } = {}) {
  const live = tracking?.order_details ?? null;
  const d = detail?.results ?? detail ?? null;
  const pick = (k) => live?.[k] ?? d?.[k] ?? entry?.[k] ?? null;
  const status = pick("status");
  const method = pick("delivery_method");

  const drivers = Array.isArray(tracking?.drivers) ? tracking.drivers : [];
  const driver = drivers.find((x) => x?.delivering_your_order) ?? drivers[0] ?? null;
  const eta = isoOf(driver?.delivery_eta) ?? isoOf(pick("delivery_eta"));
  const etaMin = isoOf(pick("delivery_eta_min")), etaMax = isoOf(pick("delivery_eta_max"));
  const scheduledFor = isoOf(pick("preorder_time"));
  const deliveredAt = status === "delivered" ? isoOf(pick("delivery_time")) : null;

  let etaNote = null;
  if (!eta) {
    if (FINISHED.includes(status)) etaNote = `The order is ${STAGES[status] ?? status}; Wolt gives no ETA for a finished order.`;
    else if (scheduledFor) etaNote = "Scheduled order: Wolt shows the scheduled time (scheduledFor) instead of an ETA.";
    else if (trackingError) etaNote = `Wolt's live tracking didn't answer (${trackingError}), and only it carries the ETA. Try get_order_status again shortly.`;
    else if (NOT_ACCEPTED.includes(status)) etaNote = "The venue hasn't accepted the order yet; Wolt sets the ETA once it does.";
    else etaNote = "Wolt's live tracking has no ETA for this order yet.";
  }

  return {
    orderId: idOf(orderId) ?? idOf(entry?.purchase_id) ?? idOf(live?.order_id) ?? idOf(d?.order_id) ?? idOf(d?.purchase_id),
    status,
    courierStage: STAGES[status] ?? status,
    venue: pick("venue_name"),
    deliveryMethod: DELIVERY_METHODS[method] ?? method,
    eta,
    ...(eta ? {} : { etaNote }),
    ...(etaMin && etaMax ? { etaRange: { from: etaMin, to: etaMax } } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(pick("client_pre_estimate") ? { preEstimate: `${pick("client_pre_estimate")} min` } : {}),
    ...(driver ? { courier: { vehicle: driver.vehicle ?? null, onTheWay: !!driver.delivering_your_order, eta: isoOf(driver.delivery_eta) } } : {}),
    ...orderAmounts({ entry, detail: d, live }),
    active: typeof entry?.is_active === "boolean" ? entry.is_active : !FINISHED.includes(status)
  };
}

async function fetchTracking(orderId) {
  try {
    const r = await woltFetch(`${PURCHASE_TRACKING_URL}${encodeURIComponent(orderId)}`);
    if (r.ok && r.json?.order_details) return { tracking: r.json };
    return { trackingError: r.ok ? "no order_details in the response" : `HTTP ${r.status}` };
  } catch (e) {
    return { trackingError: e.message };
  }
}

// Live tracking plus get_order's detail and the order's get_order_history row
// (the caller passes the row when it already has it). Any one of them is
// enough; it fails only when Wolt knows nothing about the order.
export async function getOrderStatus(orderId, entry = null) {
  const id = String(orderId ?? "").trim();
  if (!id) throw new Error("order_id is required (the purchaseId from get_order_history or get_active_orders)");
  const { tracking = null, trackingError = null } = await fetchTracking(id);
  let detail = null, detailError = null;
  try { detail = await getOrder(id); } catch (e) { detailError = e; }
  if (!entry) {
    try { entry = (await getOrderHistory({ limit: 20 }))?.orders?.find((o) => o.purchase_id === id) ?? null; } catch (e) { /* the row is optional */ }
  }
  if (!tracking && !detail && !entry) throw detailError ?? new Error(`order ${id} not found`);
  return summarizeOrder({ orderId: id, entry, detail, tracking, trackingError });
}

// order_history rows carry only the charged amount (total_amount), so each
// row's total comes from its get_order detail unless the row already has it.
export async function getOrderHistorySummary({ limit = 10, skip = 0 } = {}) {
  const j = await getOrderHistory({ limit, skip });
  const orders = await mapPool(j?.orders || [], 4, async (o) => {
    let detail = null;
    if (typeof o.total_price !== "number" && o.purchase_id) {
      try { detail = await getOrder(o.purchase_id); } catch (e) { /* total stays null */ }
    }
    return {
      purchaseId: o.purchase_id, venue: o.venue_name, receivedAt: o.received_at,
      status: o.status, ...orderAmounts({ entry: o, detail }), active: o.is_active
    };
  });
  return { orders, nextPageToken: j?.next_page_token ?? null };
}

// get_order's raw detail with the two labelled amounts on top. The detail may
// lack a payment amount, so chargedToYou falls back to the order's history row.
export async function getOrderWithAmounts(purchaseId) {
  const detail = await getOrder(purchaseId);
  let amounts = orderAmounts({ detail });
  if (amounts.chargedToYou == null) {
    try {
      const entry = (await getOrderHistory({ limit: 20 }))?.orders?.find((o) => o.purchase_id === purchaseId) ?? null;
      if (entry) amounts = orderAmounts({ entry, detail });
    } catch (e) { /* the row is optional */ }
  }
  // Amounts first so they read first, and again last so the detail can't shadow them.
  return { ...amounts, ...detail, ...amounts };
}

export async function getActiveOrders() {
  const j = await getOrderHistory({ limit: 20 });
  const active = (j?.orders || []).filter((o) => o.is_active);
  const orders = [];
  for (const o of active) {
    try { orders.push(await getOrderStatus(o.purchase_id, o)); } catch (e) { orders.push(summarizeOrder({ orderId: o.purchase_id, entry: o })); }
  }
  return { count: orders.length, orders };
}
