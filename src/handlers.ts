/**
 * Request → Response glue for the three endpoints the flow needs.
 *
 * Built on the WinterTC `Request`/`Response` pair, so the same handlers run on
 * Cloudflare Workers, Vercel Functions, Deno Deploy, Bun, and Node 18+ without
 * a framework adapter. This is the layer hanko ships so a host app writes
 * routing, not protocol.
 *
 * Stateless by construction: nothing is held between invocations. Every
 * request loads its grant from the store, applies one transition, and writes
 * it back — which is what makes this safe on an edge runtime where the next
 * request may land on a different instance, or on an instance that was frozen
 * mid-flow.
 */

import { appleAppSiteAssociation, digitalAssetLinks } from "./linking.js";
import { InvalidApprovalError } from "./server.js";
import type { Approval, ApproveResult, HankoServer } from "./server.js";
import { DEVICE_CODE_GRANT_TYPE } from "./types.js";
import type { ClientDescription } from "./types.js";

/** JSON with a status. Kept local so nothing imports a framework helper. */
const json = (body: unknown, status = 200): Response =>
  // oxlint-disable-next-line unicorn/prefer-response-static-json -- `body` can be the consumer's `createSession` result, typed `unknown`; Response.json throws where JSON.stringify returns undefined (an empty body), so the swap would change the token endpoint's behaviour
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": `application/json`,
      // These are one-shot auth responses. A cached `authorization_pending`
      // served to a later poll would stall the device until expiry.
      "cache-control": `no-store`
    }
  });

type Params = Partial<Record<string, string>>;

/** The most a request body may hold. Room for a form with a few choices in it; nothing in the protocol comes near. */
const MAX_BODY_BYTES = 65_536;

/** Client ids can be URLs, and this is as long as those are expected to work. */
const MAX_CLIENT_ID_LENGTH = 2048;

const MAX_SCOPE_LENGTH = 4096;

/** Read a body as text, or `null` once it turns out to be larger than allowed. The rest is not read. */
const readText = async (request: Request): Promise<string | null> => {
  // Only a claim, so it can refuse a request but not vouch for one.
  if (Number(request.headers.get(`content-length`)) > MAX_BODY_BYTES) {
    return null;
  }
  if (!request.body) return ``;

  const decoder = new TextDecoder();
  let text = ``;
  let size = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};

/**
 * Collect parameters, or `null` when one is given twice.
 *
 * RFC 6749 §3.1 and §3.2 forbid repeats, because two readers of one request can disagree about which counts. One sent without a value is left out, as RFC 8628 §3.1 requires, but still counts as given.
 */
const singleParams = (entries: URLSearchParams): Params | null => {
  const names = [...entries.keys()];
  if (new Set(names).size !== names.length) return null;
  return Object.fromEntries([...entries].filter(([, value]) => value !== ``));
};

/** How many members a JSON object of scalars was written with. `JSON.parse` keeps only the last of any that repeat. */
const countMembers = (text: string): number =>
  [...text.matchAll(/"(?:[^"\\]|\\.)*"\s*(?<colon>:?)/gu)].filter(
    (match) => match.groups?.colon === `:`
  ).length;

/**
 * Parse a JSON body into string parameters, or `null` when it is not an object of scalars.
 *
 * Numbers and booleans are stringified, so `approved: true` reads like its form equivalent. Arrays and objects are refused because stringifying them invents values: `String(["true"])` is `"true"`. So is a member given twice, like a repeated form parameter. A `null` or empty member counts as omitted.
 */
const parseJsonParams = (text: string): Params | null => {
  const body: unknown = JSON.parse(text);
  if (typeof body !== `object` || body === null || Array.isArray(body)) {
    return null;
  }

  const params: Params = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === null || value === ``) continue;
    if (typeof value === `object`) return null;
    params[key] = String(value);
  }
  // Last, because counting relies on there being nothing nested.
  return countMembers(text) === Object.keys(body).length ? params : null;
};

/**
 * Read parameters from a form body or JSON.
 *
 * RFC 8628 specifies form encoding, but hosts routinely post JSON from their
 * own front end, and rejecting that would be pedantry rather than security.
 *
 * Returns `null` for a body that is unreadable, too large, not valid for its content type, or of any other type, or that repeats a parameter, so each endpoint answers in its own error shape instead of throwing. An empty non-JSON body is no parameters whatever its type, because a device may send none.
 */
const readParams = async (request: Request): Promise<Params | null> => {
  const [mediaType] = (request.headers.get(`content-type`) ?? ``).split(`;`);
  const type = mediaType.trim().toLowerCase();

  try {
    const text = await readText(request);
    if (text === null) return null;
    if (type === `application/json`) return parseJsonParams(text);
    if (text === ``) return {};
    if (type !== `application/x-www-form-urlencoded`) return null;

    // `URLSearchParams` over `request.formData()`: the spec sends
    // `application/x-www-form-urlencoded`, which this parses exactly, while
    // `formData()` drags in multipart handling that is both deprecated on the
    // server and useless here — no field in this protocol is a file.
    return singleParams(new URLSearchParams(text));
  } catch {
    return null;
  }
};

/**
 * Decides whether this approver may try another code. Return `false` to answer 429.
 *
 * RFC 8628 §5.1 counts on attempts being limited, because the code is short enough to guess. hanko does not ship a limiter: a useful one needs storage shared by every instance, which this library should not assume.
 *
 * Count per `subject`. They are authenticated, so guessing costs them their allowance rather than a header they can change, and a venue whose phones all share one address does not lock itself out. Do not count per code: every guess is a different one, so nobody would ever reach the limit.
 *
 * Called once for looking a code up and once for deciding it, so an ordinary approval spends two.
 */
export type RateLimiter = (context: {
  request: Request;
  /** The approver, as returned by `authenticate`. */
  subject: string;
}) => Promise<boolean> | boolean;

export interface HandlerOptions<T = unknown> {
  server: HankoServer<T>;
  /**
   * Identify the approving user from their session.
   *
   * The trust boundary of the whole flow: whatever this returns becomes the
   * `subject` the device is signed in as. Read it from YOUR session — never
   * from the request body, which the client controls.
   *
   * Return `null` when unauthenticated, and the approval endpoint answers 401. Anything else that is not a non-empty string gets the same answer.
   *
   * An error thrown here, or by any other function you pass in, is not caught: it rejects the handler, and your framework answers for it. Nothing has been decided at that point.
   */
  authenticate: (request: Request) => Promise<string | null> | string | null;
  /**
   * Limit attempts at the approval endpoint. See {@link RateLimiter}.
   *
   * Required, so that going without is a decision someone can see. Pass `false` when something in front of this endpoint already limits it.
   */
  rateLimit: RateLimiter | false;
  /**
   * Describe a client for the approval page, from wherever you keep them: a table, or the client's own metadata document. Return `null` for one you do not know.
   *
   * The result is added to the approval `GET` as `client_name`, `client_uri` and `logo_uri`, the names RFC 7591 §2 gives them. When the text comes from the client, it can claim to be anyone, so show the `client_id` next to it.
   */
  describeClient?: (
    clientId: string
  ) => Promise<ClientDescription | null> | ClientDescription | null;
  /**
   * What this approval carries to the device, as the `data` of `approve`. Called only when the user approves.
   *
   * `params` is the submitted form, which the client controls: use it to learn which venue or profile the user picked, and check that `subject` may grant it. The server's `parseApproval` validates the shape, and a value it refuses answers 400 without spending the code.
   */
  approvalData?: (context: {
    request: Request;
    subject: string;
    /** One value each: a request that repeats a parameter is refused. For a list, send one field and split it. */
    params: Params;
  }) => unknown;
}

/**
 * Public origin of a request that came through a proxy or tunnel you run.
 *
 * Behind one, `request.url` carries the internal address. The proxy puts the one the client used in `x-forwarded-host` and `x-forwarded-proto`, and this reads them, falling back to `request.url` when they are missing or unusable. That goes for each: a proxy that names only the host is taken to speak the scheme the request arrived with, so one that adds TLS has to send `x-forwarded-proto`.
 *
 * Only use it when every request passes through a proxy that OVERWRITES those headers. Anyone can send them, so without such a proxy the caller picks the origin. Never use the result for an authorization decision.
 */
export const forwardedOrigin = (request: Request): string => {
  const { origin: fallback, protocol } = new URL(request.url);

  // A comma-separated list when several proxies chained; the first is the
  // original client-facing host. Each hop appends, so taking the last would
  // give the innermost proxy — the one host guaranteed to be private.
  const first = (header: string): string =>
    request.headers.get(header)?.split(`,`)[0].trim() ?? ``;

  const host = first(`x-forwarded-host`);
  const proto = first(`x-forwarded-proto`) || protocol.replace(`:`, ``);
  if (host === `` || !/^https?$/iu.test(proto)) return fallback;

  try {
    // Through `URL` rather than concatenated, so a path or credentials in the header are dropped.
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return fallback;
  }
};

/**
 * The device-authorization endpoint. `POST /device/authorize`.
 *
 * Unauthenticated: the whole point is that the device has no credentials yet. That also means anyone can fill your store with grants, so limit it per address in front of this handler. A `client_id` over 2048 characters or a `scope` over 4096 is refused.
 *
 * @throws {TypeError} when neither this nor the server has a `verificationUri`.
 */
export const createAuthorizationHandler = ({
  server,
  verificationUri
}: Pick<HandlerOptions, `server`> & {
  /**
   * The approval page's URL, when it is only known per request. Defaults to the server's configured `verificationUri`, which no request can change.
   *
   * For a dev stack or a deployment behind a proxy you control: `(request) => \`\${forwardedOrigin(request)}/link\``. Read {@link forwardedOrigin} first.
   */
  verificationUri?: (request: Request) => string;
}): ((request: Request) => Promise<Response>) => {
  // Checked when the handler is made, so a missing link fails at startup and not on every device.
  if (!verificationUri && server.verificationUri === undefined) {
    throw new TypeError(
      `verificationUri is required: configure it on the server, or pass it here`
    );
  }

  return async (request) => {
    if (request.method !== `POST`) {
      return json({ error: `method_not_allowed` }, 405);
    }

    const params = await readParams(request);
    if (
      params === null ||
      (params.client_id ?? ``).length > MAX_CLIENT_ID_LENGTH ||
      (params.scope ?? ``).length > MAX_SCOPE_LENGTH
    ) {
      return json({ error: `invalid_request` }, 400);
    }

    const grant = await server.requestAuthorization({
      clientId: params.client_id,
      scope: params.scope,
      // Undefined falls through to the server's configured value.
      verificationUri: verificationUri?.(request)
    });
    return json(grant);
  };
};

/**
 * The token endpoint. `POST /device/token`.
 *
 * Maps poll results onto the status codes RFC 8628 §3.5 specifies: pending and
 * slow_down are 400s carrying an error code, not 200s, because a compliant
 * client distinguishes them by body rather than status.
 */
export const createTokenHandler =
  <T>({
    server,
    createSession
  }: Pick<HandlerOptions<T>, `server`> & {
    /**
     * Mint whatever credential the device should receive.
     *
     * hanko carries the approval and stops there — issuing sessions is your
     * auth system's job, and duplicating it would make this library compete
     * with Better-Auth instead of composing with it.
     *
     * **The grant is already spent when this runs.** An error here is not caught, so the device gets your framework's error page, and its next poll gets `expired_token`: the user has to start again. Keep it to work that is unlikely to fail, and retry inside it.
     */
    createSession: (approval: Approval<T>) => unknown;
  }) =>
  async (request: Request): Promise<Response> => {
    if (request.method !== `POST`) {
      return json({ error: `method_not_allowed` }, 405);
    }

    const params = await readParams(request);
    if (params === null) return json({ error: `invalid_request` }, 400);

    // Both checks run before `poll`, which spends an approved grant.
    const { grant_type: grantType, device_code: deviceCode } = params;
    if (!grantType) return json({ error: `invalid_request` }, 400);
    if (grantType !== DEVICE_CODE_GRANT_TYPE) {
      return json({ error: `unsupported_grant_type` }, 400);
    }
    if (!deviceCode) return json({ error: `invalid_request` }, 400);

    const result = await server.poll(deviceCode, {
      clientId: params.client_id ?? null
    });

    switch (result.status) {
      case `approved`: {
        const { subject, data, clientId, scope } = result;
        return json(await createSession({ subject, data, clientId, scope }));
      }
      case `slow_down`: {
        return json({ error: result.error, interval: result.interval }, 400);
      }
      case `pending`:
      case `denied`:
      case `expired`:
      case `invalid`: {
        return json({ error: result.error }, 400);
      }
      // no default
    }
  };

/**
 * The approval endpoint. `GET` to resolve a code, `POST` to decide.
 *
 * Both require an authenticated user: this runs on the phone that is already
 * signed in, and the identity it resolves is what the device inherits.
 *
 * If `authenticate` reads a cookie, check the request's `Origin` before calling this. Otherwise another site can have the browser of a signed-in user approve a code for it. Forbid framing the page that posts here too, or a site can put it under something the user means to click.
 */
export const createApprovalHandler = <T>({
  server,
  authenticate,
  rateLimit,
  describeClient,
  approvalData
}: HandlerOptions<T>): ((request: Request) => Promise<Response>) => {
  // For callers without TypeScript. Checked when the handler is made, so a missing limit fails at startup instead of going unnoticed.
  if (rateLimit !== false && typeof rateLimit !== `function`) {
    throw new TypeError(
      `rateLimit is required: pass a limiter, or false to go without one`
    );
  }

  return async (request) => {
    const subject = await authenticate(request);
    // Not only `null`: an untyped session lookup answers `undefined` or an empty string just as easily, and neither is somebody.
    if (typeof subject !== `string` || subject === ``) {
      return json({ error: `unauthorized` }, 401);
    }

    if (request.method === `GET`) {
      const params = singleParams(new URL(request.url).searchParams);
      const userCode = params?.user_code;
      if (userCode === undefined) {
        return json({ error: `invalid_request` }, 400);
      }

      if (rateLimit && !(await rateLimit({ request, subject }))) {
        return json({ error: `slow_down` }, 429);
      }

      const grant = await server.lookup(userCode);
      // Unknown, decided and expired collapse to one answer: distinguishing
      // them would let an attacker probe which codes are live.
      if (!grant) return json({ error: `invalid_code` }, 404);

      const client =
        grant.clientId === undefined
          ? null
          : await describeClient?.(grant.clientId);

      // Returns the code, because RFC 8628 §3.3.1 asks for exactly that:
      //
      //   "The server SHOULD display the user_code to the user and ask them to
      //    verify that it matches the user_code being displayed on the device
      //    to confirm they are authorizing the correct device."
      //
      // The mitigation is a VISUAL comparison against a physically separate
      // screen, not a memory test. Withholding it would leave the user
      // approving an unlabelled request, which is strictly worse: they would
      // have nothing to compare at all. It is the code as the device shows it,
      // separator included, so there is no difference to puzzle over.
      return json({
        user_code: grant.userCode,
        client_id: grant.clientId,
        scope: grant.scope,
        expires_in: grant.expiresInSeconds,
        client_name: client?.name,
        client_uri: client?.uri,
        logo_uri: client?.logoUri
      });
    }

    if (request.method === `POST`) {
      const params = await readParams(request);
      const userCode = params?.user_code;
      if (params === null || userCode === undefined) {
        return json({ error: `invalid_request` }, 400);
      }

      if (rateLimit && !(await rateLimit({ request, subject }))) {
        return json({ error: `slow_down` }, 429);
      }

      // Explicit opt-in to approval. A missing field denies rather than
      // approves: a malformed request must never grant access.
      const approved = params.approved === `true`;
      let result: ApproveResult;
      try {
        result = approved
          ? await server.approve(userCode, {
              subject,
              data: await approvalData?.({ request, subject, params })
            })
          : await server.deny(userCode);
      } catch (error) {
        if (!(error instanceof InvalidApprovalError)) throw error;
        return json({ error: `invalid_request` }, 400);
      }

      // Every refusal is the GET's answer. Passing `result.reason` through would tell a guesser which codes are real.
      return result.ok
        ? json({ ok: true, approved })
        : json({ error: `invalid_code` }, 404);
    }

    return json({ error: `method_not_allowed` }, 405);
  };
};

/**
 * All three handlers, plus a router for hosts that prefer one entry point.
 *
 * The router is a convenience — a Workers `fetch` can delegate to it wholesale
 * — but the individual handlers exist so file-based routing (Astro, Next,
 * SvelteKit) can mount each at its own path.
 */
export const createHandlers = <T>(
  options: HandlerOptions<T> & {
    createSession: (approval: Approval<T>) => unknown;
    verificationUri?: (request: Request) => string;
  }
): {
  authorize: (request: Request) => Promise<Response>;
  token: (request: Request) => Promise<Response>;
  approval: (request: Request) => Promise<Response>;
  fetch: (request: Request) => Promise<Response>;
} => {
  const authorize = createAuthorizationHandler(options);
  const token = createTokenHandler(options);
  const approval = createApprovalHandler(options);

  return {
    authorize,
    token,
    approval,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith(`/device/authorize`)) return authorize(request);
      if (pathname.endsWith(`/device/token`)) return token(request);
      if (pathname.endsWith(`/link`)) return approval(request);
      return json({ error: `not_found` }, 404);
    }
  };
};

/**
 * Serve the association files that make universal/app links work.
 *
 * Both must be served from the SAME origin as the approval page, over HTTPS,
 * with no redirects. Apple and Google fetch them directly; a redirect or a
 * wrong content-type makes the association fail silently, which is the usual
 * reason "universal links don't work" with nothing in any log to explain it.
 *
 * Mount at `/.well-known/*`. Cached rather than `no-store` — unlike the auth
 * endpoints these are static, and the platforms re-fetch them on their own
 * schedule anyway.
 */
export const createWellKnownHandler = ({
  appleAppIds = [],
  androidPackageName,
  androidFingerprints = [],
  paths
}: {
  /** `<TEAM_ID>.<BUNDLE_ID>` for each iOS app that may open these links. */
  appleAppIds?: string[];
  androidPackageName?: string;
  /** SHA-256 of the PLAY-signed certificate, not the local keystore. */
  androidFingerprints?: string[];
  /** Paths the apps claim. Defaults to the approval route. */
  paths?: string[];
}) => {
  const aasa = JSON.stringify(appleAppSiteAssociation(appleAppIds, { paths }));
  const assetlinks =
    androidPackageName === undefined
      ? `[]`
      : JSON.stringify(
          digitalAssetLinks(androidPackageName, androidFingerprints)
        );

  return (request: Request): Response | null => {
    const { pathname } = new URL(request.url);

    // `application/json` with no extension — Apple rejects other content types,
    // and the file deliberately has no `.json` suffix.
    if (pathname.endsWith(`/.well-known/apple-app-site-association`)) {
      return new Response(aasa, {
        headers: {
          "content-type": `application/json`,
          "cache-control": `public, max-age=3600`
        }
      });
    }

    if (pathname.endsWith(`/.well-known/assetlinks.json`)) {
      return new Response(assetlinks, {
        headers: {
          "content-type": `application/json`,
          "cache-control": `public, max-age=3600`
        }
      });
    }

    // Null rather than 404, so a host can fall through to its own routes.
    return null;
  };
};
