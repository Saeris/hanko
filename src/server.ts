/**
 * Server side of the device-authorization flow (RFC 8628).
 *
 * Framework-agnostic and transport-agnostic: this module never touches HTTP.
 * Host apps wire these methods to whatever routes they like — Astro endpoints,
 * Next route handlers, Workers, Hono. That is what makes the same core usable
 * from Better-Auth, Supabase, or a device that is its own server.
 *
 * hanko does not issue sessions or tokens. `approve()` records WHO approved (an
 * opaque `subject`) and WHAT they approved (`data`), and a successful poll hands both back to the host
 * app, which mints whatever credential it already knows how to mint. Owning
 * session issuance would duplicate Better-Auth rather than integrate with it.
 *
 * State transitions live in `machine.ts` and are applied through `Grant`, which
 * owns them privately. Nothing here mutates a grant's status directly.
 *
 * Callers of this module are responsible for authenticating the approver and for rate limiting `lookup`, `approve` and `deny`. There is no request here to do either from.
 */

import {
  checkUserCodeOptions,
  generateDeviceCode,
  generateUserCode,
  normalizeUserCode
} from "./codes.js";
import type { UserCodeOptions } from "./codes.js";
import { Grant } from "./grant.js";
import { announce, announceRejected } from "./hooks.js";
import type { GrantHooks } from "./hooks.js";
import { canTransitionGrant } from "./machine.js";
import type { GrantEvent, GrantState } from "./machine.js";
import type {
  DeviceAuthorizationError,
  DeviceAuthorizationResponse,
  DeviceGrant,
  DeviceGrantStore
} from "./types.js";

export interface HankoServerOptions<T = unknown> {
  /** Where grants live. `MemoryDeviceGrantStore` suits a single process; more than one instance needs a shared store. */
  store: DeviceGrantStore;
  /**
   * Absolute URL the user visits to approve, e.g. `https://example.com/link`.
   * Shown on the device verbatim, so keep it short and typeable.
   *
   * May be left out when every `requestAuthorization` call passes its own, as a device that learns its address at runtime does.
   */
  verificationUri?: string;
  /**
   * Builds the QR target. Defaults to `${verificationUri}?user_code=${code}`.
   * Override if your approval page reads the code from a path segment.
   */
  buildVerificationUriComplete?: (
    userCode: string,
    verificationUri: string
  ) => string;
  /** Code lifetime in seconds. Default 600 (10 min). */
  expiresInSeconds?: number;
  /** Starting poll interval in seconds. Spec default 5. */
  intervalSeconds?: number;
  /** Shape of the user code. See {@link UserCodeOptions}. */
  userCode?: UserCodeOptions;
  /**
   * Validate and type what an approval carries. Return the value, or throw. May be async. A schema library's `parse` fits as is.
   *
   * Runs on the `data` given to `approve`, including when there is none, and again on the stored value when the device collects it. Both runs see the same value, which is the JSON form of what `approve` was given: a `Date` arrives as a string, and `null` as `undefined`. A parser may transform, since its result is not what gets stored. Without one, `data` is passed through as `unknown`.
   */
  parseApproval?: (value: unknown) => T | Promise<T>;
  /**
   * Clock, in epoch milliseconds. Defaults to `Date.now`, because deadlines in a shared store are compared by several machines and only wall time means the same thing on all of them.
   *
   * A single-process device should pass a monotonic one instead: `() => performance.timeOrigin + performance.now()`. A Raspberry Pi has no battery-backed clock, so its wall clock jumps when NTP first syncs, and every pending code would expire at once or outlive its deadline.
   */
  now?: () => number;
  /**
   * Lifecycle observers, applied to every grant this server handles.
   *
   * The integration seam for host frameworks: persist to a second store, emit
   * telemetry, push to a websocket. Hooks observe; they cannot force a
   * transition, and one that throws cannot undo it.
   */
  hooks?: GrantHooks;
}

/**
 * Makes `parseApproval` required once a type is named for the data, as in `createHankoServer<Venue>(…)`. Nothing else could make the data match it.
 *
 * Kept out of {@link HankoServerOptions} so that `T` is still inferred from the parser there.
 */
export type ParserFor<T> = unknown extends T
  ? unknown
  : { parseApproval: unknown };

/** What the device collects: who approved, what they approved, and which client it was for. */
export interface Approval<T = unknown> {
  /** Who approved, as given to `approve`. */
  subject: string;
  /** What they approved, as returned by `parseApproval`. */
  data: T;
  clientId?: string;
  scope?: string;
}

/** Discriminated result of a poll. Callers switch on `status`. */
export type PollResult<T = unknown> =
  | {
      status: `pending`;
      error: Extract<DeviceAuthorizationError, `authorization_pending`>;
    }
  | {
      status: `slow_down`;
      error: Extract<DeviceAuthorizationError, `slow_down`>;
      interval: number;
    }
  | {
      status: `denied`;
      error: Extract<DeviceAuthorizationError, `access_denied`>;
    }
  | {
      status: `expired`;
      error: Extract<DeviceAuthorizationError, `expired_token`>;
    }
  /** The poll did not come from the client the grant was issued to. The grant is untouched. */
  | { status: `invalid`; error: `invalid_grant` | `invalid_request` }
  | ({ status: `approved` } & Approval<T>);

/** Everything an approval page may show about a code. Safe to send to the browser. */
export interface PendingGrant {
  /** The code as the device's screen shows it, for the user to compare. */
  userCode: string;
  /** Which client is asking. */
  clientId?: string;
  /** What it asks for. */
  scope?: string;
  /** Seconds left to decide. At least 1. */
  expiresInSeconds: number;
}

/** Where a device's own grant stands. For the device's side only: see `peek`. */
export interface GrantSnapshot {
  status: GrantState;
  /** The code as the device's screen shows it. */
  userCode: string;
  clientId?: string;
  scope?: string;
  /** Seconds left before both codes die. 0 once they have. */
  expiresInSeconds: number;
  /** Seconds the device has to leave between polls, including every `slow_down` so far. */
  interval: number;
}

export type ApproveResult =
  | { ok: true }
  | {
      ok: false;
      /** Lets a caller show a precise message to a user it trusts. Do not pass it to one guessing codes: it says which are real. */
      reason: `not_found` | `expired` | `already_resolved`;
    };

/** `parseApproval` refused the data given to `approve`, or it has no JSON form. The original error is the `cause`. */
export class InvalidApprovalError extends Error {
  override readonly name = `InvalidApprovalError`;

  constructor(cause: unknown) {
    super(`the approval data is not valid`, { cause });
  }
}

/**
 * What a store hands back for `data`, whichever store it is: JSON values, and `undefined` for none.
 *
 * Fixed here rather than left to each store, because the parser has to accept at the poll whatever it accepted at approval. Throws for what has no JSON form.
 */
const toStored = (data: unknown): unknown => {
  if (data === undefined) return undefined;
  // `stringify` answers `undefined` for a function or a symbol, which `parse` then refuses.
  const text = JSON.stringify(data);
  const stored: unknown = JSON.parse(text);
  // A nullable column cannot tell these apart, so nobody gets to.
  return stored ?? undefined;
};

/** Why a decision was refused, from the state that refused it. */
const reasonFor = (state: GrantState): `expired` | `already_resolved` =>
  state === `expired` ? `expired` : `already_resolved`;

/** The store refused a write because the grant had changed since it was read. */
const LOST = Symbol(`lost`);

/**
 * Attempts at one operation before giving up.
 *
 * A grant's status only moves forward and has three moves in it at most, so a working store cannot refuse this often. Reaching it means the store is broken, or that there are no free user codes left to draw.
 */
const MAX_ATTEMPTS = 10;

export class HankoServer<T = unknown> {
  readonly #store: DeviceGrantStore;
  readonly #verificationUri: string | undefined;
  readonly #buildVerificationUriComplete: (
    userCode: string,
    verificationUri: string
  ) => string;
  readonly #expiresInSeconds: number;
  readonly #intervalSeconds: number;
  readonly #userCodeOptions: UserCodeOptions | undefined;
  readonly #parseApproval: (value: unknown) => T | Promise<T>;
  readonly #now: () => number;
  readonly #hooks: GrantHooks;

  constructor({
    store,
    verificationUri,
    buildVerificationUriComplete = (userCode, uri): string =>
      `${uri}${uri.includes(`?`) ? `&` : `?`}user_code=${encodeURIComponent(userCode)}`,
    expiresInSeconds = 600,
    intervalSeconds = 5,
    userCode,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- without a parser there is nothing to infer T from, so it is `unknown` and this is the identity
    parseApproval = (value): T => value as T,
    now = (): number => Date.now(),
    hooks = {}
  }: HankoServerOptions<T> & ParserFor<NoInfer<T>>) {
    checkUserCodeOptions(userCode);
    this.#store = store;
    this.#verificationUri = verificationUri;
    this.#buildVerificationUriComplete = buildVerificationUriComplete;
    this.#expiresInSeconds = expiresInSeconds;
    this.#intervalSeconds = intervalSeconds;
    this.#userCodeOptions = userCode;
    this.#parseApproval = parseApproval;
    this.#now = now;
    this.#hooks = hooks;
  }

  /** The configured approval page, or `undefined` when each request has to bring its own. */
  get verificationUri(): string | undefined {
    return this.#verificationUri;
  }

  /**
   * Run a read-decide-write step until its write is accepted.
   *
   * The step rereads the grant every time, so a decision is always made on what the store holds now. A poll that lost to an approval comes back to an approved grant, and redeems it.
   */
  // oxlint-disable-next-line eslint/class-methods-use-this -- kept next to the steps that depend on it
  async #untilWritten<R>(step: () => Promise<R | typeof LOST>): Promise<R> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const result = await step();
      if (result !== LOST) return result;
    }
    throw new Error(
      `the grant store refused ${MAX_ATTEMPTS} updates in a row; its update() must return true when the stored status matches`
    );
  }

  /** Move a grant, persist it, and only then tell anyone. `false` when the store refused. */
  async #commit(grant: Grant, event: GrantEvent): Promise<boolean> {
    const from = grant.state;
    grant.send(event);
    const record = grant.toJSON();
    if (!(await this.#store.update(record, from))) return false;
    announce(this.#hooks, from, event, record);
    return true;
  }

  /**
   * Load a grant and settle its deadline before anyone reads its state.
   *
   * Expiry is evaluated lazily on read rather than by a timer. A background
   * sweep cannot be relied on: serverless instances die, and a TV left on for
   * days outlives any interval we set. Checking at the point of use means a
   * grant is never observed as live past its deadline, whatever the host's
   * lifecycle looks like.
   */
  async #load(find: () => Promise<DeviceGrant | null>): Promise<Grant | null> {
    return this.#untilWritten(async () => {
      const record = await find();
      if (!record) return null;

      const grant = Grant.from(record);
      // The machine decides whether EXPIRE is legal in the current state, so
      // this correctly expires a stale `approved` grant that was never
      // redeemed, not just a `pending` one.
      if (
        !grant.expired(this.#now()) ||
        !canTransitionGrant(grant.state, `EXPIRE`)
      ) {
        return grant;
      }
      return (await this.#commit(grant, { type: `EXPIRE` })) ? grant : LOST;
    });
  }

  async #loadByUserCode(input: string): Promise<Grant | null> {
    const userCode = normalizeUserCode(input);
    // No code at all. Not a question for the store, which could hold a grant under it.
    if (userCode === ``) return null;
    return this.#load(async () => this.#store.findByUserCode(userCode));
  }

  /**
   * Start a flow. Call from the device-authorization endpoint.
   *
   * Returns the spec's response shape directly, so a host route can serialize
   * it as-is.
   */
  async requestAuthorization({
    clientId,
    scope,
    verificationUri = this.#verificationUri
  }: {
    clientId?: string;
    scope?: string;
    /**
     * The verification URI for this grant, in place of the configured one.
     *
     * For a device on a LAN, which states its own address: `http://${hostname}.local/link`. A server reached through several hostnames can derive it from the request instead; see `forwardedOrigin` in `/handlers` for when that is safe.
     */
    verificationUri?: string;
  } = {}): Promise<DeviceAuthorizationResponse> {
    if (verificationUri === undefined) {
      throw new TypeError(
        `verificationUri is required: configure it on the server, or pass it to requestAuthorization`
      );
    }

    // Before drawing a code, so the expired ones can be drawn again.
    await this.#store.prune?.(this.#now());

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const displayCode = generateUserCode(this.#userCodeOptions);
      const deviceCode = generateDeviceCode();
      const created = await this.#store.create({
        device_code: deviceCode,
        // Stored normalized so lookup never depends on the display format.
        user_code: normalizeUserCode(displayCode),
        display_code: displayCode,
        status: `pending`,
        expiresAt: this.#now() + this.#expiresInSeconds * 1000,
        interval: this.#intervalSeconds,
        clientId,
        scope
      });
      // Taken: another screen is showing this code right now. Draw again.
      if (!created) continue;

      return {
        device_code: deviceCode,
        // The DISPLAY form goes on the wire — the device shows it verbatim.
        user_code: displayCode,
        verification_uri: verificationUri,
        verification_uri_complete: this.#buildVerificationUriComplete(
          displayCode,
          verificationUri
        ),
        expires_in: this.#expiresInSeconds,
        interval: this.#intervalSeconds
      };
    }
    throw new Error(
      `no free user code after ${MAX_ATTEMPTS} attempts; use longer codes, or check that the store's create() returns true`
    );
  }

  /**
   * Poll for a decision. Call from the token endpoint.
   *
   * Enforces the interval: polling faster than allowed returns `slow_down` and
   * permanently raises this grant's interval by 5s, per §3.5. The increase is
   * additive and sticky — NOT exponential backoff, which the spec reserves for
   * connection timeouts.
   *
   * Pacing is advice to a well-behaved client, not a limit on a hostile one. Polls that arrive at the same moment all read the same last poll, so each may be answered `pending`; what is guaranteed is that they cannot lower the interval between them. No decision rests on it.
   *
   * An `approved` result is delivered once. The grant is spent by the time this resolves, so whatever you do with the approval cannot be retried by polling again.
   */
  async poll(
    deviceCode: string,
    {
      clientId
    }: {
      /**
       * The client making this request. A grant issued to a different one is refused and left as it was.
       *
       * Pass `null` for a request that named no client, which is refused too when the grant has one. Leave it out to skip the check, when the caller is the client.
       */
      clientId?: string | null;
    } = {}
  ): Promise<PollResult<T>> {
    return this.#untilWritten(
      async (): Promise<PollResult<T> | typeof LOST> => {
        const grant = await this.#load(async () =>
          this.#store.findByDeviceCode(deviceCode)
        );
        // An unknown device_code is reported as expired rather than "not found":
        // distinguishing them would confirm which codes exist to an attacker.
        if (!grant) return { status: `expired`, error: `expired_token` };

        if (
          clientId !== undefined &&
          grant.clientId !== undefined &&
          clientId !== grant.clientId
        ) {
          return {
            status: `invalid`,
            error: clientId === null ? `invalid_request` : `invalid_grant`
          };
        }

        switch (grant.state) {
          case `denied`: {
            return { status: `denied`, error: `access_denied` };
          }
          // A consumed grant reports as expired: a device_code is a bearer
          // credential, so a replayed poll must not hand out the approval twice.
          case `consumed`:
          case `expired`: {
            return { status: `expired`, error: `expired_token` };
          }
          case `approved`: {
            return this.#redeem(grant);
          }
          case `pending`: {
            const at = this.#now();
            const tooSoon = grant.pollingTooSoon(at);
            if (tooSoon) grant.slowDown(at);
            else grant.markPolled(at);

            if (!(await this.#store.update(grant.toJSON(), `pending`))) {
              return LOST;
            }
            return tooSoon
              ? {
                  status: `slow_down`,
                  error: `slow_down`,
                  interval: grant.interval
                }
              : { status: `pending`, error: `authorization_pending` };
          }
          // no default
        }
      }
    );
  }

  /** Spend an approved grant, whether or not its data can be delivered. */
  async #redeem(grant: Grant): Promise<PollResult<T> | typeof LOST> {
    let data: T;
    try {
      data = await this.#parseApproval(grant.data);
    } catch (error) {
      // Reported to the device as expiry, because the remedy is the same: start over with a new code. The reason goes to `onInvalid`.
      return (await this.#commit(grant, { type: `INVALIDATE`, error }))
        ? { status: `expired`, error: `expired_token` }
        : LOST;
    }

    const { subject, clientId, scope } = grant;
    return (await this.#commit(grant, { type: `REDEEM` }))
      ? { status: `approved`, subject, data, clientId, scope }
      : LOST;
  }

  /**
   * See where a grant stands without collecting it. `null` for a device code nobody was given.
   *
   * For a device that comes back to a sign-in it already started, such as a screen that was reloaded, and has to know whether its code is still worth showing. Asking changes nothing: it is not a poll, so it neither spends an approval nor counts against the interval. Use `poll` to find out what was approved.
   *
   * **For the device's own side only.** The device code is the proof that the caller is the device, so never build this into a page for the approver, and never look a grant up by `userCode` to get here. Unlike `lookup`, it tells decided codes from expired ones, which is what a guesser wants to know.
   */
  async peek(deviceCode: string): Promise<GrantSnapshot | null> {
    const record = await this.#store.findByDeviceCode(deviceCode);
    if (!record) return null;

    const grant = Grant.from(record);
    const now = this.#now();
    return {
      // Reported rather than recorded, so that this never writes. The next poll or lookup settles it and fires the hooks.
      status:
        grant.expired(now) && canTransitionGrant(grant.state, `EXPIRE`)
          ? `expired`
          : grant.state,
      userCode: grant.displayCode,
      clientId: grant.clientId,
      scope: grant.scope,
      expiresInSeconds: Math.max(0, Math.ceil((grant.expiresAt - now) / 1000)),
      interval: grant.interval
    };
  }

  /**
   * Look up a code the user typed or arrived with, for the approval page.
   *
   * `null` unless the code is waiting for a decision. The page MUST show `userCode` and ask the user to check it against the device's screen, and should say which client is asking. RFC 8628 §3.3.1 and §5.4 ask for the first and §5.4 for the second.
   */
  async lookup(input: string): Promise<PendingGrant | null> {
    const grant = await this.#loadByUserCode(input);
    if (grant?.state !== `pending`) return null;

    return {
      userCode: grant.displayCode,
      clientId: grant.clientId,
      scope: grant.scope,
      expiresInSeconds: Math.max(
        1,
        Math.ceil((grant.expiresAt - this.#now()) / 1000)
      )
    };
  }

  /**
   * Record approval.
   *
   * `subject` is who approved and `data` what they approved. Both are opaque to hanko and come back on the poll. Take `subject` from your session, never from the request.
   *
   * `data` has to be JSON-serializable, and is reduced to its JSON form here, before it is parsed or stored. So the device gets what was approved even if the object changes later, and gets the same from every store.
   *
   * A check of your own, such as whether the phone is near the device or the device is one you registered, goes before this call: once it returns, the device can collect. RFC 10027 §6.1.1 and §6.1.7 describe both, and its §6.2.1.5 says to always deploy one like them with this grant.
   *
   * @throws {InvalidApprovalError} when `parseApproval` refuses `data`, or it cannot be written as JSON. The code stays usable.
   * @throws {TypeError} when `subject` is not a non-empty string. The code stays usable.
   */
  async approve(
    input: string,
    { subject, data }: { subject: string; data?: unknown }
  ): Promise<ApproveResult> {
    // For callers without TypeScript. `approve(code, "did:…")`, the shape before 0.4, arrives here with no subject at all.
    if (typeof subject !== `string` || subject === ``) {
      throw new TypeError(
        `subject must be a non-empty string: approve(code, { subject, data })`
      );
    }

    let stored: unknown;
    try {
      stored = toStored(data);
      // A copy of its own, so that a parser which edits its input does not edit what is stored.
      await this.#parseApproval(structuredClone(stored));
    } catch (error) {
      throw new InvalidApprovalError(error);
    }
    // The original goes in the store rather than the parsed value, so that the poll parses what this did. A parser that turns "3" into 3 would refuse its own output.
    return this.#decide(input, { type: `APPROVE`, subject, data: stored });
  }

  /** Record denial, so the device can stop polling and say why. */
  async deny(input: string): Promise<ApproveResult> {
    return this.#decide(input, { type: `DENY` });
  }

  /**
   * Shared path for approve/deny.
   *
   * Both are the same operation modulo the event, and the machine — not a
   * ladder of guard clauses here — decides whether the move is legal. That is
   * what makes approving a denied grant, or re-deciding a consumed one,
   * impossible rather than merely checked for.
   */
  async #decide(input: string, event: GrantEvent): Promise<ApproveResult> {
    return this.#untilWritten(
      async (): Promise<ApproveResult | typeof LOST> => {
        const grant = await this.#loadByUserCode(input);
        if (!grant) return { ok: false, reason: `not_found` };

        if (!canTransitionGrant(grant.state, event.type)) {
          announceRejected(this.#hooks, grant.state, event);
          return { ok: false, reason: reasonFor(grant.state) };
        }
        return (await this.#commit(grant, event)) ? { ok: true } : LOST;
      }
    );
  }
}

/**
 * Factory kept for ergonomics and backwards compatibility.
 *
 * The class is the real API; this is sugar for callers who prefer not to write
 * `new`, and it keeps existing call sites working.
 */
export const createHankoServer = <T = unknown>(
  options: HankoServerOptions<T> & ParserFor<NoInfer<T>>
): HankoServer<T> => new HankoServer<T>(options);
