// Headless email login against a stubbed Wolt: the requests match what
// wolt.com's own login modal sends, tokens land in the store, and no error
// message ever carries the link, token or code.
import assert from "node:assert";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "wolt-email-login-"));
process.env.WOLT_STATE_DIR = dir;
delete process.env.WOLT_BEARER_TOKEN;
delete process.env.WOLT_REFRESH_TOKEN;

const { startEmailLogin, finishEmailLogin, extractLoginToken, EMAIL_LOGIN_URL, ACCESS_TOKEN_URL } = await import("../mcp/lib/email-login.js");

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let seen;
const stub = (res) => async (url, init) => { seen = { url, init }; return typeof res === "function" ? res() : res; };

// --- login_start ---
let r = await startEmailLogin("  avi@example.com ", { fetchImpl: stub(reply(200, { email_hash: "x", includes_code: false })) });
assert.deepEqual(r, { emailSent: true, includesCode: false });
assert.equal(seen.url, EMAIL_LOGIN_URL);
assert.equal(seen.init.method, "POST");
assert.deepEqual(JSON.parse(seen.init.body), { email: "avi@example.com", audience: "wolt-com" });
assert.equal(seen.init.headers["content-type"], "application/json");

await assert.rejects(() => startEmailLogin("not-an-email", { fetchImpl: stub(reply(200, {})) }), /email address/);
await assert.rejects(() => startEmailLogin("a@b.co", { fetchImpl: stub(reply(429, {})) }), /rate-limiting/);
await assert.rejects(() => startEmailLogin("a@b.co", { fetchImpl: stub(reply(400, { error: "bad_request", msg: "a@b.co" })) }),
  (e) => /HTTP 400 \(bad_request\)/.test(e.message) && !e.message.includes("a@b.co"));

// --- token extraction ---
const TOKEN = "eyJmYWtlIjoibWFnaWMtbGluay10b2tlbiJ9.abcdef";
const LINK = `https://wolt.com/en/me/magic_login?email=avi%40example.com&token=${encodeURIComponent(TOKEN)}&new_user=false`;
assert.equal(extractLoginToken(LINK), TOKEN);
assert.equal(extractLoginToken(`  ${LINK}\n`), TOKEN);
assert.equal(extractLoginToken(`/en/me/magic_login?token=${TOKEN}`), TOKEN);
assert.equal(extractLoginToken(TOKEN), TOKEN, "bare token");
assert.equal(extractLoginToken("https://wolt.com/en/me/magic_login"), null);
assert.equal(extractLoginToken("123456"), null);
assert.equal(extractLoginToken(""), null);

// --- login_finish ---
const exp = Math.floor(Date.now() / 1000) + 1800;
const access = ["e30", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "sig"].join(".");
const state = await finishEmailLogin(LINK, { fetchImpl: stub(reply(200, { access_token: access, refresh_token: "refresh-1", expires_in: 1800 })) });
assert.equal(seen.url, ACCESS_TOKEN_URL);
assert.equal(seen.init.method, "POST");
assert.equal(seen.init.headers["content-type"], "application/x-www-form-urlencoded");
const form = new URLSearchParams(String(seen.init.body));
assert.equal(form.get("grant_type"), "email_login");
assert.equal(form.get("token"), TOKEN);
assert.equal(form.get("audience"), "wolt-com");
assert.equal(state.accessTokenStored, true);
assert.equal(state.refreshTokenStored, true);
const stored = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"));
assert.equal(stored.accessToken, access);
assert.equal(stored.refreshToken, "refresh-1");
assert.equal(statSync(join(dir, "tokens.json")).mode & 0o777, 0o600);
assert(!JSON.stringify(state).includes("refresh-1"), "tool result must not echo tokens");

// Spent/expired link: actionable, and nothing secret in the message.
const noLeak = (e) => !e.message.includes(TOKEN) && !e.message.includes("avi@example.com");
await assert.rejects(() => finishEmailLogin(LINK, { fetchImpl: stub(reply(401, { error: "invalid_grant", token: TOKEN })) }),
  (e) => /expired/.test(e.message) && /login_start/.test(e.message) && noLeak(e));
// Wolt wants an extra confirmation step.
await assert.rejects(() => finishEmailLogin(LINK, { fetchImpl: stub(reply(403, { error_code: 130, access_confirmation_token: "act" })) }),
  (e) => /confirmation/.test(e.message) && /set_wolt_token/.test(e.message) && noLeak(e));
await assert.rejects(() => finishEmailLogin(LINK, { fetchImpl: stub(reply(200, {})) }), /no tokens/);
// Inputs with no token never reach Wolt.
seen = null;
await assert.rejects(() => finishEmailLogin("483920", { fetchImpl: stub(reply(200, {})) }), (e) => /numeric code/.test(e.message) && !e.message.includes("483920"));
await assert.rejects(() => finishEmailLogin("https://click.mail.example/abc", { fetchImpl: stub(reply(200, {})) }), /No login token found/);
assert.equal(seen, null);

console.log("email-login.test.mjs: start, finish and error paths hold");
