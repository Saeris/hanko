/**
 * One hanko server, shared by every endpoint.
 *
 * A module-level singleton is correct for a demo on a single Node process and
 * WRONG for more than one: `MemoryDeviceGrantStore`
 * dies with the process and is not shared between instances. Swap in
 * `KvDeviceGrantStore` over Redis or a Durable Object there, or your own store
 * — that is the whole point of the store interface.
 */

import { HankoServer } from "@saeris/hanko";
import type {
  ClientDescription,
  DeviceAuthorizationResponse
} from "@saeris/hanko";
import { forwardedOrigin } from "@saeris/hanko/handlers";
import type { AstroCookies } from "astro";
import { MemoryDeviceGrantStore } from "@saeris/hanko/stores/memory";
import { touchSession } from "./sessions.js";

/** Cookie holding this browser's in-flight grant. */
const GRANT_COOKIE = `hanko_demo_grant`;

/**
 * The approval page, at the address this request came in on.
 *
 * What lets the same running server show a correct QR on localhost, through a tunnel, and behind a LAN hostname, without a restart or an environment variable. It believes `x-forwarded-host`, which is only sound because the demo always sits behind something that sets it: Portless, ngrok, or Vercel. A deployment with one known origin should configure `verificationUri` on the server instead, where no request can change it.
 */
export const approvalPageFor = (request: Request): string =>
  `${forwardedOrigin(request)}/link`;

/** The clients this server knows. A real one reads them from a database, or from the metadata document an atproto client id points at. */
const CLIENTS = new Map<string, ClientDescription>([
  [`demo-tv`, { name: `Hanko demo TV` }]
]);

export const describeClient = (clientId: string): ClientDescription | null =>
  CLIENTS.get(clientId) ?? null;

export const hanko = new HankoServer({
  store: new MemoryDeviceGrantStore(),
  // Short for a demo, so expiry is observable without waiting out the library's
  // default of ten minutes.
  expiresInSeconds: 300,
  intervalSeconds: 2,
  hooks: {
    // Visible in the terminal running `astro dev`, so the flow can be followed
    // across three devices without a debugger attached to any of them.
    onTransition: (from, to, grant): void => {
      // oxlint-disable-next-line no-console -- the demo logs transitions to the `astro dev` terminal on purpose (see above); it has no logger
      console.log(`[hanko] ${grant.user_code}: ${from} → ${to}`);
    }
  }
});

/** Cookie holding this browser's session token. */
export const SESSION_COOKIE = `hanko_demo_session`;

/**
 * Who is making this request.
 *
 * Whatever this returns becomes the identity a device is signed in as, so it
 * is the trust boundary of the entire flow — never read it from the request
 * body, which the client controls.
 *
 * Resolved through the session STORE rather than trusting the cookie's
 * contents. That is what makes revocation real: sign a browser out from the
 * device list and its very next request stops resolving, because the token it
 * presents is no longer there.
 */
export const authenticate = (request: Request): string | null => {
  const cookie = request.headers.get(`cookie`) ?? ``;
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`, `u`).exec(cookie);
  const token = match?.[1];
  if (token === undefined) return null;

  const session = touchSession(decodeURIComponent(token));
  return session?.subject ?? null;
};

/** This request's session token, for marking which row is "this device". */
export const sessionToken = (request: Request): string | undefined => {
  const cookie = request.headers.get(`cookie`) ?? ``;
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`, `u`).exec(cookie);
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
};

const isGrant = (value: unknown): value is DeviceAuthorizationResponse =>
  typeof value === `object` &&
  value !== null &&
  `device_code` in value &&
  typeof value.device_code === `string` &&
  `user_code` in value &&
  typeof value.user_code === `string`;

/** Parse the grant cookie, tolerating anything that is not a grant. */
const readGrantCookie = (
  raw: string | undefined
): DeviceAuthorizationResponse | undefined => {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isGrant(parsed) ? parsed : undefined;
  } catch {
    // Not JSON at all. Treated the same as absent.
    return undefined;
  }
};

/**
 * Reuse this browser's grant across reloads, or create one.
 *
 * A page render must not be a side effect. Minting a grant per request means a
 * refresh — or a second tab, or a phone opening the same screen — silently
 * replaces the code someone is halfway through typing, while the old grant
 * stays live. Two valid codes then disagree about which is "the" code, and the
 * phone reports the one on the TV as invalid.
 *
 * Keyed by a cookie because that is what identifies a BROWSER, which is what a
 * TV screen is. Falls through to a new grant once the old one is spent or
 * expired, so a completed sign-in does not pin a dead code forever.
 */
export const resumeOrCreateGrant = async ({
  cookies,
  clientId,
  verificationUri
}: {
  cookies: AstroCookies;
  clientId: string;
  verificationUri: string;
}): Promise<DeviceAuthorizationResponse> => {
  // Validated rather than asserted: a cookie is client-controlled, and a
  // half-shaped value here would fail deep inside the render instead of at the
  // boundary. Nothing security-sensitive rests on it — the store is still the
  // authority on whether the grant is live — but a crash is a worse outcome
  // than minting a fresh code.
  const existing = readGrantCookie(cookies.get(GRANT_COOKIE)?.value);

  if (existing !== undefined) {
    // Trust the store, not the cookie: the grant may have been approved,
    // denied, or aged out since this browser last loaded the page.
    const live = await hanko.lookup(existing.user_code);
    // The time left, not the time it started with: the screen counts from here.
    if (live) return { ...existing, expires_in: live.expiresInSeconds };
  }

  const grant = await hanko.requestAuthorization({ clientId, verificationUri });
  cookies.set(GRANT_COOKIE, JSON.stringify(grant), {
    path: `/`,
    httpOnly: true,
    sameSite: `lax`,
    // Matches the grant's own lifetime. A cookie outliving its grant would
    // just mean one wasted lookup, but expiring first would mint a duplicate.
    maxAge: grant.expires_in
  });
  return grant;
};

/**
 * Display name for a subject.
 *
 * The approving page stores the handle in its session cookie, so what reaches
 * `createSession` is already human-readable. Kept as a seam because a real app
 * carries the DID as its subject and resolves the handle for display —
 * handles change, DIDs do not.
 */
export const subjectHandle = (subject: string): string => subject;

/**
 * Reject a state-changing request that did not come from our own page.
 *
 * This is what actually protects approval, and it is what the httpOnly cookie
 * cannot do alone: a cookie proves the request came from your browser, not
 * that it came from your page. `SameSite=Lax` blocks the classic cross-site
 * form POST, and this closes the rest.
 *
 * Astro's built-in `checkOrigin` is off for this app, because the RFC 8628
 * device endpoints are machine-to-machine and legitimately send no Origin at
 * all. Turning it off globally to accommodate them removed the protection from
 * the endpoints that DO need it, so it is reapplied here, per route.
 */
export const sameOrigin = (request: Request): boolean => {
  const origin = request.headers.get(`origin`);
  // No Origin header at all: not a browser-initiated cross-site request. Every
  // modern browser sends it on POST, so this is a non-browser client.
  if (origin === null) return true;

  return origin === forwardedOrigin(request);
};
