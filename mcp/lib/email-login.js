// Headless Wolt login by email — the same two steps wolt.com's own login modal
// runs, so it works on a server with no browser.
//
//   1. POST authentication.wolt.com/v3/users/email_login {email, audience}
//      makes Wolt send its usual "log in to Wolt" email. Live-checked from a
//      server: answered 200 without the h-captcha-response header the web
//      modal attaches.
//   2. The email's magic link lands on wolt.com/<lang>/me/magic_login?email=…
//      &token=…; the web app exchanges that token at the same wauth2
//      access_token endpoint the refresh chain uses, with
//      grant_type=email_login. The response is a normal access/refresh pair,
//      stored exactly like a set_wolt_token paste.
//
// Codes, links and tokens are secrets: nothing here logs them, and errors carry
// Wolt's status and error label only, never a request or response body.
import { woltHeaders } from "./headers.js";
import { setTokens, describeTokens } from "./auth.js";

export const EMAIL_LOGIN_URL = "https://authentication.wolt.com/v3/users/email_login";
export const ACCESS_TOKEN_URL = "https://authentication.wolt.com/v1/wauth2/access_token";
const AUDIENCE = "wolt-com";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Wolt answers failures with a JSON body like {error, error_code, msg}. Only
// those labels go into the message — the body may echo what was sent.
async function failure(res, what) {
  let label = "";
  try {
    const j = await res.json();
    label = [j?.error, j?.error_code != null ? `code ${j.error_code}` : null].filter(Boolean).join(", ");
  } catch (e) { /* not JSON */ }
  const err = new Error(`${what} failed: HTTP ${res.status}${label ? ` (${label})` : ""}`);
  err.status = res.status;
  return err;
}

export async function startEmailLogin(email, { fetchImpl = fetch } = {}) {
  email = String(email ?? "").trim();
  if (!EMAIL_RE.test(email)) throw new Error("That doesn't look like an email address.");
  const res = await fetchImpl(EMAIL_LOGIN_URL, {
    method: "POST",
    headers: woltHeaders({ json: true }),
    body: JSON.stringify({ email, audience: AUDIENCE })
  });
  if (res.status === 429) throw new Error("Wolt is rate-limiting login emails. Wait a few minutes before asking for another one.");
  if (!res.ok) throw await failure(res, "sending the login email");
  let j = {};
  try { j = await res.json(); } catch (e) {}
  return { emailSent: true, includesCode: j?.includes_code === true };
}

// Pull the one-time login token out of whatever the user pasted: the magic link
// itself, the link with its query string only, or the bare token.
export function extractLoginToken(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw) || raw.includes("token=")) {
    let params;
    try { params = new URL(raw, "https://wolt.com").searchParams; } catch (e) { return null; }
    return params.get("token") || params.get("magic_token") || null;
  }
  // A bare token: long, no whitespace. Short all-digit strings are codes, which
  // the web flow has no exchange for — handled by the caller.
  if (/^\S{16,}$/.test(raw) && !/^\d+$/.test(raw)) return raw;
  return null;
}

export async function finishEmailLogin(codeOrLink, { fetchImpl = fetch } = {}) {
  const raw = String(codeOrLink ?? "").trim();
  const token = extractLoginToken(raw);
  if (!token) {
    if (/^\d{4,8}$/.test(raw)) {
      throw new Error("That looks like a numeric code. wolt.com logs in through the link in the email, and only that link can be exchanged here: copy the \"Log in\" button's link address from the email (don't open it) and pass it to login_finish.");
    }
    throw new Error("No login token found. Pass the link from the Wolt login email (it contains /me/magic_login?…&token=…), copied without opening it. If the email client wrapped it in a tracking redirect, open it and copy the wolt.com address it lands on instead.");
  }
  const res = await fetchImpl(ACCESS_TOKEN_URL, {
    method: "POST",
    headers: { ...woltHeaders(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "email_login", token, audience: AUDIENCE })
  });
  if (!res.ok) {
    let j = null;
    try { j = await res.clone().json(); } catch (e) {}
    // error_code 130: Wolt wants an extra confirmation (SMS to the account's
    // phone) before it trusts a new device — the web app shows its own screen
    // for that, which has no headless equivalent.
    if (j?.error_code === 130 || j?.access_confirmation_token) {
      throw new Error("Wolt asked for an extra account confirmation (usually an SMS to the account's phone) before trusting this login, which can't be completed headlessly. Log in once on wolt.com and paste a refresh token with set_wolt_token instead.");
    }
    if (res.status === 400 || res.status === 401 || res.status === 404) {
      const err = await failure(res, "exchanging the login link");
      err.message += " — the link was already used or has expired. Run login_start again for a fresh email.";
      throw err;
    }
    throw await failure(res, "exchanging the login link");
  }
  let j;
  try { j = await res.json(); } catch (e) { throw new Error("Wolt's login response wasn't JSON."); }
  const access = j?.access_token || j?.accessToken;
  const refresh = j?.refresh_token || j?.refreshToken;
  if (!access && !refresh) throw new Error("Wolt's login response carried no tokens.");
  setTokens({ accessToken: access, refreshToken: refresh });
  return describeTokens();
}
