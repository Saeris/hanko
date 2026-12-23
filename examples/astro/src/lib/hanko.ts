/**
 * One hanko server, shared by every endpoint.
 *
 * A module-level singleton is correct for a demo on a single Node process and
 * WRONG for more than one: `MemoryDeviceGrantStore`
 * dies with the process and is not shared between instances. Swap in
 * `KvDeviceGrantStore` over Redis or a Durable Object there, or your own store
 * — that is the whole point of the store interface.
 */

import { HankoServer, buildApprovalUrl } from "@saeris/hanko";
import type {
  ClientDescription,
  DeviceAuthorizationResponse
} from "@saeris/hanko";
import { forwardedOrigin } from "@saeris/hanko/handlers";
import type { AstroCookies } from "astro";
import { MemoryDeviceGrantStore } from "@saeris/hanko/stores/memory";
import { handleFor, touchSession } from "./sessions.js";

/** Cookie holding the device code of this browser's in-flight grant. */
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

/** One cookie's value, or `undefined` when it is missing or was not encoded properly. */
const readCookie = (request: Request, name: string): string | undefined => {
  const prefix = `${name}=`;
  const value = (request.headers.get(`cookie`) ?? ``)
    .split(`;`)
    .map((pair) => pair.trim())
    .find((pair) => pair.startsWith(prefix))
    ?.slice(prefix.length);
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    // Not something this app wrote. The same as not being there.
    return undefined;
  }
};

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
export const authenticate = (request: Request): string | null =>
  touchSession(readCookie(request, SESSION_COOKIE))?.subject ?? null;

/** This request's session token, for marking which row is "this device". */
export const sessionToken = (request: Request): string | undefined =>
  readCookie(request, SESSION_COOKIE);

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
  verificationUri,
  secure
}: {
  cookies: AstroCookies;
  clientId: string;
  verificationUri: string;
  /** Whether the browser reached this page over HTTPS. */
  secure: boolean;
}): Promise<DeviceAuthorizationResponse> => {
  // Only the device code, because that is the one thing a stranger cannot guess. The browser can put anything in this cookie, so whatever the page reads from it has to be proof in itself. A user code is not: looking one up here would tell anybody whether a guess was right, with no sign-in and no limit.
  const deviceCode = cookies.get(GRANT_COOKIE)?.value;
  const existing = deviceCode ? await hanko.peek(deviceCode) : null;

  // Only while it is waiting: the grant may have been approved, denied, or aged out since this browser last loaded the page. `peek` and not `poll`, which would collect an approval that the script on this page is about to ask for.
  if (deviceCode && existing?.status === `pending`) {
    return {
      device_code: deviceCode,
      user_code: existing.userCode,
      verification_uri: verificationUri,
      verification_uri_complete: buildApprovalUrl(existing.userCode, {
        origin: verificationUri
      }),
      // The time left, not the time it started with: the screen counts from here.
      expires_in: existing.expiresInSeconds,
      interval: existing.interval
    };
  }

  const grant = await hanko.requestAuthorization({ clientId, verificationUri });
  cookies.set(GRANT_COOKIE, grant.device_code, {
    path: `/`,
    // Whoever holds this collects the approval.
    httpOnly: true,
    secure,
    sameSite: `lax`,
    // Matches the grant's own lifetime. A cookie outliving its grant would
    // just mean one wasted read, but expiring first would mint a duplicate.
    maxAge: grant.expires_in
  });
  return grant;
};

/**
 * Display name for a subject.
 *
 * The subject is the DID, because handles change hands and DIDs do not. A real app resolves the current handle from it. This one remembers the handle that was typed at sign-in.
 */
export const subjectHandle = (subject: string): string => handleFor(subject);

/**
 * The origin people use to reach this app.
 *
 * Set `PUBLIC_ORIGIN` wherever it is known, which is every real deployment. Without it, this is the address Astro says the request came in on, which believes a proxy only for the hosts in `security.allowedDomains`. Either way it is not `forwardedOrigin`, which takes the caller's word and so must not decide anything.
 */
export const publicOrigin = (url: URL): string => {
  const configured = process.env.PUBLIC_ORIGIN;
  return configured ? new URL(configured).origin : url.origin;
};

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
 * the endpoints that DO need it, so it is reapplied here, on every route that
 * changes something for whoever is signed in.
 */
export const sameOrigin = (request: Request, url: URL): boolean => {
  const origin = request.headers.get(`origin`);
  // No Origin header at all: not a browser-initiated cross-site request. Every
  // modern browser sends it on POST, so this is a non-browser client.
  if (origin === null) return true;

  return origin === publicOrigin(url);
};
