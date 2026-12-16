// Paying for a basket with the payment method already saved on the account,
// behind a confirm-token handshake, plus order status.
//
//   prepare_order  reads the basket, prices it with the saved payment method and
//                  saved address, and returns the exact quote and a confirm token.
//                  It places nothing.
//   place_order    takes only that token. The token is random, single use, lives
//                  10 minutes, and is bound to a hash of the quote. Before the
//                  one purchase request goes out, the quote is rebuilt from
//                  scratch; if anything in it changed (basket, total, address,
//                  payment method, tip, time), no request is sent.
//
// Nothing here takes, types or stores card details: the purchase names the
// saved method by its id, and the quote shows only its label and last 4 digits.
//
// Endpoints (read off wolt.com's web client bundles):
//   POST restaurant-api.wolt.com/v2/purchases               place the order
//   GET  restaurant-api.wolt.com/v3/user/me/payment_methods saved methods
//   GET  restaurant-api.wolt.com/v2/delivery/info           saved addresses
//   GET  consumer-api.wolt.com/order-xp/v1/pages/order-tracking/{purchaseId}
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { woltFetch } from "./http.js";
import { checkoutPreview } from "./checkout.js";
import { getOrder, getOrderHistory } from "./account.js";

// The only order-placing URL in the server. test/no-order.test.mjs allows it
// in this file and nowhere else.
const PURCHASE_URL = "https://restaurant-api.wolt.com/v2/purchases";
const PAYMENT_METHODS_URL = "https://restaurant-api.wolt.com/v3/user/me/payment_methods";
const DELIVERY_INFO_URL = "https://restaurant-api.wolt.com/v2/delivery/info";
const ORDER_TRACKING_URL = "https://consumer-api.wolt.com/order-xp/v1/pages/order-tracking/";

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
  const preview = await checkoutPreview({
    venueId, venueSlug, lat, lon, tip,
    paymentMethods: [{ id: payment.id, type: payment.type }],
    deliveryInfoId: address.id,
    preorderTime: preorderMs
  });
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
    preorderMs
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
  return { fingerprint, hash: sha256(JSON.stringify(fingerprint)), quote, preview, payment, address };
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
  const names = { venueId: "venue", basketId: "basket", items: "basket items", subtotal: "subtotal", deliveryFee: "delivery fee", serviceFee: "service fee", tip: "tip", total: "total", currency: "currency", addressId: "delivery address", paymentId: "payment method", preorderMs: "delivery time" };
  return Object.keys(names).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => names[k]);
}

function purchaseBody(snap, nonce) {
  const { preview, payment, address, fingerprint } = snap;
  const raw = preview.raw;
  const pv = raw.purchase_validation;
  const eta = etaOf(raw, null);
  return {
    client_nonce: nonce,
    signature_datetime: { $date: now() },
    signature: "N/A",
    type: "purchase",
    pricing_model_version: 2023,
    language: "en",
    currency: fingerprint.currency,
    venue_id: fingerprint.venueId,
    to_type: "venue",
    device_channel: "browser",
    delivery_method: "homedelivery",
    delivery_info: { id: { $oid: address.id }, use_last_100m_address_picker: true },
    client_pre_estimate: eta?.minMinutes != null ? `${eta.minMinutes}-${eta.maxMinutes}` : "",
    consumer_comment: "",
    items: preview.basket.items.map((it) => ({
      id: it.id,
      name: it.name,
      count: it.count,
      baseprice: it.base_price,
      end_amount: it.end_amount,
      alcohol_percentage: (it.alcohol_permille || 0) / 10,
      from_recommendation: false,
      options: it.options.map((o) => ({ id: o.id, values: Object.fromEntries(o.values.map((v) => [v.id, v.count])) })),
      ...(it.weighted_item_info ? { weighted_item_info: it.weighted_item_info } : {})
    })),
    payment_method_type: payment.type,
    payment_method_id: payment.id,
    end_amount: pv.end_amount,
    ...(pv.end_amount_rounding != null ? { end_amount_rounding: pv.end_amount_rounding } : {}),
    ...(pv.delivery_price != null ? { delivery_price: pv.delivery_price } : {}),
    ...(pv.bag_fee != null ? { bag_fee: pv.bag_fee } : {}),
    tip_amount: fingerprint.tip || null,
    no_credits_or_tokens: true,
    discounts: pv.discounts || [],
    offers: pv.offers || [],
    surcharges: pv.surcharges || [],
    use_token: pv.use_token ?? false,
    ...(raw.id ? { checkout_id: raw.id } : {}),
    ...(fingerprint.preorderMs != null ? { preorder: true, preorder_time: { $date: fingerprint.preorderMs } } : {})
  };
}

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

  const r = await woltFetch(PURCHASE_URL, { method: "POST", body: purchaseBody(snap, rec.nonce), retry: false });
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

function firstString(...vals) { return vals.find((v) => typeof v === "string" && v.trim()) ?? null; }

export function summarizeOrder(detail, tracking = null) {
  const o = detail?.results ?? detail ?? {};
  const status = o.status ?? null;
  return {
    orderId: o.purchase_id ?? o.id?.$oid ?? o.id ?? null,
    status,
    courierStage: STAGES[status] ?? status,
    venue: o.venue_name ?? o.venue?.name ?? null,
    eta: isoOf(o.delivery_eta) ?? isoOf(o.delivery_eta_max) ?? null,
    ...(o.client_pre_estimate ? { preEstimate: `${o.client_pre_estimate} min` } : {}),
    total: o.total_amount ?? o.total_price ?? null,
    active: o.is_active ?? !["delivered", "rejected", "refunded"].includes(status),
    ...(tracking ? { tracking: firstString(tracking.header?.title, tracking.title, tracking.status?.title, tracking.status_text) } : {})
  };
}

// get_order (order history detail) plus the live tracking page, which is
// best-effort: the status above stands without it.
export async function getOrderStatus(orderId) {
  const detail = await getOrder(orderId);
  let tracking = null;
  try {
    const r = await woltFetch(`${ORDER_TRACKING_URL}${encodeURIComponent(orderId)}`);
    if (r.ok) tracking = r.json;
  } catch (e) { /* tracking is optional */ }
  return summarizeOrder(detail, tracking);
}

export async function getActiveOrders() {
  const j = await getOrderHistory({ limit: 20 });
  const active = (j?.orders || []).filter((o) => o.is_active);
  const orders = [];
  for (const o of active) {
    try { orders.push(await getOrderStatus(o.purchase_id)); } catch (e) { orders.push(summarizeOrder(o)); }
  }
  return { count: orders.length, orders };
}
