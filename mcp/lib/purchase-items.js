// Basket lines -> the two item shapes wolt.com's web checkout sends, built the
// way its bundle builds them (read off wolt.com's public JS; see
// docs/architecture.md "Purchase payload"):
//
//   previewItems   purchase_plan.menu_items of POST order-xp/web/v2/pages/checkout
//   purchaseItems  items of POST restaurant-api/v2/purchases
//
// Both come from one source, the one the web checkout uses for every venue,
// restaurant or Wolt Market alike ("menu_items_source": "consumer-assortment"):
//
//   POST consumer-assortment/v1/venues/slug/{slug}/assortment/items {item_ids}
//   -> { categories: [{id, item_ids}], items: [...], options: [...] }
//
// That endpoint answers for the basket's own item ids, so it also resolves the
// category of a Wolt Market item, whose root assortment is "partial" and lists
// no items at all. Every line must come back enabled, with a checksum and a
// category; a line that doesn't is refused here, before any token exists,
// rather than at the purchase endpoint as a 424 ("items or prices have
// changed").
import { woltFetch } from "./http.js";

export const ASSORTMENT_BASE = "https://consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug/";
export const MENU_ITEMS_SOURCE = "consumer-assortment";

// A basket that can't be bought as it stands. problems: one line per item.
export class CartLineError extends Error {
  constructor(problems) {
    super(problems.join("; "));
    this.problems = problems;
  }
}

export async function fetchCartAssortment(slug, itemIds) {
  const r = await woltFetch(`${ASSORTMENT_BASE}${encodeURIComponent(slug)}/assortment/items`, { method: "POST", body: { item_ids: itemIds } });
  if (!r.ok || !Array.isArray(r.json?.items)) throw new Error(`could not load the basket's items from the venue catalog (${slug}): HTTP ${r.status}`);
  return r.json;
}

// item id -> category ids, in the order Wolt lists them (the web client sends
// the first as category_id and all of them as category_ids).
export function categoriesByItem(assortment) {
  const out = new Map();
  for (const c of assortment?.categories || []) {
    for (const id of c.item_ids || []) {
      if (!out.has(id)) out.set(id, []);
      if (!out.get(id).includes(c.id)) out.get(id).push(c.id);
    }
  }
  return out;
}

const OPTION_TYPES = { bool: "Bool", choice: "Choice", multi_choice: "Multichoice" };
const sum = (xs) => xs.reduce((s, x) => s + x, 0);
const localized = (value, lang) => [{ value: value ?? "", lang }];

// How the item is sold, the web client's priceType/sellByType split.
function pricing(item) {
  const w = item.sell_by_weight_config;
  if (w?.input_type === "grams") return { perKg: true, byWeight: true, pricePerKg: w.price_per_kg, gramsPerStep: w.grams_per_step };
  if (w?.input_type === "number_of_items") return { perKg: true, byWeight: false, pricePerKg: w.price_per_kg, gramsPerStep: w.grams_per_step };
  return { perKg: false, price: item.price };
}

// The basket quantity in the web client's terms: grams for items sold by
// weight, a count for everything else.
function quantityOf(line, p) {
  const w = line.weighted_item_info;
  if (p.byWeight) return w?.purchased_weight_in_grams ?? 0;
  if (p.perKg) return w?.count ?? line.count ?? 0;
  return line.count > 0 ? line.count : 1;
}

// Price of the item itself, before options (web client: priceOf(item, qty)).
function basePriceTotal(p, qty) {
  if (!p.perKg) return p.price * qty;
  const grams = p.byWeight ? qty : qty * p.gramsPerStep;
  return Math.round(p.pricePerKg * grams / 1000);
}

// Option groups whose prerequisites are met by the selection: a group with no
// prerequisite values always applies, a gated one only once one of its values
// is picked in a group that applies.
function visibleBindings(bindings, selected) {
  const valueToGroup = new Map();
  for (const o of selected) for (const v of o.values || []) valueToGroup.set(v.id, o.id);
  const visible = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const b of bindings) {
      if (visible.has(b.id)) continue;
      const req = b.prerequisite_values || [];
      if (!req.length || req.some((v) => visible.has(valueToGroup.get(v)))) { visible.add(b.id); changed = true; }
    }
  }
  return visible;
}

// One option group's price: every selected unit, most expensive first, minus
// the free selections.
function groupPrice(def, binding, values) {
  const priceOf = (id) => def.values.find((v) => v.id === id)?.price ?? 0;
  const units = values.flatMap((v) => Array(v.count > 0 ? v.count : 1).fill(priceOf(v.id))).sort((a, b) => b - a);
  return sum(units.slice(binding.multi_choice_config?.free_selections ?? 0));
}

// basketItems: the baskets page lines ({id, name, count, price, options,
// weighted_item_info, substitution_settings}). assortment: the
// assortment/items response for those ids. Throws CartLineError listing every
// line that can't be bought as it stands.
export function buildOrderLines({ basketItems, assortment, venueId, lang = "en", substitutionsEnabled = false }) {
  const items = new Map((assortment?.items || []).map((it) => [it.id, it]));
  const defs = new Map((assortment?.options || []).map((o) => [o.id, o]));
  const cats = categoriesByItem(assortment);
  const problems = [];
  const configIndex = new Map();
  const lines = [];

  for (const line of basketItems || []) {
    const label = `"${line.name || line.id}"`;
    const item = items.get(line.id);
    if (!item) { problems.push(`${label} (${line.id}) is no longer sold by this venue (Wolt's catalog doesn't return it); remove it from the basket`); continue; }
    if (item.disabled_info) { problems.push(`${label} is unavailable right now${item.disabled_info.disable_text ? ` (${item.disabled_info.disable_text})` : ""}; remove it from the basket`); continue; }
    if (!item.checksum) { problems.push(`${label} has no catalog checksum, so Wolt would reject the purchase`); continue; }
    const categoryIds = cats.get(line.id) || [];
    if (!categoryIds.length) { problems.push(`category_id unresolved for ${label} (${line.id}): Wolt's catalog lists it under no category`); continue; }

    // Priced from the catalog, not from the basket line, as the web client
    // does; the quote shows these numbers before anyone confirms.
    const p = pricing(item);
    const unit = p.perKg ? p.pricePerKg : p.price;
    if (typeof unit !== "number") { problems.push(`${label} has no catalog price`); continue; }
    const qty = quantityOf(line, p);
    if (!(qty > 0)) { problems.push(`${label} has no quantity`); continue; }

    // Options: basket groups are item bindings ({id: binding id}); their
    // values and prices live on the venue-wide definitions (binding.option_id).
    const bindings = p.perKg ? [] : item.options || [];
    const visible = visibleBindings(bindings, line.options || []);
    const chosen = [];
    let badOption = null;
    for (const sel of line.options || []) {
      const binding = bindings.find((b) => b.id === sel.id);
      const def = binding && defs.get(binding.option_id);
      if (!binding || !def) { badOption = `option group ${sel.id}`; break; }
      if (!visible.has(binding.id)) continue;
      const values = [];
      for (const v of sel.values || []) {
        const dv = def.values.find((x) => x.id === v.id);
        if (!dv) { badOption = `option value ${v.id}`; break; }
        values.push({ dv, count: v.count > 0 ? v.count : 1 });
      }
      if (badOption) break;
      chosen.push({ binding, def, values });
    }
    if (badOption) { problems.push(`${label}: ${badOption} changed in Wolt's catalog; re-add the item with its options`); continue; }

    const perUnitOptions = sum(chosen.map(({ binding, def, values }) => groupPrice(def, binding, values.map(({ dv, count }) => ({ id: dv.id, count })))));
    const endAmount = basePriceTotal(p, qty) + (p.byWeight ? 1 : qty) * perUnitOptions;

    const weighted = p.perKg ? (p.byWeight
      ? { count: 1, purchased_weight_in_grams: qty, price_per_kg: p.pricePerKg, weighted_item_input_type: "grams", grams_per_step: p.gramsPerStep }
      : { count: qty, purchased_weight_in_grams: p.gramsPerStep * qty, price_per_kg: p.pricePerKg, weighted_item_input_type: "number_of_items", grams_per_step: p.gramsPerStep }) : null;
    const promo = item.can_be_promoted || {};
    const idx = configIndex.get(line.id) ?? 0;
    configIndex.set(line.id, idx + 1);

    // The web client's purchase item, field for field. undefined fields are
    // dropped by JSON, as in the browser. category and exclude_from_discounts
    // are left out: the web client strips both before sending the purchase.
    const purchaseItem = {
      id: item.id,
      configIndex: idx,
      ...(weighted ? { count: 1, weighted_item_info: weighted } : { count: qty }),
      deposit_price: p.perKg ? undefined : item.deposit?.amount ?? undefined,
      name: localized(item.name, lang),
      exclude_from_credits: !promo.credits,
      exclude_from_discounts_min_basket: !promo.basket,
      from_recommendation: false,
      alcohol_percentage: item.alcohol_permille ?? 0,
      product_hierarchy_tags: item.product_hierarchy_tags ?? undefined,
      vat_category_code: item.vat_category_code ?? undefined,
      vat_percentage: item.vat_percentage ?? undefined,
      vat_percentage_decimal: item.vat_percentage_decimal ?? undefined,
      lowest_price: item.lowest_price_v2 ?? undefined,
      baseprice: unit,
      end_amount: endAmount,
      restrictions: (item.restrictions || []).map(({ age_limit, type }) => ({ age_limit, type })),
      options: chosen.map(({ binding, def, values }) => ({
        type: OPTION_TYPES[def.type],
        id: binding.id,
        name: localized(binding.name || def.name, lang),
        values: values.map(({ dv, count }) => ({ depositPrice: dv.deposit?.amount ?? undefined, count, name: localized(dv.name, lang), price: dv.price ?? 0, id: dv.id }))
      })),
      checksum: item.checksum,
      substitution_settings: substitutionsEnabled
        ? { is_allowed: !p.perKg && !!line.substitution_settings?.is_allowed, comment: line.substitution_settings?.comment ?? undefined }
        : undefined,
      original_price: item.original_price ?? undefined
    };

    // The checkout preview's menu item (web cart page), from the same data.
    const previewItem = {
      id: item.id,
      venue_id: venueId,
      count: weighted ? weighted.count : qty,
      base_price: unit,
      end_amount: endAmount,
      is_weighted_item: !!weighted,
      category_id: categoryIds[0],
      category_ids: categoryIds,
      alcohol_permille: item.alcohol_permille ?? 0,
      exclude_from_credits: !promo.credits,
      exclude_from_discounts: !promo.venue,
      exclude_from_discounts_min_basket: !promo.basket,
      restrictions: (item.restrictions || []).map(({ age_limit, type }) => ({ age_limit, type })),
      age_limit: null,
      options: chosen.map(({ binding, values }) => ({ id: binding.id, values: values.map(({ dv, count }) => ({ id: dv.id, count, price: dv.price ?? 0 })) })),
      ...(weighted ? { weighted } : {})
    };

    lines.push({ name: item.name ?? line.name ?? null, categoryId: categoryIds[0], previewItem, purchaseItem: JSON.parse(JSON.stringify(purchaseItem)) });
  }
  if (problems.length) throw new CartLineError(problems);
  if (!lines.length) throw new CartLineError(["the basket is empty"]);
  return lines;
}
