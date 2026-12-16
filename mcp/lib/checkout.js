// Checkout preview: price the user's basket (fees, delivery, offers) without
// placing an order. Mirrors the web client's checkout payload.
//
// The menu items, and the purchase items prepare_order validates and
// place_order sends, are built from the venue catalog's own record of the
// basket's items (lib/purchase-items.js). Each needs a real category_id;
// one that can't be resolved fails the preview, never falls back to the item id.
import { woltFetch } from "./http.js";
import { BASKETS_PAGE_URL, findBasketForVenue, resolveCurrency } from "./wolt.js";
import { getVenue } from "./venue.js";
import { fetchCartAssortment, buildOrderLines } from "./purchase-items.js";

const CHECKOUT_URL = "https://consumer-api.wolt.com/order-xp/web/v2/pages/checkout";

// Preview checkout for the user's existing basket at one venue.
// Returns { payableAmount, rows, deliveryConfigs, offers, warnings, raw, basket }.
// A basket line the catalog can't back (gone, disabled, no category or
// checksum) throws CartLineError.
// paymentMethods / deliveryInfoId / preorderTime price the basket the way it
// would actually be bought (prepare_order); checkout_preview leaves them unset.
export async function checkoutPreview({ venueId, venueSlug = null, lat, lon, country = null, tip = 0, promoCode = null, paymentMethods = [], deliveryInfoId = null, preorderTime = null }) {
  const warnings = [];
  const pageRes = await woltFetch(`${BASKETS_PAGE_URL}?lat=${lat}&lon=${lon}`);
  if (!pageRes.ok) throw new Error(`baskets fetch failed: HTTP ${pageRes.status}`);
  const basket = venueId ? findBasketForVenue(pageRes.json, venueId) : (pageRes.json?.baskets || [])[0];
  if (!basket) throw new Error(venueId ? `no basket found for venue ${venueId}` : "no baskets found — add items first");

  const venue = basket.venue || {};
  const resolvedVenueId = venue.id || venueId;
  const slug = venueSlug || venue.slug || venue.venue_slug || venue.public_slug || venue.url_slug || null;
  // The catalog that prices the items is looked up by slug.
  if (!slug) throw new Error(`cannot price this basket: no venue slug for venue ${resolvedVenueId}. Pass venue_slug (venueSlug from search results).`);

  // Currency and country come off the basket/venue, and from the venue record
  // when the baskets page carries neither — the preview payload prices the
  // whole order, so a guessed market here would quote the wrong money. The
  // record also says whether the venue takes substitution preferences.
  let detail = null;
  try { detail = await getVenue(slug); } catch (e) { /* best effort — the map below may still resolve the currency */ }
  let currency = basket.currency || venue.currency || detail?.currency || null;
  const venueCountry = venue.country || country || detail?.country || null;
  currency = resolveCurrency({ currency, country: venueCountry });
  if (!currency || !venueCountry) {
    throw new Error(`cannot price this basket: ${!currency ? "currency" : "country"} unknown for venue ${resolvedVenueId} (${slug})`);
  }

  const assortment = await fetchCartAssortment(slug, [...new Set((basket.items || []).map((l) => l.id))]);
  const lines = buildOrderLines({
    basketItems: basket.items, assortment, venueId: resolvedVenueId, lang: "en",
    substitutionsEnabled: !!detail?.substitutionsEnabled
  });
  const menuItems = lines.map((l) => l.previewItem);

  const payload = {
    purchase_plan: {
      venue: { id: resolvedVenueId, currency, country: venueCountry.toUpperCase() },
      delivery_method: "homedelivery",
      menu_items: menuItems,
      use_promo_discount_ids: promoCode ? [promoCode] : [],
      courier_tip: tip,
      use_cash: false,
      use_credits_and_tokens: false,
      use_loyalty_points_amount: 0,
      use_promo_surcharge_ids: [],
      payment_methods: paymentMethods,
      is_priority_delivery: false,
      delivery: { delivery_coordinates: { latitude: lat, longitude: lon }, ...(deliveryInfoId ? { delivery_info_id: deliveryInfoId } : {}) },
      ...(preorderTime != null ? {
        preorder_time: preorderTime,
        delivery_config: { method: "homedelivery", schedule: "time", time_slot: null }
      } : {})
    }
  };

  const r = await woltFetch(CHECKOUT_URL, { method: "POST", body: payload });
  if (!r.ok) throw new Error(`checkout preview failed: HTTP ${r.status} ${r.text.slice(0, 300)}`);
  const j = r.json || {};
  return {
    payableAmount: j.payable_amount ?? null,
    currency,
    rows: (j.checkout_rows || []).map((row) => {
      // observed live: row.amount is { amount, formatted_amount, reason }
      const a = row.amount_row?.amount ?? row.price_total_amount_row?.amount ?? row.amount;
      return {
        label: row.label || row.title || null,
        amount: typeof a === "number" ? a : a?.amount ?? null,
        formatted: a?.formatted_amount ?? null
      };
    }).filter((r) => r.label || r.amount != null),
    deliveryConfigs: j.delivery_configs ?? null,
    offers: j.offers ?? null,
    tipConfig: j.tip_config ?? null,
    warnings,
    raw: j,
    basket: {
      id: basket.id ?? null, venueId: resolvedVenueId, venueSlug: slug, venueName: venue.name ?? null, country: venueCountry,
      items: lines.map((l) => ({ ...l.previewItem, name: l.name, weighted_item_info: l.purchaseItem.weighted_item_info ?? null })),
      // what place_order sends as items, built from the same catalog records
      purchaseItems: lines.map((l) => l.purchaseItem)
    }
  };
}
