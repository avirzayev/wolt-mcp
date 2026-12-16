# Architecture

How the server talks to Wolt, and the non-obvious things that make it work. Everything here is verified against live traffic.

## Layout

```
mcp/server.mjs     tool definitions (thin — one try/catch per tool)
mcp/lib/
  http.js          authed fetch: 401 refresh-retry, Retry-After backoff
  auth.js          token store, wauth2 refresh, rotation strategy
  headers.js       the Wolt web-client header set
  wolt.js          search normalization, basket build/merge
  venue.js         venue detail, menu browsing, option groups, slug cache
  checkout.js      checkout preview payload
  purchase-items.js  basket lines -> preview and purchase items, from the venue catalog
  order.js         prepare_order / place_order, purchase body + validation, order status
  account.js       order history, geocoding
  cdp-login.js     zero-paste browser login over the DevTools Protocol
  config.js        saved location
```

## Requests

Everything goes through `woltFetch`, which attaches the web app's own client headers:

```
platform: Web
client-version: 1.16.79
clientversionnumber: 1.16.79
w-wolt-session-id: no-analytics-consent    # sentinel the web app sends when analytics are declined
x-wolt-web-clientid: <uuid v4, per process>
app-language: en
authorization: Bearer <jwt>                # authed calls only
```

No `Origin`, `Referer`, or User-Agent spoofing is needed — plain server-side HTTP is accepted. Search is unauthenticated; everything account- or basket-related needs the bearer token.

## Auth

Wolt's web session issues a short-lived (~30 min) access JWT plus a refresh token, exchanged at `POST authentication.wolt.com/v1/wauth2/access_token` with `grant_type=refresh_token` — no client_id, no cookies.

Three things are easy to get wrong:

- **The `__wtoken` cookie is not an API token.** It's an opaque session value that Wolt's API rejects as a Bearer. Only `__wrtoken` (the refresh cookie) is useful; the login flow harvests it and immediately exchanges it for a real JWT, which doubles as validation.
- **Cookie values arrive wrapped** — URL-encoded and JSON-quoted (`%22abc%22`), sometimes several layers deep. `unwrapToken()` peels them.
- **Refresh tokens rotate, and your browser shares the chain.** Persisting our rotation over the bootstrap token forks the chain from the browser's copy and produces a session-expired loop; keeping rotations only in memory breaks across short-lived processes. So the user's bootstrap token stays pinned in `refreshToken` and rotations are persisted separately in `rotatedRefreshToken`, tried first with the bootstrap as fallback.

Tokens live in `~/.wolt-mcp/tokens.json`, mode 600.

## Baskets

`POST /order-xp/v1/baskets` is a **wholesale replace** keyed by `venue_id`, not an append. Every write therefore reads the current basket (`GET /order-xp/web/v1/pages/baskets`), merges lines (summing counts for a repeated item id, preserving options and substitution settings), and posts the full set. Removing a line means posting the set without it; removing the last line means deleting the basket via `POST /baskets/bulk/delete`, since Wolt has no empty-basket state.

**Phantom baskets:** posting a venue *slug* as `venue_id` returns a success-shaped response and bumps the basket count, but the basket never persists. Only 24-hex ObjectIDs are real venue ids, and `add_to_cart` refuses anything else rather than reporting a false success.

Weighted grocery items carry `weighted_item_info` with `purchased_weight_in_grams`, parsed from the item's unit size when the caller doesn't specify.

## Menus and options

Two catalog shapes, distinguished by `loading_strategy` on the assortment payload:

- **`full`** (restaurants, small stores) — every item is in the top-level `items` array.
- **`partial`** (large groceries) — the payload carries a nested category tree and **zero** items. Items come from per-category fetches (`/assortment/categories/slug/{slug}`, leaf categories only) or server-side search (`POST /assortment/items/search`). `get_venue_menu` picks the right strategy automatically; `get_venue_categories` exposes the tree for browsing.

Option groups need a join: an item's `options[]` are *bindings* (`{id, option_id, multi_choice_config}`) that reference the assortment's top-level `options[]` *definitions* (`{id, name, values[]}`). The basket write wants the **binding** id as the group id and definition value ids inside it.

`prerequisite_values` gate a group behind a selection in another group — a party-pizza combo can expose 80 groups of which only two apply until you pick a base. Those are surfaced as `conditional: true` with the prerequisite named, and excluded from `required`, so the model asks in a sane order instead of demanding 80 answers.

## Checkout preview

`POST /order-xp/web/v2/pages/checkout` prices a basket without ordering. Each menu item must carry a real `category_id` (and `category_ids`). They come from the same catalog call the purchase items do (below); an item whose category can't be resolved fails the preview. There is no fallback to the item id: Wolt accepts that in a preview, but the purchase it leads to was refused with 424. Response rows nest amounts as `{amount, formatted_amount}`.

## Purchase payload

Read off wolt.com's public web bundle (the checkout container chunk, its purchase builder, and the io-ts types of the purchase request and the checkout response), December 2026. The web checkout sends the same shape for restaurants and for Wolt Market. `mcp/lib/purchase-items.js` and `purchaseDraft()` in `mcp/lib/order.js` build it field for field, and `mcp/test/purchase-payload.test.mjs` pins it against recorded catalog answers.

**Where the items come from.** The web checkout always passes `menu_items_source: "consumer-assortment"` (the type also allows `"restaurant-api"`, which the venue checkout no longer uses). It builds the items from the venue catalog's own record of the basket's item ids:

```
POST consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug/{slug}/assortment/items
     {"item_ids": [...]}
  -> {categories: [{id, item_ids}], items: [...], options: [...]}
```

That call is also how a Wolt Market item gets its category. A big retail catalog is `loading_strategy: "partial"`: the root `/assortment` has the category tree and zero items, and a category page lists only what is in stock now. So the old walk over the root assortment never found a retail item. `assortment/items` answers for exactly the ids asked about. If it returns no item for an id, Wolt no longer sells it there (the Brita pitcher of the first failed order now comes back with its three categories and no item). That line is refused.

**A purchase item** (`items[]` of `POST restaurant-api.wolt.com/v2/purchases`), as built from a catalog item `it` and its basket line:

| field | value |
|---|---|
| `id` | `it.id` |
| `configIndex` | index of this line among lines of the same item |
| `count` | basket count; `1` for weight-priced items, which carry `weighted_item_info` |
| `weighted_item_info` | `{count, purchased_weight_in_grams, price_per_kg, weighted_item_input_type: "grams" \| "number_of_items", grams_per_step}` from `it.sell_by_weight_config` |
| `deposit_price` | `it.deposit.amount` (per-unit items) |
| `name` | `[{value: it.name, lang}]`, a localized array, not a string |
| `exclude_from_credits` | `!it.can_be_promoted.credits` |
| `exclude_from_discounts_min_basket` | `!it.can_be_promoted.basket` |
| `from_recommendation` | `false` |
| `alcohol_percentage` | `it.alcohol_permille`, sent as is despite the name |
| `product_hierarchy_tags`, `vat_category_code`, `vat_percentage`, `vat_percentage_decimal` | from `it` |
| `lowest_price` | `it.lowest_price_v2` |
| `baseprice` | `it.price`, or `price_per_kg` for weight-priced items |
| `end_amount` | line total, computed as the web client does (below) |
| `restrictions` | `[{age_limit, type}]` |
| `options` | `[{type: "Bool" \| "Choice" \| "Multichoice", id: <binding id>, name: [{value, lang}], values: [{depositPrice, count, name: [{value, lang}], price, id}]}]` |
| `checksum` | `it.checksum`, the catalog's version of the item |
| `substitution_settings` | `{is_allowed, comment}` only when the venue's `substitutions_enabled` (static venue page) is true; `is_allowed` is false for weight-priced items |
| `original_price` | `it.original_price` |

The builder also sets `category` and `exclude_from_discounts`, then strips both just before sending; the purchase items carry no category. Fields that are `null` in the catalog are left out (`?? undefined`).

`end_amount` = item price × quantity (weight-priced: `round(price_per_kg × grams / 1000)`), plus, per unit (once for items sold by weight), each option group's total. A group's total is the price of every selected unit, most expensive first, minus the first `free_selections`. Only groups whose `prerequisite_values` are met count.

**The rest of the body** (card payment, delivery to a saved address): `client_nonce`, `signature_datetime: {$date}`, `language`, `currency`, `client_pre_estimate`, `consumer_comment`, `corporate_order_comment`, `delivery_method`, `items`, `type: "purchase"`, `signature: "N/A"`, `pricing_model_version: 2023`, `payment_method_type`, `payment_method_id`, `end_amount` (the preview's `purchase_validation.end_amount`), `end_amount_rounding`, `tip_amount` (or `null`), `no_credits_or_tokens`, `device_channel: "browser"`, `to_type: "venue"`, `venue_id`, `browser_info: {color_depth, java_enabled, language, screen_height, screen_width, time_zone_offset}`, `delivery_info: {id: {$oid}, use_last_100m_address_picker: true}`, `delivery_price`, `bag_fee`, `credits_amount`, `discounts`, `offers`, `surcharges`, `use_token` (all from `purchase_validation`), `menu_items_source`, `checkout_id` (the preview's `id`), and `preorder`/`preorder_time` for scheduled orders. The web client also sends `payment_links.return_url`, `ravelin_device_id` and `price_shadowing`, which are optional in its type; they are browser-session values with no server equivalent, so they are left out.

**Validation before a token.** The web client has no dry-run purchase endpoint. Its pre-purchase check is the checkout preview: it prices the same items and returns `purchase_validation`, `purchasing_disabled` and `toasts`, and the purchase repeats the preview's numbers. (`/cx/v1/checkout/preview` and `/place` belong to a separate cart-based checkout keyed by `cart_pdrn`, not the venue checkout.) `prepare_order` therefore builds the full purchase body it will send, minus the nonce and timestamp, and refuses to issue a token unless:

- every basket line came back from `assortment/items` enabled, with a checksum and a category, and its option values still exist;
- the body has every field the web client's purchase type requires, with the right types, and no field it strips;
- its items are the ones the preview priced, line for line (id, count, base price, line total), and its `end_amount` is the preview's;
- the preview has a payable total and no `purchasing_disabled`.

The token is bound to a hash of those purchase items as well as the quote. `place_order` rebuilds and re-checks everything and sends nothing if anything moved. If Wolt still answers error 424 ("Some items or prices have changed, reloading menu"), `place_order` reports "prices/items changed, run prepare_order again". The token is spent and nothing is retried.

## Currency

Every basket write and checkout preview carries an explicit currency, and
search payloads carry a country but not always a currency. `resolveCurrency()`
in `mcp/lib/wolt.js` walks the sources in order of reliability — the caller's
value, the venue record, any search candidate that has one, then a
country → currency table covering Wolt's markets — and returns `null` when none
of them knows. Callers then refuse the write with a message asking for a
currency. Nothing defaults to a particular market's money: a wrong currency is
a silent pricing bug, not a recoverable one.

## Testing

- `npm test` — offline unit tests (no network, no credentials), including a release guard that package.json, manifest.json and the lockfile carry the same version.
- `node test/replay.test.mjs` (part of `npm test`) — plans a full shopping list against **recorded catalogs** in three markets, with global `fetch` disabled so a pass can't depend on Wolt being up. Covers store racing, in-venue matching, catalog language, currency resolution and basket assembly. Cassettes are recorded by `node test/record-cassette.mjs`; recording refuses any non-catalog endpoint, so a fixture can never contain account, order or auth traffic. Both the recorder and the test drive the same flow (`test/plan-flow.mjs`), so they cannot silently diverge.
- `node test/mcp.live.mjs` — lower-level live check of the lib layer directly (refresh → search → basket write → merge/persist verification → cleanup), bypassing the MCP protocol. Needs real credentials and writes a temporary basket to your account.
- `node mcp/test/tools.live.mjs` — drives every tool through a real stdio MCP client against a live account. Cart tests use a temporary basket and clean up; favorites tests are self-reversing; `set_wolt_token` round-trips the tokens already on disk rather than writing a dummy. A coverage guard compares the tools actually called against `listTools()` and fails the run on any gap, so a newly added tool can't go untested. Only `login_via_chrome` is skipped, being interactive.

- `node mcp/test/purchase-payload.test.mjs` (part of `npm test`) — builds preview and purchase items from recorded `assortment/items` answers (Wolt Market Ramat HaSharon and a Tel Aviv restaurant, in `test/fixtures/purchase/`) and checks them field by field against the web client's shape. Then it drives prepare_order/place_order against a stubbed Wolt. A missing category or an item Wolt no longer returns gives no token, and a 424 is reported once and never retried. Nothing reaches a real order endpoint.
- `node mcp/test/boot.test.mjs` (part of `npm test`) — starts the real server over stdio and lists its tools. The rest of the offline suite imports lib modules directly and never loads `server.mjs`, so a broken tool registration would otherwise surface on a user's first call.
- `npm run bench` (`node test/bench.mjs`) — scores match quality against the same recorded catalogs and prints the delta against `test/benchmarks/baseline.json` (`--save` adopts a new baseline). It deliberately does not report coverage, which lies: a run can fill every line while putting tomato pesto where tomatoes belong. It counts **correct** lines and **traps** — lines filled with the wrong thing, which is worse than a missing line because the user is told it's handled. Ground truth is per-market accept/reject name patterns, and each market scores against a pinned store so a matching change is measured on a fixed catalog rather than on whichever shop won that minute's race.

- `npm run timing` (`node mcp/test/timing.mjs`) — live latency of the main tools through a real MCP client, no login needed. Current shape: a 5-ingredient `plan_cart` is ~9 s, a 10-ingredient one ~20 s, because a plan costs roughly *stores raced × ingredients* in-venue searches and Wolt answers each in ~1–3 s. Our own rate limiter is a minor term — loosening it from 6 concurrent/80 ms to 12/30 ms moved a 10-line plan by about 12%.

CI (`.github/workflows/test.yml`) runs the offline suite and `node test/bench.mjs --check` on Node 22 and 24 for every push and pull request. The benchmark check fails the build if the overall score drops, if traps rise, or if any wrong pick goes unflagged — improving is free, regressing takes a deliberate `--save` and a committed baseline.

Release steps (version bump, `.mcpb` build, publish, post-publish verification) live in [releasing.md](releasing.md).

## Known limitations

- Unofficial private APIs: they can change without notice.
- Restaurant menus vary by hour — item ids fetched earlier may be unavailable later.
- Weighted-item support is grocery-focused; unusual unit formats fall back to 1 kg.
- Multi-day behavior of the shared browser/MCP refresh chain is still being observed.
