/**
 * Device-side polling loop (RFC 8628).
 *
 * Runs on the constrained device (TV, kiosk, Pi). Deliberately dependency-free
 * and DOM-free so it works in a Fire OS WebView, a browser, or Node.
 *
 * Transport is polling only, per the spec. No SSE, no WebSocket: this screen
 * may stay powered on for days, and a persistent connection is one more thing
 * to leak, reconnect, and debug on hardware we cannot attach a profiler to.
 *
 * The loop is a state machine (`machine.ts`) wrapped in a class that owns the
 * state and the in-flight `device_code`. Hooks let a UI render every transition
 * without reaching into that state.
 */

import {
  eventForTokenError,
  isPollSettled,
  pollContextTransition,
  pollTransition,
  type PollContext,
  type PollEvent,
  type PollFailure,
  type PollState
} from "../machine.js";
import { runHook } from "../run-hook.js";
import { DEVICE_CODE_GRANT_TYPE } from "../types.js";
import type {
  DeviceAuthorizationError,
  DeviceAuthorizationResponse
} from "../types.js";

/** What the host's token endpoint returns. Mirrors RFC 8628 §3.5. */
export interface TokenEndpointResponse {
  error?: DeviceAuthorizationError;
  [key: string]: unknown;
}

/** Observers of the poll loop. All optional, all fire after the move. One that throws or rejects cannot end the flow or lose its tokens. */
export interface PollHooks {
  /** Any successful transition, with the context that produced it. */
  onTransition?: (from: PollState, to: PollState, context: PollContext) => void;
  /** A poll returned `authorization_pending`. Good place for a "still waiting" cue. */
  onPending?: (context: PollContext) => void;
  /**
   * The server asked us to slow down. Receives the NEW interval, so a UI can
   * show the changed cadence rather than a stale one.
   */
  onSlowDown?: (intervalSeconds: number, context: PollContext) => void;
  /** A request failed at the network level, or the server answered 429 or 5xx. The flow continues. */
  onNetworkError?: (error: unknown, context: PollContext) => void;
  /** Another hook threw or rejected. Defaults to `console.error`. */
  onHookError?: (error: unknown) => void;
}

/** The longest delay a timer holds. It stores 32 bits, and fires at once when given more. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** One timer, cut short by `signal`. */
const timer = async (ms: number, signal?: AbortSignal): Promise<void> => {
  // The timer and the abort listener race. Whichever fires first cancels the
  // other. Without the abort path the loop finishes a full interval before
  // noticing it was cancelled — a visibly stuck UI on a long cadence.
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      // oxlint-disable-next-line no-use-before-define -- `finish` and `id` refer to each other; `finish` only runs from the timer or the abort listener, both registered after `id` is initialised
      clearTimeout(id);
      signal?.removeEventListener(`abort`, finish);
      // oxlint-disable-next-line promise/no-multiple-resolved
      resolve();
    };
    const id = setTimeout(finish, ms);
    signal?.addEventListener(`abort`, finish, { once: true });
  });
};

/**
 * Cancellable delay of any length. Exported so callers (and tests) reuse the same abort-aware
 * behavior the loop relies on rather than reimplementing it.
 */
export const sleep = async (
  ms: number,
  signal?: AbortSignal
): Promise<void> => {
  for (let left = ms; left > 0; left -= MAX_TIMER_MS) {
    if (signal?.aborted) return;
    await timer(Math.min(left, MAX_TIMER_MS), signal);
  }
};

/** No complete response in the time a request may take. Asking again may work, where a refusal would only be repeated. */
export class RequestTimeoutError extends Error {
  override readonly name = `RequestTimeoutError`;

  constructor(ms: number) {
    super(`no response in ${ms} ms`);
  }
}

/** Why `signal` was aborted, with a stand-in for WebViews too old to record it. */
const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new Error(`aborted by the caller`);

/**
 * Run `task` with a signal that aborts when the caller's does or after `ms`, and stop waiting for it then. Rejects with the caller's reason or a `RequestTimeoutError`. Never starts `task` for a caller that has already aborted.
 *
 * Raced rather than left to the signal, because a `fetch` replacement may ignore it. Built by hand because `AbortSignal.any` is missing from the older WebViews that TV hardware ships with.
 */
const withTimeout = async <T>(
  task: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal?: AbortSignal
): Promise<T> => {
  if (signal?.aborted) throw abortReason(signal);
  const controller = new AbortController();
  const cancelled = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      `abort`,
      () =>
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the caller chose the abort reason, and `fetch` rejects with it unchanged too
        reject(
          signal?.aborted ? abortReason(signal) : new RequestTimeoutError(ms)
        ),
      { once: true }
    );
  });
  const cancel = (): void => controller.abort();
  signal?.addEventListener(`abort`, cancel, { once: true });
  const id = setTimeout(cancel, ms);

  try {
    return await Promise.race([task(controller.signal), cancelled]);
  } finally {
    clearTimeout(id);
    signal?.removeEventListener(`abort`, cancel);
  }
};

/** RFC 8628 §3.2: the client MUST use this when the server names no interval. */
const DEFAULT_INTERVAL_SECONDS = 5;

/** The shortest wait between polls, whatever the interval says. */
const MIN_INTERVAL_SECONDS = 1;

/** How long one request may take. A poll also ends with the code, if that is sooner. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Whether a number of seconds can be waited out. Zero, a negative or NaN is no wait at all, and an infinite one never ends.
 *
 * Any other size is accepted, for an interval as for a lifetime, because the loop bounds the wait itself: at least a second, and never past the code's own deadline.
 */
const isDuration = (seconds: number): boolean =>
  Number.isFinite(seconds) && seconds > 0;

export interface DeviceAuthClientOptions {
  /** Token endpoint URL. */
  tokenUrl: string;
  /** From the authorization response. */
  deviceCode: string;
  /** Seconds between polls, from the authorization response. Defaults to 5. Must be positive and finite. Under a second counts as a second, and a wait longer than the code has left ends when the code does. */
  interval?: number;
  /** Seconds until both codes die, from the authorization response. Must be positive and finite. */
  expiresIn: number;
  /** Sent as `client_id`. Required by the token endpoint when the authorization request named one, and must be the same. */
  clientId?: string;
  /** Lifecycle observers. */
  hooks?: PollHooks;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Clock, in milliseconds. Defaults to a monotonic one, because this is always a single process and the wall clock of a device can jump. */
  now?: () => number;
  /**
   * Injectable delay, for tests.
   *
   * Exposed so the growing intervals (`slow_down`, network backoff) can be
   * asserted without a suite that actually waits minutes for them.
   */
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Terminal outcomes of the loop. */
export type AuthorizationOutcome =
  | { status: `authorized`; tokens: TokenEndpointResponse }
  | { status: `denied` }
  | { status: `expired` }
  | { status: `failed`; error: PollFailure }
  | { status: `aborted` };

/**
 * Read the `error` field of a token response.
 *
 * Returns `undefined` only when the field is genuinely absent — that is the success signal. A present-but-non-string value is reported as a placeholder so it maps to the unknown-code branch and fails, rather than being mistaken for success.
 */
const errorCode = (body: object): string | undefined => {
  if (!(`error` in body)) return undefined;
  return typeof body.error === `string` ? body.error : `malformed_error`;
};

/**
 * Read a response body, or `undefined` when an error response is not JSON.
 *
 * An error page is often HTML, and its status still says what happened. Only a parse failure is absorbed: a connection that drops mid-body rejects with something else, and has to stay a network error.
 */
const readBody = async (res: Response): Promise<unknown> => {
  try {
    return await res.json();
  } catch (error) {
    if (!res.ok && error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * Map a token-endpoint response to a poll event.
 *
 * The spec's own codes win over the status, because RFC 8628 sends even "keep going" as a 400. Without one, 429 and 5xx are the server having trouble, which passes; any other non-2xx will answer the same way next time.
 */
const eventForResponse = (res: Response, body: unknown): PollEvent => {
  const fields =
    typeof body === `object` && body !== null && !Array.isArray(body)
      ? body
      : {};
  const code = errorCode(fields);
  const description =
    `error_description` in fields &&
    typeof fields.error_description === `string`
      ? fields.error_description
      : undefined;
  const event = eventForTokenError(code, description);

  if (event.type !== `SUCCESS` && event.type !== `FAILED`) return event;

  if (!res.ok) {
    if (res.status === 429 || res.status >= 500) {
      return { type: `NETWORK_ERROR` };
    }
    return code === undefined
      ? { type: `FAILED`, error: { code: `http_${res.status}` } }
      : event;
  }

  // The payload belongs to the host, so no particular field can be required, but a body with no fields at all carries no credential. Retrying is the safe reading: treating it as success would sign the device in on garbage, and treating it as denial would blame the user for a broken endpoint.
  if (Object.keys(fields).length === 0) {
    return { type: `AUTHORIZATION_PENDING` };
  }

  return event;
};

export class DeviceAuthClient {
  readonly #tokenUrl: string;
  readonly #deviceCode: string;
  readonly #clientId: string | undefined;
  readonly #hooks: PollHooks;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  #state: PollState = `idle`;
  #context: PollContext;
  #tokens: TokenEndpointResponse | undefined;

  constructor({
    tokenUrl,
    deviceCode,
    interval = DEFAULT_INTERVAL_SECONDS,
    expiresIn,
    clientId,
    hooks = {},
    fetchImpl = fetch,
    // Offset by `timeOrigin`, so `context.deadline` still reads as a time.
    now = (): number => performance.timeOrigin + performance.now(),
    sleepImpl = sleep
  }: DeviceAuthClientOptions) {
    for (const [name, seconds] of Object.entries({ interval, expiresIn })) {
      if (!isDuration(seconds)) {
        throw new RangeError(
          `${name} must be a positive number of seconds, got ${seconds}`
        );
      }
    }
    const intervalSeconds = Math.max(interval, MIN_INTERVAL_SECONDS);
    this.#tokenUrl = tokenUrl;
    this.#deviceCode = deviceCode;
    this.#clientId = clientId;
    this.#hooks = hooks;
    // Wrapped because `this.#fetch(...)` passes the client as the receiver, and a browser's native fetch throws "Illegal invocation" for any receiver but the global.
    this.#fetch = async (input, init) => fetchImpl(input, init);
    this.#now = now;
    this.#sleep = sleepImpl;
    this.#context = {
      intervalSeconds,
      serverIntervalSeconds: intervalSeconds,
      deadline: now() + expiresIn * 1000,
      attempts: 0
    };
  }

  get state(): PollState {
    return this.#state;
  }

  /** Snapshot of the extended state — interval, deadline, attempts. */
  get context(): Readonly<PollContext> {
    return { ...this.#context };
  }

  get settled(): boolean {
    return isPollSettled(this.#state);
  }

  /** Apply an event to both reducers, then fire hooks. */
  #send(event: PollEvent): void {
    const from = this.#state;
    const to = pollTransition(from, event);
    this.#context = pollContextTransition(this.#context, event);

    if (to === from) return;
    this.#state = to;
    this.#notify(() => this.#hooks.onTransition?.(from, to, this.context));
  }

  #notify(call: () => unknown): void {
    void runHook(call, this.#hooks.onHookError);
  }

  /**
   * Run until the flow resolves.
   *
   * Resolves rather than throws on every RFC-defined terminal state — denial
   * and expiry are normal outcomes the UI must render, not exceptions.
   */
  async run(signal?: AbortSignal): Promise<AuthorizationOutcome> {
    this.#send({ type: `START` });

    while (!this.settled) {
      if (signal?.aborted) {
        this.#send({ type: `ABORT` });
        break;
      }

      // Stop on our own deadline even if the server never says `expired_token`
      // — a device that polls a dead code forever is a support call.
      const wait = this.#context.intervalSeconds * 1000;
      const left = this.#context.deadline - this.#now();
      if (left > 0) await this.#sleep(Math.min(wait, left), signal);
      if (signal?.aborted) {
        this.#send({ type: `ABORT` });
        break;
      }
      // The first half covers a timer that fires a moment early; the second, a device that was suspended while it waited.
      if (wait >= left || this.#now() >= this.#context.deadline) {
        this.#send({ type: `DEADLINE` });
        break;
      }

      this.#send({ type: `TICK` });
      await this.#poll(signal);
    }

    return this.#outcome();
  }

  async #request(
    signal: AbortSignal
  ): Promise<{ res: Response; body: unknown }> {
    const res = await this.#fetch(this.#tokenUrl, {
      method: `POST`,
      headers: { "content-type": `application/x-www-form-urlencoded` },
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        device_code: this.#deviceCode,
        ...(this.#clientId === undefined ? {} : { client_id: this.#clientId })
      }),
      signal
    });
    return { res, body: await readBody(res) };
  }

  /** One request, mapped to an event. */
  async #poll(signal?: AbortSignal): Promise<void> {
    let res: Response;
    let body: unknown;
    try {
      ({ res, body } = await withTimeout(
        async (requestSignal) => this.#request(requestSignal),
        Math.min(REQUEST_TIMEOUT_MS, this.#context.deadline - this.#now()),
        signal
      ));
    } catch (error) {
      if (signal?.aborted) {
        this.#send({ type: `ABORT` });
        return;
      }
      // Venue wifi drops. A blip must not look like denial — the user has done
      // nothing wrong and the code is still valid. The context reducer applies
      // exponential backoff here, unlike `slow_down`'s fixed +5s.
      this.#send({ type: `NETWORK_ERROR` });
      this.#notify(() => this.#hooks.onNetworkError?.(error, this.context));
      return;
    }

    const event = eventForResponse(res, body);

    // Captured before the transition so the terminal outcome can return it;
    // the body is the host app's credential payload, passed through
    // uninterpreted.
    if (event.type === `SUCCESS` && typeof body === `object`) {
      this.#tokens = { ...body };
    }

    this.#send(event);

    if (event.type === `AUTHORIZATION_PENDING`) {
      this.#notify(() => this.#hooks.onPending?.(this.context));
    } else if (event.type === `SLOW_DOWN`) {
      this.#notify(() =>
        this.#hooks.onSlowDown?.(this.#context.intervalSeconds, this.context)
      );
    } else if (event.type === `NETWORK_ERROR`) {
      this.#notify(() =>
        this.#hooks.onNetworkError?.(
          new Error(`token endpoint returned ${res.status}`),
          this.context
        )
      );
    }
  }

  #outcome(): AuthorizationOutcome {
    switch (this.#state) {
      case `authorized`: {
        return { status: `authorized`, tokens: this.#tokens ?? {} };
      }
      case `denied`: {
        return { status: `denied` };
      }
      case `expired`: {
        return { status: `expired` };
      }
      case `failed`: {
        return {
          status: `failed`,
          error: this.#context.error ?? { code: `unknown` }
        };
      }
      case `aborted`: {
        return { status: `aborted` };
      }
      // `run` only calls this once the machine has settled, so the live states
      // are unreachable. Reported as aborted rather than thrown: a UI showing
      // "cancelled" is a better failure than a crashed sign-in screen.
      case `idle`:
      case `waiting`:
      case `polling`: {
        return { status: `aborted` };
      }
      // no default
    }
  }
}

/**
 * Poll until the flow resolves.
 *
 * Function form of {@link DeviceAuthClient} for callers who do not need to
 * observe state — the common case on a TV screen that only cares about the
 * final outcome.
 */
export const pollUntilAuthorized = async ({
  signal,
  onPending,
  onSlowDown,
  ...options
}: DeviceAuthClientOptions & {
  signal?: AbortSignal;
  /** Convenience passthroughs, so existing callers keep working. */
  onPending?: () => void;
  onSlowDown?: (nextIntervalSeconds: number) => void;
}): Promise<AuthorizationOutcome> =>
  new DeviceAuthClient({
    ...options,
    hooks: {
      ...options.hooks,
      onPending: (context) => {
        onPending?.();
        options.hooks?.onPending?.(context);
      },
      onSlowDown: (interval, context) => {
        onSlowDown?.(interval);
        options.hooks?.onSlowDown?.(interval, context);
      }
    }
  }).run(signal);

/**
 * Narrow an arbitrary JSON body to a device-authorization response.
 *
 * A predicate rather than a cast: the four fields RFC 8628 §3.2 requires are actually checked, so the narrowing is proven rather than asserted. `interval` may be absent, which `requestDeviceAuthorization` fills in, but it and `expires_in` have to be durations when they are present. `verification_uri_complete` is left unverified, since a missing one only costs the QR.
 */
const isDeviceAuthorizationResponse = (
  body: unknown
): body is Omit<DeviceAuthorizationResponse, `interval`> & {
  interval?: number;
} =>
  typeof body === `object` &&
  body !== null &&
  `device_code` in body &&
  typeof body.device_code === `string` &&
  `user_code` in body &&
  typeof body.user_code === `string` &&
  `verification_uri` in body &&
  typeof body.verification_uri === `string` &&
  `expires_in` in body &&
  typeof body.expires_in === `number` &&
  isDuration(body.expires_in) &&
  (!(`interval` in body) ||
    (typeof body.interval === `number` && isDuration(body.interval)));

/**
 * Convenience: start a flow against the host's device-authorization endpoint.
 *
 * Rejects with a `RequestTimeoutError` when the server takes too long, with the signal's reason when the caller aborts, and with another error when the server refuses or its answer cannot be used.
 */
export const requestDeviceAuthorization = async ({
  authorizationUrl,
  clientId,
  scope,
  signal,
  timeoutSeconds = REQUEST_TIMEOUT_MS / 1000,
  fetchImpl = fetch
}: {
  authorizationUrl: string;
  clientId?: string;
  scope?: string;
  /** Gives the request up, for a screen that closes before the code arrives. */
  signal?: AbortSignal;
  /** Seconds the whole response may take, body included. Defaults to 30. Must be positive and finite. */
  timeoutSeconds?: number;
  fetchImpl?: typeof fetch;
}): Promise<DeviceAuthorizationResponse> => {
  if (!isDuration(timeoutSeconds)) {
    throw new RangeError(
      `timeoutSeconds must be a positive number of seconds, got ${timeoutSeconds}`
    );
  }
  const body = await withTimeout(
    async (requestSignal): Promise<unknown> => {
      const res = await fetchImpl(authorizationUrl, {
        method: `POST`,
        headers: { "content-type": `application/x-www-form-urlencoded` },
        body: new URLSearchParams({
          ...(clientId === undefined ? {} : { client_id: clientId }),
          ...(scope === undefined ? {} : { scope })
        }),
        signal: requestSignal
      });
      if (!res.ok) {
        throw new Error(`device authorization failed: ${res.status}`);
      }
      return res.json();
    },
    Math.min(timeoutSeconds * 1000, MAX_TIMER_MS),
    signal
  );
  // Fail loud at the boundary. Without the required fields
  // the device screen would render a blank code and an unscannable QR, with no
  // hint as to why — far worse than an error naming the bad response.
  if (!isDeviceAuthorizationResponse(body)) {
    throw new Error(
      `device authorization returned an unexpected body: device_code, user_code, verification_uri and expires_in are required, and expires_in and interval must be positive, finite numbers`
    );
  }
  return { ...body, interval: body.interval ?? DEFAULT_INTERVAL_SECONDS };
};
