# wolt-mcp

**Use Wolt from your favorite AI tool.** An open-source MCP server that lets Claude Desktop, Claude Code, Cursor, or any MCP client search Wolt, plan a grocery cart from a recipe, browse restaurant menus, and fill your Wolt basket — then check out on wolt.com yourself, or confirm an exact quote and let it pay with the payment method already saved on your account. **Nothing is ordered or paid without your explicit confirmation of that quote** — see [Ordering and the safety flow](#ordering-and-the-safety-flow).

> "Add the ingredients for carbonara to my cart" · "Order my usual from that burger place" · "What's good and open near me right now?" · "How much will my basket cost with delivery?"

![Demo: Claude plans 4 high-protein dinners, fills a Wolt grocery cart at one store via wolt-mcp, and shows a checkout preview with the real total](docs/wolt-mcp-demo.gif)

## Install

**Claude Desktop** — download the `.mcpb` bundle from [Releases](../../releases/latest) and double-click it.

**Claude Code** — `claude mcp add wolt-mcp -- npx -y wolt-mcp`

**Other MCP clients** — stdio config `{ "command": "npx", "args": ["-y", "wolt-mcp"] }`, or clone this repo, `cd mcp && npm install`, and point your client at `mcp/server.mjs`.

Requires Node 22+.

Then in chat: *"Connect my Wolt account"* (a browser window opens in a separate profile; log in) → *"use my saved Wolt address"* → shop. Login needs a Chromium-based browser (Chrome, Edge, Brave, Chromium); Firefox/Safari users paste a token instead.

Full walkthrough in [docs/setup.md](docs/setup.md); internals in [docs/architecture.md](docs/architecture.md).

## Server mode

The same tools over MCP streamable HTTP, for running on a server or in a container instead of next to your MCP client.

```sh
cp env.example .env          # set WOLT_MCP_TOKEN (e.g. openssl rand -hex 32)
docker compose up -d --build # service "woltapi", state in the wolt-state volume
```

Without Docker: `cd mcp && npm ci && WOLT_MCP_TOKEN=… node server-http.mjs`.

- **Endpoint:** `POST http://<host>:8000/mcp` (`PORT` overrides 8000), stateless. Every request needs `Authorization: Bearer $WOLT_MCP_TOKEN`, or it gets a 401; the server won't start without the token. `GET /health` returns 200 with no auth.
- **No host port** in `docker-compose.yml`: reach it from a reverse proxy or client on the same Docker network at `http://woltapi:8000/mcp`. Put TLS in front of it before exposing it anywhere.
- **Environment** (`env.example`): `WOLT_MCP_TOKEN`, `WOLT_STATE_DIR` (`/data` in the image, holds `tokens.json` and `config.json`, both mode 600), and optionally `WOLT_LAT` / `WOLT_LON` as the default delivery location.
- **Login by email**, since there's no browser to open: *"Connect my Wolt account, my email is …"* → `login_start` makes Wolt send its usual login email → copy the **Log in** link from it without opening it → the model passes it to `login_finish`, which exchanges it for tokens and stores them. They auto-renew after that. `set_wolt_token` still works as a fallback, for example when Wolt asks for an extra SMS confirmation that can't be completed headlessly. `login_via_chrome` isn't offered in this mode.
- **Location** comes only from `set_location`, `use_saved_address` or `WOLT_LAT`/`WOLT_LON`. The IP estimate is off, because a server's IP says where the datacenter is, not where you are.
- **Ordering** works the same as in stdio mode: only through `prepare_order` → your confirmation → `place_order`, described below. Confirm tokens live in the server process's memory, so a restart voids every outstanding quote.

Login links, codes and tokens are never logged.

## Ordering and the safety flow

`place_order` **spends real money.** It is built so that a model can't do that on its own, by mistake, twice, or for a different basket than the one you agreed to:

1. **`prepare_order`** reads your basket at one venue and prices it the way it would really be bought. It returns the items and quantities, subtotal, delivery fee, service fee, tip, total, the delivery address, the payment method **already saved** on your Wolt account (its label and last 4 digits, nothing more) and the ETA, plus a `confirmToken`. It places nothing. Optional: `tip` (minor units) and `delivery_time` (ISO 8601) for a scheduled order.
2. **You confirm.** The model shows you that quote and asks. The `place_order` tool description tells it to call only after you explicitly confirmed this exact quote.
3. **`place_order(confirm_token)`** takes the token and nothing else. Before anything goes to Wolt it checks:
   - the token exists: no token, a mistyped or altered one, or one from before a restart is refused;
   - it hasn't been used: each token works once, and it is spent before the request, so a failure needs a new quote and a new confirmation rather than a silent retry;
   - it is less than **10 minutes** old;
   - the quote still matches: the token is bound to a SHA-256 hash of everything in step 1. `place_order` rebuilds the quote from Wolt, and if the basket, any price, the total, the address, the payment method, the tip or the delivery time changed, nothing is sent and it tells you what changed.

   Only then does it send **one** purchase request, without retries. It carries Wolt's per-attempt idempotency nonce, names the saved payment method by its id, and returns the order id and status. If Wolt asks for extra authorization (3-D Secure), you finish that in the Wolt app.
4. **`get_active_orders`** and **`get_order_status(order_id)`** report the purchase id (the same one `get_order_history` shows), status, courier stage, venue, delivery method (delivery/takeaway), `total` (the whole order) and `chargedToYou` (what you paid; your share of a group order) and the ETA from Wolt's live tracking. When Wolt has no ETA (not accepted yet, scheduled, finished, or tracking unreachable), `etaNote` says which.

Hard limits: no tool adds, types or stores a card, and no tool takes card details. Orders go only to one of your **saved** Wolt addresses (the one your location is set to with `use_saved_address`) and are charged only to your **default saved** payment method. You add or change cards on wolt.com yourself.

Tests (`npm test`, mocked HTTP, no network):
- `mcp/test/place-order.test.mjs`: missing, tampered, expired, used and mismatched tokens send no order request; a valid token sends exactly one; a failed one is never resent; no tool's input schema has a card-number or CVV field.
- `mcp/test/no-order.test.mjs`: calls every tool, including `place_order` with a bogus token, and fails if any request reaches an order or payment endpoint. The purchase URL is allowed in `mcp/lib/order.js` and nowhere else.

## What it does

35 tools across:

- **Find** — grocery products, restaurant dishes, venues, a filtered "what's good and open near me" ranking, the discovery feed, and item lookup by name or wolt.com URL.
- **Browse** — venue details and opening hours, category trees, full menus (including large grocery catalogs), and dish option groups with required/conditional choices.
- **Cart** — recipe → single-store plan, merge-safe basket writes with dish options, line editing, and a checkout preview showing your real total including delivery and fees.
- **Order** — `prepare_order` / `place_order` (pay with your saved method, behind the confirm-token flow above), `get_active_orders`, `get_order_status`.
- **Account** — saved addresses, order history (so "order my usual" works), favorites, payment methods, geocoding.

## How it works

Wolt's own web-client APIs, spoken politely: search is unauthenticated; account actions use a refresh-token chain harvested once from your logged-in browser session and auto-renewed forever. Tokens live only on your machine (`~/.wolt-mcp/`, mode 600) and are sent nowhere except wolt.com.

Every tool above has been exercised against a live account — token refresh, basket writes verified to persist server-side, dish options, checkout totals, order history — except the ordering tools: their endpoints and payload were read off wolt.com's own web client and are covered by mocked tests, and the first live check of them is still to come.

## Status & disclaimers

Early but working — **unofficial**, built on private consumer APIs that can change without notice. Personal use; it pays only after you confirm an exact quote, and only with a payment method you saved on Wolt yourself. MIT license.

**Automating access may violate Wolt's Terms of Service.** You run this against your own account, at your own risk, and Wolt could restrict or block that account. This project places an order only through the confirm-token flow above, and backs off when Wolt asks it to — but that is a design choice, not permission.

Your credentials go nowhere but wolt.com. The one other outbound call is geocoding: if you ask it to look up an address by name (`resolve_address`), that address text — and nothing else, no token, no account data — is sent to OpenStreetMap's Nominatim service. Everything else talks only to wolt.com.

Not affiliated with, endorsed by, or sponsored by Wolt. Wolt is a trademark of Wolt Enterprises Oy.
